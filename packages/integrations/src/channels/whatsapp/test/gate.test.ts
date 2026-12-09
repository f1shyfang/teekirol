import assert from 'node:assert/strict';
import test from 'node:test';

import { fixedClock } from '../clock.js';
import { createNumberRegistry } from '../numbers.js';
import { createInMemorySentLedger, createWhatsAppReplyService, type ReplyConversation } from '../outbound.js';
import { createTemplateCatalog, type WhatsAppApprovedTemplate } from '../templates.js';
import { createFixtureTransport } from '../transport.js';
import { loadOutboundFixture, replyTo } from './support/fixtures.js';
import {
  BUSINESS_NUMBER,
  CALLBACK_RECEIVED_AT,
  COMPANY_ID,
  CUSTOMER_ADDRESS,
  MESSAGE_RECEIVED_AT,
  buildCallback,
  createInboundHarness,
} from './support/harness.js';
import { createFixtureChannelGuard } from '../../../testing/guard.js';

/**
 * The platform guard at the WhatsApp callback and reply surfaces.
 *
 * Ingress decides each authenticated item on its own, before the ledger, continuity or any
 * downstream gateway, and audits a scoped normalisation refusal. Egress binds the approved
 * template version, the projected content and the recipient, and records consent and window
 * denials as content-free refusals.
 */

const EMAIL_SENTINEL = 'sentinel.person@reserved-sentinel.example';
const CARD_SENTINEL = '4111 1111 1111 1111';
const SECOND_NUMBER = {
  phoneNumberId: '109876543210988',
  companyId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  displayPhoneNumber: '+61412345670',
};

const CONVERSATION: ReplyConversation = {
  business: BUSINESS_NUMBER,
  customer: CUSTOMER_ADDRESS,
  lastInboundAt: MESSAGE_RECEIVED_AT,
};

function queuedReply() {
  const reply = replyTo(loadOutboundFixture('valid/outbound-message.action-confirmed.json'), CUSTOMER_ADDRESS);
  return { ...reply, status: 'queued' as const };
}

function replyService(
  options: {
    readonly templates?: readonly WhatsAppApprovedTemplate[];
    readonly guard?: ReturnType<typeof createFixtureChannelGuard>;
    readonly withoutGuard?: boolean;
    readonly windowHours?: number;
  } = {},
) {
  const transport = createFixtureTransport({ clock: fixedClock([CALLBACK_RECEIVED_AT]) });
  const guard = options.guard ?? createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const service = createWhatsAppReplyService({
    transport,
    ledger: createInMemorySentLedger(),
    clock: fixedClock([CALLBACK_RECEIVED_AT]),
    ...(options.withoutGuard === true ? {} : { guard: guard.guard }),
    ...(options.templates === undefined ? {} : { templates: createTemplateCatalog(options.templates) }),
    ...(options.windowHours === undefined ? {} : { windowHours: options.windowHours }),
  });
  return { transport, service, guard };
}

test('one authenticated item is blocked while the rest of the batch is processed', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({
      messages: [
        { id: 'wamid.ALLOWED0001', text: 'Move my booking to Friday' },
        { id: 'wamid.BLOCKED0001', text: `My card is ${CARD_SENTINEL}` },
      ],
    }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  assert.equal(outcome.rejected.length, 1);
  const [refusal] = outcome.rejected;
  assert.equal(refusal?.reason, 'guard_refused');
  assert.equal(refusal?.guardCode, 'payment_credential');
  assert.equal(outcome.accepted[0]?.message.text.includes(CARD_SENTINEL), false);
  const decisions = harness.guard.decisions();
  assert.equal(decisions.length, 2);
  assert.deepEqual(
    decisions.map((decision) => decision.outcome).sort(),
    ['allow', 'block'],
  );
  assert.equal(JSON.stringify(decisions).includes(CARD_SENTINEL), false);
});

