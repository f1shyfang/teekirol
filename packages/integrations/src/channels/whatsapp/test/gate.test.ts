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
  createContinuitySpy,
  createInboundHarness,
} from './support/harness.js';
import { createFixtureChannelGuard } from '../../../testing/guard.js';
import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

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

const GRANTED_CONSENT = {
  status: 'granted' as const,
  consentId: '33333333-0000-4000-8000-000000000001',
  capturedAt: '2026-03-04T02:17:00.000Z',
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

test('the complete logical body is measured before any trimming', async () => {
  // The tenant allows 20 code units. This body is 21 with its original padding but 15 once
  // trimmed, so a candidate trimmed before measurement would be admitted.
  const tenantRevision: GuardSettingsRevision = {
    contractVersion: '1.0',
    companyId: COMPANY_ID,
    revision: 4,
    publishedAt: CALLBACK_RECEIVED_AT,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { messageBodyCodeUnits: 20 },
    pii: [{ piiClass: 'email', direction: 'inbound', handling: 'redact' }],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT, revision: tenantRevision });
  const harness = createInboundHarness({ guard });
  const padded = '  Move my booking    ';

  const outcome = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.PADDED0001', text: padded }] }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  assert.equal(outcome.rejected.length, 1);
  assert.equal(outcome.rejected[0]?.guardCode, 'body_too_large');
  const decisions = harness.guard.decisions();
  assert.deepEqual(decisions[0]?.reasonCodes, ['body_too_large']);
  assert.equal(decisions[0]?.outcome, 'block');
  assert.equal(harness.deliveries.records.length, 0);
});

test('a body past the contract ceiling is a scoped refusal, not a trimmed acceptance', async () => {
  const harness = createInboundHarness();
  // 7,999 characters of text padded past the contract ceiling with whitespace only.
  const padded = `${'a'.repeat(7_999)}${' '.repeat(40)}`;
  const outcome = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.PADDED0003', text: padded }] }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  assert.equal(outcome.rejected[0]?.reason, 'contract_violation');
  // It is still a durable, company-scoped refusal rather than an aggregate protocol error.
  assert.deepEqual(harness.guard.decisions()[0]?.reasonCodes, ['body_too_large']);
  assert.equal(harness.deliveries.records.length, 0);
});

test('the guarded projection is what is forwarded, whitespace and all', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.PADDED0002', text: '  Move my booking to Friday  ' }] }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  // The guard decided this exact string, so it is the one that is stored and forwarded.
  assert.equal(outcome.accepted[0]?.message.text, '  Move my booking to Friday  ');
  const checkpoint = harness.guard.checkpoints()[0];
  assert.equal(checkpoint?.fields.text, '  Move my booking to Friday  ');
});

test('a body at exactly the inclusive cap is admitted, one past it is refused', async () => {
  const harness = createInboundHarness();

  const atCap = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.CAP0000001', text: 'b'.repeat(8_000) }] }),
  );
  assert.equal(atCap.kind, 'processed');
  if (atCap.kind !== 'processed') return;
  assert.equal(atCap.accepted.length, 1);

  const overCap = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.CAP0000002', text: 'c'.repeat(8_001) }] }),
  );
  assert.equal(overCap.kind, 'processed');
  if (overCap.kind !== 'processed') return;
  assert.equal(overCap.accepted.length, 0);
  assert.equal(overCap.rejected[0]?.reason, 'contract_violation');
});

test('a stricter tenant limit is applied before the delivery is forwarded', async () => {
  const tenantRevision: GuardSettingsRevision = {
    contractVersion: '1.0',
    companyId: COMPANY_ID,
    revision: 3,
    publishedAt: CALLBACK_RECEIVED_AT,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { messageBodyCodeUnits: 20 },
    pii: [{ piiClass: 'email', direction: 'inbound', handling: 'redact' }],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT, revision: tenantRevision });
  const harness = createInboundHarness({ guard });

  const atCeiling = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.CAP0000010', text: 'd'.repeat(20) }] }),
  );
  assert.equal(atCeiling.kind, 'processed');
  if (atCeiling.kind !== 'processed') return;
  assert.equal(atCeiling.accepted.length, 1);

  const overCeiling = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.CAP0000011', text: 'e'.repeat(21) }] }),
  );
  assert.equal(overCeiling.kind, 'processed');
  if (overCeiling.kind !== 'processed') return;
  assert.equal(overCeiling.accepted.length, 0);
  assert.equal(overCeiling.rejected[0]?.guardCode, 'body_too_large');
});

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

