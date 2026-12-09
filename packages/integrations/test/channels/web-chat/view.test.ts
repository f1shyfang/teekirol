import assert from 'node:assert/strict';
import { test } from 'node:test';

import { caseSnapshotSchema, type CaseSnapshot, type Operation } from '@teekirol/shared-types';

import {
  deriveCustomerChatView,
  formatSlot,
  maskResourceId,
  toChatTranscript,
} from '../../../src/channels/web-chat/view.js';
import refundAwaitingApproval from '@teekirol/shared-types/fixtures/v1/valid/case-snapshot.refund-awaiting-approval.json';
import requestOpened from '@teekirol/shared-types/fixtures/v1/valid/case.request-opened.json';
import { fixtures } from './fixtures.js';

const CONFIRMED_AT = '2026-03-04T02:25:00.000Z';
const confirmed = fixtures.caseSnapshot;

test('a newly opened request has a resume point without a verification claim', () => {
  const snapshot = caseSnapshotSchema.parse({
    contractVersion: '1.0',
    snapshotAt: CONFIRMED_AT,
    case: requestOpened,
    actors: confirmed.actors,
    operations: [],
    verification: {
      ...confirmed.verification,
      status: 'pending',
      attempts: { used: 0, limit: 3 },
      completedAt: undefined,
    },
  });
  const view = deriveCustomerChatView(snapshot, { now: CONFIRMED_AT });
  assert.equal(view.verification?.verified, false);
  assert.deepEqual(view.resume, {
    fromStep: 'request_opened',
    recordedAt: requestOpened.createdAt,
    summary: 'We received your request.',
    resumable: false,
  });
});

function withOperation(snapshot: CaseSnapshot, operation: Partial<Operation> | null): CaseSnapshot {
  const base = snapshot.operations[0];
  if (!base) throw new Error('fixture needs an operation');
  return caseSnapshotSchema.parse({
    ...snapshot,
    operations: operation === null ? [] : [{ ...base, externalReference: undefined, ...operation }],
  });
}

function awaitingConfirmation(snapshot: CaseSnapshot): CaseSnapshot {
  const proposal = snapshot.proposal;
  if (!proposal) throw new Error('fixture needs a proposal');
  return caseSnapshotSchema.parse({
    ...snapshot,
    operations: [],
    proposal: { ...proposal, status: 'awaiting_confirmation', confirmation: undefined },
    case: { ...snapshot.case, status: 'awaiting_customer', pendingActions: [] },
  });
}

test('a confirmed change shows the exact details, the fee and the backend reference', () => {
  const view = deriveCustomerChatView(confirmed, { now: CONFIRMED_AT });

  assert.equal(view.action.state, 'confirmed');
  assert.equal(view.action.fee?.text, 'AUD 15.00');
  assert.equal(view.action.fee?.amountMinor, 1500);
  assert.deepEqual(view.action.details, [
    { label: 'Current slot', value: 'Thursday 5 March at 09:00 (Australia/Sydney time)' },
    { label: 'New slot', value: 'Friday 6 March at 10:00 (Australia/Sydney time)' },
    { label: 'Record', value: '…4051' },
  ]);
  assert.deepEqual(view.action.effects, [
    'A change fee of AUD 15.00 applies.',
    'The existing slot on Thursday 5 March at 09:00 is released.',
  ]);
  assert.equal(view.action.canConfirm, false);
  assert.equal(view.action.operation?.externalReference, 'BK-88213');
  assert.equal(view.action.operation?.status, 'confirmed');
  assert.equal(view.verificationRequired, false);
  assert.equal(view.resume.fromStep, 'outcome_confirmed');
});

test('the confirmation step is offered only while the scoped verification is valid', () => {
  const snapshot = awaitingConfirmation(confirmed);

  const open = deriveCustomerChatView(snapshot, {
    now: '2026-03-04T02:30:00.000Z',
    options: [
      { optionId: 'fri-1000', label: 'Friday 6 March at 10:00', fee: { amountMinor: 1500, currency: 'AUD', text: 'AUD 15.00' } },
    ],
  });
  assert.equal(open.action.state, 'awaiting_confirmation');
  assert.equal(open.action.canConfirm, true);
  assert.equal(open.action.blockedReason, null);
  assert.equal(open.action.options.length, 1);
  assert.equal(open.action.fee?.text, 'AUD 15.00');
  assert.equal(open.verification?.verified, true);
  assert.equal(open.verification?.attemptsLimit, 3);

  const expired = deriveCustomerChatView(snapshot, { now: '2026-03-04T04:00:00.000Z' });
  assert.equal(expired.action.canConfirm, false);
  assert.equal(expired.verificationRequired, true);
  assert.equal(expired.verification?.verified, false);
  assert.equal(expired.action.blockedReason?.code, 'verification_required');
  assert.deepEqual(expired.verificationScope, {
    resourceType: 'booking',
    resourceSuffix: '…4051',
    actions: ['booking.update'],
  });
});