test('a delivery repeated inside one callback is decided once and deduplicated', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({
      messages: [
        { id: 'wamid.REPEAT0001', text: 'Move my booking' },
        { id: 'wamid.REPEAT0001', text: 'Move my booking' },
      ],
    }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  assert.equal(outcome.duplicates.length, 1);
  assert.equal(harness.guard.decisions().length, 1);
  assert.equal(harness.guard.checkpoints().length, 1);
});

test('an unsupported attachment is audited for its company instead of being silently ignored', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(buildCallback({ messages: [{ id: 'wamid.IMAGE00001', type: 'image' }] }));

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  const decisions = harness.guard.decisions();
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.outcome, 'block');
  assert.deepEqual(decisions[0]?.reasonCodes, ['attachment_unsupported']);
  assert.equal(decisions[0]?.companyId, COMPANY_ID);
});

test('an empty body is a scoped intake refusal, not an aggregate protocol error', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(buildCallback({ messages: [{ id: 'wamid.EMPTY00001', text: '' }] }));

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  assert.equal(outcome.rejected.length, 1);
  const decisions = harness.guard.decisions();
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]?.reasonCodes, ['content_only_placeholders']);
});

test('a callback for a number no company owns leaves no tenant decision', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(buildCallback({ phoneNumberId: '109876543210999' }));

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.rejected[0]?.reason, 'unknown_number');
  assert.equal(harness.guard.decisions().length, 0);
});

test('two business numbers of two companies keep separate decisions', async () => {
  const harness = createInboundHarness({
    numbers: createNumberRegistry([BUSINESS_NUMBER, SECOND_NUMBER]),
  });

  await harness.accept(buildCallback({ messages: [{ id: 'wamid.TENANTA001' }] }));
  await harness.accept(
    buildCallback({
      phoneNumberId: SECOND_NUMBER.phoneNumberId,
      displayPhoneNumber: SECOND_NUMBER.displayPhoneNumber.replace('+', ''),
      messages: [{ id: 'wamid.TENANTB001' }],
    }),
  );

  const decisions = harness.guard.decisions();
  assert.equal(decisions.length, 2);
  assert.deepEqual(
    [...new Set(decisions.map((decision) => decision.companyId))].sort(),
    [COMPANY_ID, SECOND_NUMBER.companyId].sort(),
  );
  assert.equal(harness.guard.checkpoints().length, 2);
});

test('an unavailable guard refuses the batch so the provider retries it', async () => {
  const guard = createFixtureChannelGuard();
  const harness = createInboundHarness({ guard });
  guard.faults.fail(new Error('the decision ledger is down'));

  const outcome = await harness.accept(buildCallback());

  assert.equal(outcome.kind, 'guard_unavailable');
  // Nothing was claimed: a retry of the same callback is processed normally.
  harness.guard.faults.clear();
  const retried = await harness.accept(buildCallback());
  assert.equal(retried.kind, 'processed');
  if (retried.kind !== 'processed') return;
  assert.equal(retried.accepted.length, 1);
});

test('a callback without a guard admits nothing', async () => {
  const harness = createInboundHarness({ withoutGuard: true });
  const outcome = await harness.accept(buildCallback());

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  assert.equal(outcome.rejected[0]?.reason, 'guard_refused');
  assert.equal(outcome.rejected[0]?.guardCode, 'guard_scope_missing');
});

test('a consent denial is audited as a scoped refusal', async () => {
  const { transport, service, guard } = replyService();
  const reply = { ...queuedReply(), to: { channel: 'whatsapp' as const, address: '+61412345000' } };

  const outcome = await service.sendReply({ outbound: reply, conversation: CONVERSATION });

  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'consent_required');
  assert.equal(transport.sent.length, 0);
  const decisions = guard.decisions();
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]?.reasonCodes, ['consent_missing']);
  assert.equal(decisions[0]?.direction, 'outbound');
});