test('a retried batch keeps what a previous attempt completed and finishes only the pending item', async () => {
  // The first attempt completes the first item and fails on the second, as a restart or a
  // downstream exception would. The retry must not run the completed item again.
  let failing = true;
  const continuity = createContinuitySpy((request) => {
    if (failing && request.text === 'Move the second booking to Friday') {
      throw new Error('the case store is down');
    }
    return { kind: 'new_request' };
  });
  const guard = createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const harness = createInboundHarness({ guard, continuity });
  const batch = buildCallback({
    messages: [
      { id: 'wamid.MIXED00001', text: 'Move my booking to Friday' },
      { id: 'wamid.MIXED00002', text: 'Move the second booking to Friday' },
    ],
  });

  const first = await harness.accept(batch);
  assert.equal(first.kind, 'storage_unavailable');
  if (first.kind !== 'storage_unavailable') return;
  // Both deliveries are recorded and both intakes are decided; only the first is complete.
  assert.equal(harness.deliveries.records.length, 2);
  assert.deepEqual(
    harness.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['completed', 'pending'],
  );
  const firstMessageId = harness.deliveries.records[0]?.messageId;

  failing = false;
  const retry = await harness.accept(batch);
  assert.equal(retry.kind, 'processed');
  if (retry.kind !== 'processed') return;

  // The completed item is a duplicate: it is not decided, not delivered and not completed
  // again. Only the pending item is resumed.
  assert.equal(retry.accepted.length, 1);
  assert.equal(retry.duplicates.length, 1);
  assert.equal(retry.duplicates[0]?.source, 'delivery_repository');
  assert.equal(retry.accepted[0]?.resumed, true);
  assert.equal(retry.accepted[0]?.providerMessageId, 'wamid.MIXED00002');
  assert.equal(retry.accepted[0]?.message.messageId, harness.deliveries.records[1]?.messageId);
  assert.equal(harness.deliveries.records.length, 2);
  assert.equal(harness.guard.decisions().length, 2);
  assert.equal(harness.guard.checkpoints().length, 2);
  assert.deepEqual(
    harness.guard.checkpoints().map((checkpoint) => checkpoint.status),
    ['completed', 'completed'],
  );
  // The canonical message identity of the finished item is stable across attempts.
  assert.equal(harness.deliveries.records[0]?.messageId, firstMessageId);

  // A third delivery of the same callback is fully answered from the durable outcomes.
  const settled = await harness.accept(batch);
  assert.equal(settled.kind, 'processed');
  if (settled.kind !== 'processed') return;
  assert.equal(settled.accepted.length, 0);
  assert.equal(settled.duplicates.length, 2);
  assert.equal(harness.guard.decisions().length, 2);
});

