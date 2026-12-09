import assert from 'node:assert/strict';
import test from 'node:test';

import { claimsVerifiedResolution, outboundMessageSchema, type OutboundMessage } from '@teekirol/shared-types';

import { fixedClock } from '../clock.js';
import { createInMemorySentLedger, createWhatsAppReplyService, type ReplyConversation } from '../outbound.js';
import { createFixtureTransport, type WhatsAppSendRequest } from '../transport.js';
import { createTemplateCatalog, type WhatsAppTemplateCatalog } from '../templates.js';
import { createFixtureChannelGuard, type FixtureChannelGuard } from '../../../testing/guard.js';
import { loadOutboundFixture, replyTo } from './support/fixtures.js';
import {
  BUSINESS_NUMBER,
  CALLBACK_RECEIVED_AT,
  COMPANY_ID,
  CUSTOMER_ADDRESS,
  MESSAGE_RECEIVED_AT,
} from './support/harness.js';

const CONVERSATION: ReplyConversation = {
  business: BUSINESS_NUMBER,
  customer: CUSTOMER_ADDRESS,
  lastInboundAt: MESSAGE_RECEIVED_AT,
};

const GRANTED_CONSENT = {
  status: 'granted' as const,
  consentId: '33333333-0000-4000-8000-000000000001',
  capturedAt: '2026-03-04T02:17:00.000Z',
};

/** The shared fixture is a record of a reply that went out; a dispatch starts as queued. */
function queued(outbound: OutboundMessage): OutboundMessage {
  return { ...outbound, status: 'queued' };
}

function createHarness(
  options: {
    readonly transport?: ReturnType<typeof createFixtureTransport>;
    readonly windowHours?: number;
    readonly guard?: FixtureChannelGuard;
    readonly templates?: WhatsAppTemplateCatalog;
  } = {},
) {
  const transport = options.transport ?? createFixtureTransport({ clock: fixedClock([CALLBACK_RECEIVED_AT]) });
  const ledger = createInMemorySentLedger();
  const guard = options.guard ?? createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const service = createWhatsAppReplyService({
    transport,
    ledger,
    clock: fixedClock([CALLBACK_RECEIVED_AT]),
    guard: guard.guard,
    ...(options.templates === undefined ? {} : { templates: options.templates }),
    windowHours: options.windowHours,
  });
  return { transport, ledger, service, guard };
}

test('a confirmed booking reply is sent on the WhatsApp conversation it answers', async () => {
  const { transport, service } = createHarness();
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));

  const outcome = await service.sendReply({ outbound: reply, conversation: CONVERSATION });

  assert.equal(outcome.kind, 'sent');
  if (outcome.kind !== 'sent') return;
  assert.equal(outcome.replayed, false);
  assert.equal(outcome.outbound.status, 'sent');
  assert.equal(outboundMessageSchema.safeParse(outcome.outbound).success, true);
  assert.equal(claimsVerifiedResolution(outcome.outbound), true);
  assert.match(outcome.providerMessageId, /^wamid\.FIXTURE/);
  assert.equal(outcome.outbound.resolutionClaim.kind, 'action_confirmed');

  assert.equal(transport.sent.length, 1);
  const request = transport.sent[0];
  assert.equal(request.companyId, COMPANY_ID);
  assert.equal(request.caseId, reply.caseId);
  assert.equal(request.to.address, CUSTOMER_ADDRESS.address);
  assert.equal(request.content.kind, 'text');
  assert.equal(request.content.text, reply.content.text);
  assert.equal(request.correlationId, reply.messageId);
  assert.equal(request.business.phoneNumberId, BUSINESS_NUMBER.phoneNumberId);
});

test('a submitted but unsettled update is sent without claiming resolution', async () => {
  const { transport, service } = createHarness();
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.pending-update.json'), CUSTOMER_ADDRESS));

  const outcome = await service.sendReply({ outbound: reply, conversation: CONVERSATION });

  assert.equal(outcome.kind, 'sent');
  if (outcome.kind !== 'sent') return;
  assert.equal(outcome.outbound.resolutionClaim.kind, 'pending_update');
  assert.equal(claimsVerifiedResolution(outcome.outbound), false);
  assert.equal(transport.sent.length, 1);
});

test('a reply addressed to another channel is left to that channel adapter', async () => {
  const { transport, service } = createHarness();
  const smsReply = loadOutboundFixture('valid/outbound-message.action-confirmed.json');

  const outcome = await service.sendReply({
    outbound: queued(smsReply),
    conversation: CONVERSATION,
    consent: GRANTED_CONSENT,
  });

  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'channel_not_owned');
  // Consent was granted, so the refusal is about which adapter owns the channel.
  assert.equal(outcome.consent?.allowed, true);
  assert.equal(transport.sent.length, 0);
});

