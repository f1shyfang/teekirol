import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertSupportedContractVersion,
  caseSnapshotSchema,
  claimsVerifiedResolution,
  confirmationMatchesProposal,
  deliveryKey,
  evaluateDispatchGuard,
  findVerificationSecrets,
  healthResponseSchema,
  inboundMessageSchema,
  isSupportedContractVersion,
  outboundMessageSchema,
  parametersDigest,
  planOperationRetry,
  reconcileOperation,
  verificationAuthorizes,
} from '../src/index.js';
import type { CaseSnapshot, DispatchContext } from '../src/index.js';
import { loadFixture } from './support/fixtures.js';

/** Behavioural tests for the helpers that carry contract meaning. */

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`the fixture is missing its ${label}`);
  return value;
}

const snapshot: CaseSnapshot = caseSnapshotSchema.parse(loadFixture('valid/case-snapshot.booking-confirmed.json'));
const customer = required(
  snapshot.actors.find((actor) => actor.kind === 'customer'),
  'customer actor',
);
const verification = required(snapshot.verification, 'scoped verification');
const proposal = required(snapshot.proposal, 'action proposal');
const operation = required(snapshot.operations[0], 'operation');
const decision = required(snapshot.decision, 'policy decision');

/** The operation as it stands immediately before dispatch: not yet sent, never attempted. */
const pendingOperation = {
  ...operation,
  status: 'pending' as const,
  statusDetail: 'awaiting_dispatch' as const,
  attempts: [],
  externalReference: undefined,
  lastReconciledAt: undefined,
};

function dispatchContext(overrides: Partial<DispatchContext> = {}): DispatchContext {
  return {
    actor: customer,
    serviceCase: snapshot.case,
    verification,
    proposal,
    operation: pendingOperation,
    decision,
    approval: null,
    handoff: null,
    now: '2026-03-04T02:19:30.000Z',
    ...overrides,
  };
}

test('the existing health export is preserved', () => {
  assert.deepEqual(healthResponseSchema.parse({ status: 'ok' }), { status: 'ok' });
  assert.equal(healthResponseSchema.safeParse({ status: 'down' }).success, false);
});

test('contract versions are checked before a document is read', () => {
  assert.equal(isSupportedContractVersion('1.0'), true);
  assert.equal(isSupportedContractVersion('1.7'), true);
  assert.equal(isSupportedContractVersion('2.0'), false);
  assert.equal(assertSupportedContractVersion('1.0'), '1.0');
  assert.throws(() => assertSupportedContractVersion('2.0'), /unsupported contract version/);
  assert.throws(() => assertSupportedContractVersion(undefined), /unsupported contract version/);
});

test('delivery keys deduplicate a repeated channel delivery', () => {
  const message = inboundMessageSchema.parse(loadFixture('valid/inbound-message.voice-transcript.json'));
  assert.equal(deliveryKey(message), 'voice:+61412345678:voice-call-3f9a12-0001');
  const repeat = inboundMessageSchema.parse({
    ...message,
    messageId: '22222222-0000-4000-8000-000000000009',
  });
  assert.equal(deliveryKey(repeat), deliveryKey(message));
});

test('a pending reply does not claim the request is resolved', () => {
  const confirmed = outboundMessageSchema.parse(loadFixture('valid/outbound-message.action-confirmed.json'));
  const pending = outboundMessageSchema.parse(loadFixture('valid/outbound-message.pending-update.json'));
  const answer = outboundMessageSchema.parse(loadFixture('valid/outbound-message.answer-from-record.json'));
  assert.equal(claimsVerifiedResolution(confirmed), true);
  assert.equal(claimsVerifiedResolution(answer), true);
  assert.equal(claimsVerifiedResolution(pending), false);
});

test('a confirmation stops matching once the parameters change', () => {
  assert.equal(confirmationMatchesProposal(proposal), true);
  const changed = { ...proposal, parameters: { ...proposal.parameters, feeMinor: 9500 } };
  assert.equal(confirmationMatchesProposal(changed), false);
  assert.notEqual(parametersDigest(changed.parameters), proposal.parametersDigest);
});

test('an unknown outcome is never retried and never read as a rejection', () => {
  const unknown = {
    ...operation,
    status: 'unknown' as const,
    statusDetail: 'timeout_after_write' as const,
    requiresReconciliation: true,
  };
  assert.deepEqual(planOperationRetry(unknown), {
    retry: 'reconcile_first',
    reason: 'the outcome is unknown; look up the operation key before any retry',
  });
  const withoutLookup = { ...unknown, connector: { ...unknown.connector, lookupSupported: false } };
  assert.equal(planOperationRetry(withoutLookup).retry, 'forbidden');
  assert.equal(planOperationRetry(operation).retry, 'forbidden');
});

test('a failed write is only repeated when the provider makes it safe', () => {
  const failed = { ...operation, status: 'failed' as const, externalReference: undefined };
  const idempotent = { ...failed, connector: { ...failed.connector, idempotentWrite: true } };
  assert.equal(planOperationRetry(idempotent).retry, 'allowed');
  const plain = { ...failed, connector: { ...failed.connector, idempotentWrite: false } };
  assert.equal(planOperationRetry(plain).retry, 'reconcile_first');
  const opaque = { ...plain, connector: { ...plain.connector, lookupSupported: false } };
  assert.equal(planOperationRetry(opaque).retry, 'forbidden');
});

