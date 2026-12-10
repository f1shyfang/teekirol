import assert from 'node:assert/strict';
import { test } from 'node:test';

import { operationSchema, outboundMessageSchema, type Operation } from '@teekirol/shared-types';

import {
  assertClaimMatchesOperation,
  buildConciergeReply,
  resolutionClaimForOperation,
  sendChatReply,
} from '../../../src/channels/web-chat/outbound.js';
import { InMemoryOutboundReplyLedger, RecordingChatTransport } from '../../../src/channels/web-chat/fakes.js';
import { createFixtureChannelGuard } from '../../../src/testing/guard.js';
import { fixtures } from './fixtures.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const TO = { channel: 'web_chat' as const, address: 'chat-session-8f21a0' };
/** The authenticated scope one reply is claimed under: this company, this conversation. */
const SCOPE = { companyId: COMPANY_ID, channel: 'web_chat' as const, endpointRef: TO.address };

const confirmedOperation = operationSchema.parse(fixtures.operationConfirmed) as Operation;
const rejectedOperation = operationSchema.parse(fixtures.operationRejected) as Operation;
const unknownOperation = operationSchema.parse(fixtures.operationUnknown) as Operation;

function reply(overrides: Partial<Parameters<typeof buildConciergeReply>[0]> = {}) {
  return buildConciergeReply({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    to: TO,
    text: 'Your booking is moved to Friday 6 March at 10:00. Reference BK-88213.',
    claim: resolutionClaimForOperation(confirmedOperation),
    createdAt: '2026-03-04T02:20:00.000Z',
    kind: 'readback',
    messageId: '44444444-0000-4000-8000-0000000000ff',
    ...overrides,
  });
}

test('a reply is built as a valid outbound-message on the web chat address', () => {
  const message = reply();
  assert.equal(message.to.channel, 'web_chat');
  assert.equal(message.status, 'queued');
  assert.equal(message.content.kind, 'readback');
  assert.equal(message.resolutionClaim.kind, 'action_confirmed');
  assert.equal(outboundMessageSchema.safeParse(message).success, true);
});

test('a reply cannot target another channel from the web chat adapter', () => {
  assert.throws(
    () => reply({ to: { channel: 'sms', address: '+61412345678' } }),
    /must go to a web_chat address/,
  );
});

test('the claim follows the operation record, and unknown is not a rejection', () => {
  assert.deepEqual(resolutionClaimForOperation(confirmedOperation), {
    kind: 'action_confirmed',
    operationId: confirmedOperation.operationId,
    externalReference: 'BK-88213',
  });
  assert.deepEqual(resolutionClaimForOperation(rejectedOperation), {
    kind: 'next_step',
    summary: 'The change was not made. Choose another option or ask to speak with an adviser.',
  });
  assert.deepEqual(resolutionClaimForOperation(unknownOperation), {
    kind: 'pending_update',
    operationId: unknownOperation.operationId,
    reason: 'outcome_unknown',
  });

  const awaitingApproval = operationSchema.parse({
    ...fixtures.operationConfirmed,
    status: 'pending',
    statusDetail: 'awaiting_approval',
    externalReference: undefined,
    requiresReconciliation: false,
  }) as Operation;
  assert.deepEqual(resolutionClaimForOperation(awaitingApproval), {
    kind: 'pending_update',
    operationId: awaitingApproval.operationId,
    reason: 'awaiting_approval',
  });
});

test('a confirmed claim needs a confirmed operation with the same reference', () => {
  assert.doesNotThrow(() => assertClaimMatchesOperation(resolutionClaimForOperation(confirmedOperation), confirmedOperation));
  assert.throws(() =>
    assertClaimMatchesOperation(
      { kind: 'action_confirmed', operationId: confirmedOperation.operationId, externalReference: 'BK-00000' },
      confirmedOperation,
    ),
  );
  assert.throws(() =>
    assertClaimMatchesOperation(
      { kind: 'pending_update', operationId: rejectedOperation.operationId, reason: 'outcome_unknown' },
      rejectedOperation,
    ),
  );
});

test('the shared invented-reference fixture is rejected by the contract', () => {
  assert.equal(outboundMessageSchema.safeParse(fixtures.outboundInventedReference).success, false);
});