test('a reply to a different address needs explicit consent with evidence', async () => {
  const { transport, service } = createHarness();
  const elsewhere: OutboundMessage = {
    ...queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS)),
    to: { channel: 'whatsapp', address: '+61400000000' },
  };

  const refused = await service.sendReply({ outbound: queued(elsewhere), conversation: CONVERSATION });
  assert.equal(refused.kind === 'rejected' && refused.reason, 'consent_required');
  assert.equal(transport.sent.length, 0);

  const sent = await service.sendReply({
    outbound: queued(elsewhere),
    conversation: CONVERSATION,
    consent: GRANTED_CONSENT,
  });
  assert.equal(sent.kind, 'sent');
  assert.equal(transport.sent.length, 1);
});

test('retrying the same reply reuses the recorded send instead of messaging twice', async () => {
  const { transport, service } = createHarness();
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));

  const first = await service.sendReply({ outbound: reply, conversation: CONVERSATION });
  const retry = await service.sendReply({ outbound: reply, conversation: CONVERSATION });

  assert.equal(first.kind, 'sent');
  // A retry is a recorded receipt, not a second send and not the caller's document again.
  assert.equal(retry.kind, 'replayed');
  if (first.kind !== 'sent' || retry.kind !== 'replayed') return;
  assert.equal(retry.providerMessageId, first.providerMessageId);
  assert.equal(transport.sent.length, 1);
});

test('a deployment with no transport configured sends nothing and says so', async () => {
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const service = createWhatsAppReplyService({
    clock: fixedClock([CALLBACK_RECEIVED_AT]),
    guard: guard.guard,
  });
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));

  const outcome = await service.sendReply({ outbound: reply, conversation: CONVERSATION });
  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'transport_unconfigured');
});

test('a document that is not a valid reply is refused before the transport is asked', async () => {
  const { transport, service } = createHarness();
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));
  const broken = { ...reply } as Record<string, unknown>;
  delete broken.resolutionClaim;

  const outcome = await service.sendReply({ outbound: broken as unknown as OutboundMessage, conversation: CONVERSATION });
  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'invalid_document');
  assert.equal(transport.sent.length, 0);
});

test('a reply already marked sent is not dispatched again', async () => {
  const { transport, service } = createHarness();
  const sentDocument = replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS);

  const outcome = await service.sendReply({ outbound: sentDocument, conversation: CONVERSATION });
  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'not_queued');
  assert.equal(transport.sent.length, 0);
});

test('a reply from another company is refused', async () => {
  const { transport, service } = createHarness();
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));

  const outcome = await service.sendReply({
    outbound: reply,
    conversation: {
      ...CONVERSATION,
      business: { ...BUSINESS_NUMBER, companyId: '11111111-0000-4000-8000-000000000001' },
    },
  });
  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'company_mismatch');
  assert.equal(transport.sent.length, 0);
});

test('a free-form reply after the service window requires an approved template', async () => {
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));
  const templates = createTemplateCatalog([
    {
      templateId: 'booking_update_v1',
      version: 1,
      language: 'en',
      approved: true,
      body: reply.content.text,
    },
  ]);
  const { transport, service } = createHarness({ templates });
  const staleConversation: ReplyConversation = { ...CONVERSATION, lastInboundAt: '2026-03-01T00:00:00.000Z' };

  const refused = await service.sendReply({ outbound: reply, conversation: staleConversation });
  assert.equal(refused.kind === 'rejected' && refused.reason, 'template_required');
  assert.equal(transport.sent.length, 0);

  const templateReply: OutboundMessage = {
    ...reply,
    content: { kind: 'template', text: reply.content.text, templateId: 'booking_update_v1' },
  };
  const sent = await service.sendReply({ outbound: templateReply, conversation: staleConversation });
  assert.equal(sent.kind, 'sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].content.kind, 'template');
  // The approved version is bound into the send, not just the template name.
  assert.equal(transport.sent[0].content.templateId, 'booking_update_v1@1');
});

test('a transport failure is reported, and the same message id is not resent automatically', async () => {
  const outcomes: Array<Awaited<ReturnType<ReturnType<typeof createFixtureTransport>['send']>>> = [
    { status: 'failed', code: 'provider_error', retryable: true, detail: 'upstream 503' },
    { status: 'sent', providerMessageId: 'wamid.RETRY0001', sentAt: CALLBACK_RECEIVED_AT },
  ];
  const transport = createFixtureTransport({ respond: (_request: WhatsAppSendRequest, index: number) => outcomes[index] });
  const { service } = createHarness({ transport });
  const reply = queued(replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS));

  const failed = await service.sendReply({ outbound: reply, conversation: CONVERSATION });
  assert.equal(failed.kind === 'rejected' && failed.reason, 'transport_failed');
  assert.match(failed.kind === 'rejected' ? failed.detail : '', /retryable/);

  // One local dispatch attempt is claimed with the intent, so the transport is not asked again
  // for the same effect: an unknown provider outcome is reconciled, not replayed.
  const retried = await service.sendReply({ outbound: reply, conversation: CONVERSATION });
  assert.equal(retried.kind === 'rejected' && retried.reason, 'already_dispatched');
  assert.equal(transport.sent.length, 1);
});