test('a closed reply window is audited, and the template path binds the approved version', async () => {
  const reply = queuedReply();
  const stale: ReplyConversation = { ...CONVERSATION, lastInboundAt: '2026-03-01T00:00:00.000Z' };
  const template = {
    templateId: 'booking_update_v1',
    version: 3,
    language: 'en',
    approved: true,
    body: reply.content.text,
  };
  const { transport, service, guard } = replyService({ templates: [template] });

  const refused = await service.sendReply({ outbound: reply, conversation: stale });
  assert.equal(refused.kind === 'rejected' && refused.reason, 'template_required');
  assert.deepEqual(guard.decisions()[0]?.reasonCodes, ['messaging_window_closed']);

  const projected = await service.sendReply({
    outbound: { ...reply, content: { kind: 'template', text: template.body, templateId: template.templateId } },
    conversation: stale,
  });
  assert.equal(projected.kind, 'sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.content.templateId, 'booking_update_v1@3');
});

test('an unknown or unapproved template is refused rather than rendered', async () => {
  const reply = queuedReply();
  const stale: ReplyConversation = { ...CONVERSATION, lastInboundAt: '2026-03-01T00:00:00.000Z' };
  const template = {
    templateId: 'booking_update_v1',
    version: 1,
    language: 'en',
    approved: false,
    body: reply.content.text,
  };
  const { transport, service } = replyService({ templates: [template] });

  const unapproved = await service.sendReply({
    outbound: { ...reply, content: { kind: 'template', text: template.body, templateId: 'booking_update_v1' } },
    conversation: stale,
  });
  assert.equal(unapproved.kind === 'rejected' && unapproved.reason, 'template_unapproved');

  const unknown = await service.sendReply({
    outbound: { ...reply, content: { kind: 'template', text: reply.content.text, templateId: 'not_a_template' } },
    conversation: stale,
  });
  assert.equal(unknown.kind === 'rejected' && unknown.reason, 'template_unapproved');
  assert.equal(transport.sent.length, 0);
});

test('the exact projected reply is decided, and a blocked one never reaches the transport', async () => {
  const { transport, service, guard } = replyService();
  const blocked = await service.sendReply({
    outbound: { ...queuedReply(), content: { kind: 'text', text: `Card ${CARD_SENTINEL} charged` } },
    conversation: CONVERSATION,
  });

  assert.equal(blocked.kind === 'rejected' && blocked.reason, 'content_refused');
  assert.equal(blocked.kind === 'rejected' ? blocked.guardCode : '', 'payment_credential');
  assert.equal(transport.sent.length, 0);
  assert.equal(JSON.stringify(guard.decisions()).includes(CARD_SENTINEL), false);

  const allowed = await service.sendReply({
    outbound: {
      ...queuedReply(),
      // A second attempt is a second logical effect: it needs its own message id.
      messageId: '44444444-0000-4000-8000-000000000021',
      content: { kind: 'text', text: `Write to ${EMAIL_SENTINEL} if needed` },
    },
    conversation: CONVERSATION,
  });
  assert.equal(allowed.kind, 'sent');
  assert.equal(transport.sent[0]?.content.text.includes(EMAIL_SENTINEL), false);
  assert.match(transport.sent[0]?.content.text ?? '', /\[email\]/);
});

test('an unavailable guard refuses the send instead of acknowledging it', async () => {
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const { transport, service } = replyService({ guard });
  guard.faults.fail(new Error('the decision ledger is down'));

  const outcome = await service.sendReply({ outbound: queuedReply(), conversation: CONVERSATION });

  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'guard_unavailable');
  assert.equal(transport.sent.length, 0);
});

test('a reply service without a guard sends nothing', async () => {
  const { transport, service } = replyService({ withoutGuard: true });

  const outcome = await service.sendReply({ outbound: queuedReply(), conversation: CONVERSATION });

  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'content_refused');
  assert.equal(transport.sent.length, 0);
});