test('a lookup resolves an unknown operation with the same key and reference', () => {
  const unknown = {
    ...operation,
    status: 'unknown' as const,
    statusDetail: 'timeout_after_write' as const,
    requiresReconciliation: true,
    externalReference: undefined,
  };
  const reconciled = reconcileOperation(unknown, {
    found: true,
    status: 'confirmed',
    externalReference: 'BK-88213',
    observedAt: '2026-03-04T02:21:00.000Z',
  });
  assert.equal(reconciled.status, 'confirmed');
  assert.equal(reconciled.externalReference, 'BK-88213');
  assert.equal(reconciled.requiresReconciliation, false);
  assert.equal(reconciled.operationKey, unknown.operationKey);
  assert.equal(reconciled.attempts[0]?.outcome, 'succeeded');
});

test('a verification authorises only its own action, before it expires', () => {
  assert.equal(verificationAuthorizes(verification, '2026-03-04T02:19:00.000Z', 'booking.update'), true);
  assert.equal(verificationAuthorizes(verification, '2026-03-04T03:16:00.000Z', 'booking.update'), false);
  assert.equal(verificationAuthorizes(verification, '2026-03-04T02:19:00.000Z', 'refund.issue'), false);
  const expired = { ...verification, status: 'expired' as const };
  assert.equal(verificationAuthorizes(expired, '2026-03-04T02:19:00.000Z', 'booking.update'), false);
});

test('a verification secret is found wherever it is recorded', () => {
  assert.deepEqual(findVerificationSecrets(loadFixture('valid/verification.succeeded-booking.json')), []);
  assert.deepEqual(findVerificationSecrets(loadFixture('invalid/action-proposal.secret-in-parameters.json')), [
    '$.parameters.otp',
  ]);
});

test('a complete booking change may be dispatched', () => {
  assert.deepEqual(evaluateDispatchGuard(dispatchContext()), { kind: 'allowed' });
});

test('an operator owned case blocks the automated write', () => {
  const owner = {
    kind: 'operator' as const,
    ownerId: customer.actorId,
    claimedAt: '2026-03-04T02:19:00.000Z',
    claimVersion: 2,
    automationPaused: true,
  };
  const result = evaluateDispatchGuard(dispatchContext({ serviceCase: { ...snapshot.case, owner } }));
  assert.equal(result.kind === 'blocked' ? result.reason : 'allowed', 'ownership_handoff');
});

test('an expired or unscoped verification blocks the write', () => {
  const expired = evaluateDispatchGuard(
    dispatchContext({ verification: { ...verification, expiresAt: '2026-03-04T02:10:00.000Z' } }),
  );
  assert.equal(expired.kind === 'blocked' ? expired.reason : 'allowed', 'verification_expired');
  const wrongAction = evaluateDispatchGuard(
    dispatchContext({ verification: { ...verification, scope: { ...verification.scope, actions: ['refund.issue'] } } }),
  );
  assert.equal(wrongAction.kind === 'blocked' ? wrongAction.reason : 'allowed', 'verification_expired');
});

test('authority over a different booking blocks the write', () => {
  const readOnly = {
    ...customer,
    authorities: [
      {
        resourceType: 'booking' as const,
        resourceId: '00000000-0000-4000-8000-000000000000',
        permissions: ['write' as const],
      },
    ],
  };
  const result = evaluateDispatchGuard(dispatchContext({ actor: readOnly }));
  assert.equal(result.kind === 'blocked' ? result.reason : 'allowed', 'authority_missing');
});

test('a changed parameter invalidates the confirmation before dispatch', () => {
  const changed = { ...proposal, parameters: { ...proposal.parameters, feeMinor: 9500 } };
  const result = evaluateDispatchGuard(dispatchContext({ proposal: changed }));
  assert.equal(result.kind === 'blocked' ? result.reason : 'allowed', 'confirmation_stale');
});

test('policy review and denial block the write', () => {
  const review = evaluateDispatchGuard(
    dispatchContext({
      decision: { ...decision, outcome: 'review', conflicts: [{ ruleId: 'r1', description: 'two rules disagree' }] },
    }),
  );
  assert.equal(review.kind === 'blocked' ? review.reason : 'allowed', 'policy_not_allowing');
  const deny = evaluateDispatchGuard(dispatchContext({ decision: { ...decision, outcome: 'deny' } }));
  assert.equal(deny.kind === 'blocked' ? deny.reason : 'allowed', 'policy_not_allowing');
});

test('an approval requirement blocks the write until an operator approves', () => {
  const needingApproval = {
    ...decision,
    outcome: 'require_approval' as const,
    approvalRequirement: { approverRole: 'refund_approver' },
  };
  const result = evaluateDispatchGuard(dispatchContext({ decision: needingApproval }));
  assert.equal(result.kind === 'blocked' ? result.reason : 'allowed', 'awaiting_approval');
});

test('an unknown earlier outcome must be reconciled before another dispatch', () => {
  const unknown = evaluateDispatchGuard(
    dispatchContext({
      operation: { ...operation, status: 'unknown', statusDetail: 'timeout_after_write', requiresReconciliation: true },
    }),
  );
  assert.equal(unknown.kind === 'blocked' ? unknown.reason : 'allowed', 'requires_reconciliation');
  const confirmed = evaluateDispatchGuard(dispatchContext({ operation: { ...operation, status: 'confirmed' } }));
  assert.equal(confirmed.kind === 'blocked' ? confirmed.reason : 'allowed', 'terminal_operation');
});

test('records from another company never pass the guard', () => {
  const otherCompany = '00000000-0000-4000-8000-0000000000ff';
  const result = evaluateDispatchGuard(dispatchContext({ operation: { ...operation, companyId: otherCompany } }));
  assert.equal(result.kind === 'blocked' ? result.reason : 'allowed', 'company_mismatch');
});