test('a pending update fixture matches the claim built for a pending operation', () => {
  assert.equal(fixtures.outboundPending.resolutionClaim.kind, 'pending_update');
  const pending = operationSchema.parse({
    ...fixtures.operationConfirmed,
    status: 'pending',
    statusDetail: 'dispatched',
    externalReference: undefined,
    requiresReconciliation: false,
  }) as Operation;
  assert.deepEqual(resolutionClaimForOperation(pending), {
    kind: 'pending_update',
    operationId: pending.operationId,
    reason: 'backend_pending',
  });
});

test('sending through the transport records the reply and refuses to send it twice', async () => {
  const transport = new RecordingChatTransport();
  const ledger = new InMemoryOutboundReplyLedger();
  const fixture = createFixtureChannelGuard();
  const message = reply();

  const first = await sendChatReply({
    message,
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  const second = await sendChatReply({
    message,
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });

  assert.equal(first.kind, 'sent');
  assert.equal(second.kind, 'duplicate_reply');
  assert.equal(transport.sent.length, 1);
});

test('a reply cannot reach the transport without a scoped guard and a current claim', async () => {
  const transport = new RecordingChatTransport();
  const message = reply();

  // No guard at all: the exported helper refuses instead of delivering unchecked content.
  const unguarded = await sendChatReply({ message, transport, sentAt: message.createdAt });
  assert.equal(unguarded.kind, 'refused');
  if (unguarded.kind === 'refused') assert.equal(unguarded.code, 'guard_scope_missing');

  // A scope for another company or another channel cannot claim this message either.
  const fixture = createFixtureChannelGuard();
  const foreign = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: { companyId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', channel: 'web_chat', endpointRef: TO.address },
  });
  assert.equal(foreign.kind, 'refused');
  assert.equal(transport.sent.length, 0, 'nothing left the process');
  assert.equal(fixture.decisions().length, 0, 'no claim was recorded for an unusable scope');
});

test('a guard fault is retryable and a refused candidate is never sent', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport();
  const message = reply();

  fixture.faults.fail();
  const faulted = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(faulted.kind, 'guard_unavailable');
  fixture.faults.clear();

  const credential = reply({ text: 'Card 4111 1111 1111 1111 paid the fee.' });
  const refused = await sendChatReply({
    message: credential,
    transport,
    sentAt: credential.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(refused.kind, 'refused');
  if (refused.kind === 'refused') {
    assert.equal(refused.code, 'payment_credential');
    // The fixed sentence, not the submitted text.
    assert.equal(refused.detail.includes('4111'), false);
  }
  assert.equal(transport.sent.length, 0);
});

test('the exact claim admits the redacted projection the transport receives', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport();
  const message = reply({ text: 'We emailed guest@example.invalid about the change.' });
  const outcome = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(outcome.kind, 'sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].content.text, 'We emailed [email] about the change.');
  assert.equal(transport.sent[0].to.address, TO.address, 'the exact recipient is unchanged');
});

test('an ambiguous send is reported as unknown, not as sent or failed', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport([{ kind: 'unknown', detail: 'connection reset' }]);
  const message = reply();
  const outcome = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(outcome.kind, 'unknown');
});

test('a failed send keeps the retryable flag from the transport', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport([
    { kind: 'failed', code: 'transport_error', detail: 'socket closed', retryable: true },
  ]);
  const message = reply();
  const outcome = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.equal(outcome.retryable, true);
});

test('an answered reply and a pending reply validate against the contract', () => {
  for (const [fixture, claim] of [
    [fixtures.outboundAnswer, { kind: 'answer_from_record', sourceRecord: 'booking-sandbox.bookings', readAt: '2026-03-04T02:16:00.000Z' }],
    [fixtures.outboundPending, resolutionClaimForOperation(unknownOperation)],
  ] as const) {
    assert.equal(outboundMessageSchema.safeParse(fixture).success, true);
    assert.equal(outboundMessageSchema.safeParse(reply({ claim: claim as never })).success, true);
  }
});

