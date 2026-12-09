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
import { fixtures } from './fixtures.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const TO = { channel: 'web_chat' as const, address: 'chat-session-8f21a0' };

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
  const message = reply();

  const first = await sendChatReply({ message, transport, ledger, sentAt: message.createdAt });
  const second = await sendChatReply({ message, transport, ledger, sentAt: message.createdAt });

  assert.equal(first.kind, 'sent');
  assert.equal(second.kind, 'duplicate_reply');
  assert.equal(transport.sent.length, 1);
});

test('an ambiguous send is reported as unknown, not as sent or failed', async () => {
  const transport = new RecordingChatTransport([{ kind: 'unknown', detail: 'connection reset' }]);
  const message = reply();
  const outcome = await sendChatReply({ message, transport, sentAt: message.createdAt });
  assert.equal(outcome.kind, 'unknown');
});

test('a failed send keeps the retryable flag from the transport', async () => {
  const transport = new RecordingChatTransport([
    { kind: 'failed', code: 'transport_error', detail: 'socket closed', retryable: true },
  ]);
  const message = reply();
  const outcome = await sendChatReply({ message, transport, sentAt: message.createdAt });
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