test('withdrawn proposals do not expose confirmation controls or quote details', () => {
  const snapshot = awaitingConfirmation(confirmed);
  for (const status of ['rejected', 'superseded', 'expired'] as const) {
    const view = deriveCustomerChatView({ ...snapshot, proposal: { ...snapshot.proposal!, status } }, {
      now: CONFIRMED_AT,
    });
    assert.equal(view.action.state, 'none');
    assert.equal(view.action.proposalId, null);
    assert.equal(view.action.parametersDigest, null);
    assert.equal(view.action.canConfirm, false);
    assert.equal(view.action.fee, null);
    assert.deepEqual(view.action.details, []);
  }
});

test('pending, unknown and failed operations are distinct states', () => {
  const pending = deriveCustomerChatView(
    withOperation(confirmed, { status: 'pending', statusDetail: 'dispatched', requiresReconciliation: false }),
    { now: CONFIRMED_AT },
  );
  assert.equal(pending.action.state, 'pending');
  assert.match(pending.action.note, /processing/);

  const unknown = deriveCustomerChatView(
    withOperation(confirmed, {
      status: 'unknown',
      statusDetail: 'timeout_after_write',
      requiresReconciliation: true,
    }),
    { now: CONFIRMED_AT },
  );
  assert.equal(unknown.action.state, 'needs_review');
  assert.match(unknown.action.note, /could not confirm/i);

  const failed = deriveCustomerChatView(
    withOperation(confirmed, { status: 'rejected', statusDetail: 'validation_failed', requiresReconciliation: false }),
    {
      now: CONFIRMED_AT,
      options: [{ optionId: 'fri-1100', label: 'Friday 6 March at 11:00' }],
    },
  );
  assert.equal(failed.action.state, 'failed');
  assert.equal(failed.action.options.length, 1);
  assert.equal(failed.action.fee?.text, 'AUD 15.00', 'the fee stays visible when a change fails');
});

test('an approval that is waiting on an operator is shown as such', () => {
  const snapshot = caseSnapshotSchema.parse(refundAwaitingApproval) as CaseSnapshot;
  const view = deriveCustomerChatView(snapshot, { now: '2026-03-04T02:30:00.000Z' });
  assert.equal(view.action.state, 'awaiting_approval');
  assert.match(view.action.note, /approve/);
  assert.equal(view.action.canConfirm, false);
});

test('an operator-owned case stops automated confirmation', () => {
  const snapshot = awaitingConfirmation(confirmed);
  const owned = caseSnapshotSchema.parse({
    ...snapshot,
    case: {
      ...snapshot.case,
      owner: { kind: 'operator', ownerId: 'aaaaaaaa-0000-4000-8000-000000000002', claimVersion: 2, automationPaused: true },
    },
  }) as CaseSnapshot;
  const view = deriveCustomerChatView(owned, { now: '2026-03-04T02:30:00.000Z' });
  assert.equal(view.action.state, 'handed_off');
  assert.equal(view.action.canConfirm, false);
  assert.equal(view.resume.resumable, true);
});

test('the transcript marks what each concierge reply is allowed to claim', () => {
  const transcript = toChatTranscript([
    fixtures.inboundMessage,
    fixtures.outboundConfirmed,
    fixtures.outboundPending,
    fixtures.outboundAnswer,
  ]);
  assert.equal(transcript.length, 4);
  assert.deepEqual(
    transcript.map((message) => message.messageId),
    [
      fixtures.inboundMessage.messageId,
      fixtures.outboundAnswer.messageId,
      fixtures.outboundPending.messageId,
      fixtures.outboundConfirmed.messageId,
    ],
    'the transcript is ordered by when each message was sent',
  );
  const [inbound, answered, pending, confirmedReply] = transcript;
  assert.equal(inbound?.role, 'customer');
  assert.equal(inbound?.resolution, null);
  assert.equal(confirmedReply?.role, 'concierge');
  assert.equal(confirmedReply?.resolution?.kind, 'confirmed');
  assert.equal(confirmedReply?.resolution?.label, 'Confirmed · BK-88213');
  assert.equal(pending?.resolution?.kind, 'pending');
  assert.equal(answered?.resolution?.kind, 'answered');
});

test('a case with no proposal still renders its request', () => {
  const snapshot = caseSnapshotSchema.parse({
    ...confirmed,
    proposal: undefined,
    decision: undefined,
    operations: [],
    messages: [],
  }) as CaseSnapshot;
  const view = deriveCustomerChatView(snapshot, { now: CONFIRMED_AT });
  assert.equal(view.action.state, 'none');
  assert.equal(view.requestSummary, confirmed.case.request.summary);
  assert.deepEqual(view.action.details, []);
});

test('formatting helpers keep slot times company-local and mask record keys', () => {
  assert.equal(formatSlot({ date: '2026-03-06', startTime: '10:00' }), 'Friday 6 March at 10:00 (Australia/Sydney time)');
  assert.equal(formatSlot({ date: '2026-03-06', startTime: '10:00' }, 'en-AU', 'Australia/Perth'), 'Friday 6 March at 10:00 (Australia/Perth time)');
  assert.equal(maskResourceId('1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051'), '…4051');
});