test('a retry that changes the reply parameters is refused even though the ledger holds it', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport();
  const ledger = new InMemoryOutboundReplyLedger();
  const message = reply();

  const first = await sendChatReply({
    message,
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(first.kind, 'sent');

  // The same reply id, now carrying different text and a template the platform never decided.
  const changed = await sendChatReply({
    message: reply({
      text: 'Your booking is moved to Monday 9 March at 15:00.',
      kind: 'template',
      templateId: 'chat.readback.v2',
    }),
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });

  assert.equal(changed.kind, 'refused');
  if (changed.kind !== 'refused') return;
  assert.equal(changed.code, 'replay_conflict');
  assert.equal(transport.sent.length, 1);
  assert.equal(fixture.intents().length, 1);

  // The first decision and the refusal that contradicts it are both on the ledger, linked.
  const [preparation] = fixture.decisions().filter((decision) => decision.stage === 'preparation');
  const refusal = fixture
    .decisions()
    .find((decision) => decision.outcome === 'block' && decision.stage === 'preparation');
  assert.ok(preparation !== undefined);
  assert.ok(refusal !== undefined);
  assert.equal(refusal.previousDecisionId, preparation.decisionId);
});

test('the transport receives the template identity and body the claim stored', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport();
  const message = reply({ text: 'Booking BK-88213 is confirmed.', kind: 'template', templateId: 'chat.readback' });

  const outcome = await sendChatReply({
    message,
    transport,
    ledger: new InMemoryOutboundReplyLedger(),
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });

  assert.equal(outcome.kind, 'sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].content.templateId, 'chat.readback');
  assert.equal(transport.sent[0].content.text, 'Booking BK-88213 is confirmed.');
  assert.deepEqual(fixture.intents()[0].fields.template, { templateId: 'chat.readback' });
});

test('a resumed pending send cannot change the operation fact it recorded, and nothing is re-sent', async () => {
  const fixture = createFixtureChannelGuard();
  // The provider answer is unknown, so the one dispatch attempt stays claimed and parked.
  const transport = new RecordingChatTransport([{ kind: 'unknown', detail: 'connection reset' }]);
  const message = reply({ claim: resolutionClaimForOperation(unknownOperation) });

  const first = await sendChatReply({
    message,
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(first.kind, 'unknown');
  const [recorded] = fixture.intents();
  assert.ok(recorded !== undefined);
  const stored = { ...recorded, fields: { ...recorded.fields } };

  // A different but individually legitimate pending reason on the same effect is not the
  // candidate the recorded decision read: it is a linked refusal, not a resumed send.
  const changed = await sendChatReply({
    message: reply({
      claim: { kind: 'pending_update', operationId: unknownOperation.operationId, reason: 'awaiting_approval' },
    }),
    transport,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(changed.kind, 'refused');
  if (changed.kind !== 'refused') return;
  assert.equal(changed.code, 'replay_conflict');

  // One transport call, one recorded intent, and the recorded operation facts are unchanged.
  assert.equal(transport.sent.length, 1);
  assert.equal(fixture.intents().length, 1);
  assert.deepEqual(fixture.intents()[0], stored);
  assert.equal(stored.fields.values?.['resolutionClaim.reason'], 'outcome_unknown');
});

test('a settled duplicate is answered as one, and a different operation fact is not that duplicate', async () => {
  const fixture = createFixtureChannelGuard();
  const transport = new RecordingChatTransport();
  const ledger = new InMemoryOutboundReplyLedger();
  const message = reply({ claim: resolutionClaimForOperation(unknownOperation) });

  const first = await sendChatReply({
    message,
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(first.kind, 'sent');
  const [settled] = fixture.intents();
  assert.ok(settled !== undefined);
  assert.equal(settled.status, 'sent');
  const stored = { ...settled, fields: { ...settled.fields } };

  const retry = await sendChatReply({
    message,
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(retry.kind, 'duplicate_reply', 'the ledger and the settled claim agree it is a duplicate');

  const changed = await sendChatReply({
    message: reply({
      claim: { kind: 'pending_update', operationId: unknownOperation.operationId, reason: 'backend_pending' },
    }),
    transport,
    ledger,
    sentAt: message.createdAt,
    guard: fixture.guard,
    scope: SCOPE,
  });
  assert.equal(changed.kind, 'refused');
  if (changed.kind !== 'refused') return;
  assert.equal(changed.code, 'replay_conflict');

  assert.equal(transport.sent.length, 1);
  assert.deepEqual(fixture.intents()[0], stored);
});