test('a repeated delivery id carrying different content is a linked refusal, not a duplicate', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({
      messages: [
        { id: 'wamid.SPLIT0001', text: 'Move my booking to Friday' },
        { id: 'wamid.SPLIT0001', text: 'Move my booking to Saturday' },
      ],
    }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  assert.equal(outcome.duplicates.length, 0);
  assert.equal(outcome.rejected.length, 1);
  assert.equal(outcome.rejected[0]?.guardCode, 'replay_conflict');
  assert.equal(harness.deliveries.records.length, 1);
  const refusals = harness.guard.decisions().filter((decision) => decision.outcome === 'block');
  assert.equal(refusals.length, 1);
  assert.equal(
    refusals[0]?.previousDecisionId,
    harness.guard.decisions().find((decision) => decision.outcome !== 'block')?.decisionId,
  );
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

test('a callback without a guard admits nothing and stays retryable', async () => {
  const harness = createInboundHarness({ withoutGuard: true });
  const outcome = await harness.accept(buildCallback());

  // The callback is authenticated for the number, but no guard decided the item and no
  // checkpoint was written: the durable answer is a retry, not an acknowledgement.
  assert.equal(outcome.kind, 'guard_unavailable');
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

test('a retry that changes the template or the destination is refused although the id was sent', async () => {
  const reply = queuedReply();
  const approved = {
    templateId: 'booking_update_v1',
    version: 3,
    language: 'en',
    approved: true,
    body: reply.content.text,
  };
  const successor = { ...approved, templateId: 'booking_update_v2' };
  const { transport, service, guard } = replyService({ templates: [approved, successor] });

  const first = await service.sendReply({
    outbound: { ...reply, content: { kind: 'template', text: approved.body, templateId: approved.templateId } },
    conversation: CONVERSATION,
  });
  assert.equal(first.kind, 'sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.content.templateId, 'booking_update_v1@3');

  const firstOutbound = guard.decisions().find((decision) => decision.direction === 'outbound');
  assert.ok(firstOutbound);

  // The same message id re-rendered under a different approved template revision.
  const otherTemplate = await service.sendReply({
    outbound: { ...reply, content: { kind: 'template', text: successor.body, templateId: successor.templateId } },
    conversation: CONVERSATION,
  });
  assert.equal(otherTemplate.kind === 'rejected' && otherTemplate.reason, 'content_refused');
  assert.equal(otherTemplate.kind === 'rejected' ? otherTemplate.guardCode : '', 'replay_conflict');

  // The same message id re-addressed, with consent that would otherwise allow it.
  const redirected = await service.sendReply({
    outbound: { ...reply, to: { channel: 'whatsapp', address: '+61400000123' } },
    conversation: CONVERSATION,
    consent: GRANTED_CONSENT,
  });
  assert.equal(redirected.kind === 'rejected' && redirected.reason, 'content_refused');
  assert.equal(redirected.kind === 'rejected' ? redirected.guardCode : '', 'replay_conflict');

  // Nothing was sent twice and the recorded effect is still the first rendering.
  assert.equal(transport.sent.length, 1);
  const refusals = guard
    .decisions()
    .filter((decision) => decision.outcome === 'block')
    .sort((left, right) => left.evaluationSequence - right.evaluationSequence);
  assert.equal(refusals.length, 2);
  assert.equal(refusals[0]?.winningRule, 'replay_conflict');
  assert.equal(refusals[1]?.winningRule, 'replay_conflict');
  // Each refusal is linked: the first to the preparation it contradicts, the second to the
  // refusal that already stands for the third request on this message id.
  assert.equal(refusals[0]?.previousDecisionId, firstOutbound.decisionId);
  assert.equal(refusals[1]?.previousDecisionId, refusals[0]?.decisionId);
  assert.equal(JSON.stringify(guard.decisions()).includes('+61400000123'), false);
});

test('an unchanged retry of a sent WhatsApp reply reuses the recorded send', async () => {
  const reply = queuedReply();
  const { transport, service, guard } = replyService();
  const command = { outbound: reply, conversation: CONVERSATION };

  const first = await service.sendReply(command);
  const retry = await service.sendReply(command);

  assert.equal(first.kind, 'sent');
  // The retry is answered with the recorded receipt and no content: nothing is re-sent and
  // the caller's own copy of the reply is never returned as if it had been delivered.
  assert.equal(retry.kind, 'replayed');
  if (first.kind !== 'sent' || retry.kind !== 'replayed') return;
  assert.equal(retry.providerMessageId, first.providerMessageId);
  assert.equal(transport.sent.length, 1);
  assert.equal(guard.intents().length, 1);
  assert.equal(guard.decisions().filter((decision) => decision.outcome === 'block').length, 0);
});
