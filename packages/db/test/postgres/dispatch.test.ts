/**
 * PostgreSQL suite: dispatch claims, ownership races and approval binding.
 *
 * These are the regressions the pilot depends on: two channels confirming at once
 * produce at most one backend write, an unknown outcome is reconciled instead of
 * retried, a handoff stops automated dispatch, and an operator takeover and a
 * dispatcher cannot both win the same version.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  approvalAuthorizes,
  createActionProposal,
  evaluateDispatchGuard,
  type ActionProposal,
} from '@teekirol/shared-types';

import { COMPANY_A, errorCode, freshHarness } from '../support/harness.js';
import { seedOpenBookingCase } from '../support/seed.js';
import {
  bookingConfirmedSnapshot,
  nextUuid,
  operatorAcceptedHandoff,
  pendingBookingOperation,
  pendingRefundApproval,
  refundAwaitingApprovalSnapshot,
  legacyWebChatOrigin,
} from '../support/fixtures.js';

test('a pending operation is claimed once and carries its operation key', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const claim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(claim.kind, 'claimed');
    if (claim.kind !== 'claimed') return;
    assert.equal(claim.operation.status, 'in_flight');
    assert.equal(claim.operation.statusDetail, 'dispatched');
    assert.equal(claim.operation.operationKey, operation.operationKey);

    const second = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-web-chat',
        claimedAt: '2026-03-04T02:21:05.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(second.kind, 'already_claimed');
    if (second.kind !== 'already_claimed') return;
    assert.equal(second.claimedBy, 'dispatcher-voice');
  } finally {
    await harness.close();
  }
});

test('two channels confirming at once produce one dispatch claim', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const claim = (claimedBy: string) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.operations.claimDispatch({
          companyId: COMPANY_A,
          operationId: operation.operationId,
          claimedBy,
          claimedAt: '2026-03-04T02:21:00.000Z',
          expectedStatus: 'pending',
        }),
      );

    const outcomes = await Promise.all([claim('dispatcher-voice'), claim('dispatcher-web-chat')]);
    const kinds = outcomes.map((outcome) => outcome.kind).sort();
    assert.deepEqual(kinds, ['already_claimed', 'claimed']);

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.findById(COMPANY_A, operation.operationId),
    );
    assert.equal(stored?.status, 'in_flight');
    assert.equal(stored?.attempts.length, 0, 'no attempt was recorded by the losing claim');

    const claimed = outcomes.find((outcome) => outcome.kind === 'claimed');
    assert.ok(claimed && claimed.kind === 'claimed');
    const losers = outcomes.filter((outcome) => outcome.kind === 'already_claimed');
    assert.equal(losers.length, 1);
    assert.equal(
      await harness.prisma.operation.count({ where: { companyId: COMPANY_A, status: 'in_flight' } }),
      1,
    );
  } finally {
    await harness.close();
  }
});

test('the recorded attempt reuses the operation key and closes the operation', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const claim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.ok(claim.kind === 'claimed');
    if (claim.kind !== 'claimed') return;

    const result = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.recordAttemptResult({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimToken: claim.claimToken,
        attempt: {
          attemptNumber: 1,
          operationKey: operation.operationKey,
          startedAt: '2026-03-04T02:21:10.000Z',
          finishedAt: '2026-03-04T02:21:12.000Z',
          outcome: 'succeeded',
        },
        status: 'confirmed',
        statusDetail: 'dispatched',
        externalReference: 'BK-88213-C1',
        requiresReconciliation: false,
      }),
    );

    assert.equal(result.status, 'confirmed');
    assert.equal(result.externalReference, 'BK-88213-C1');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].operationKey, operation.operationKey);

    const again = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:22:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(again.kind, 'blocked');
    if (again.kind !== 'blocked') return;
    assert.equal(again.reason, 'terminal_operation');
  } finally {
    await harness.close();
  }
});

test('a claim token holder is the only writer allowed to record the result', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.operations.recordAttemptResult({
            companyId: COMPANY_A,
            operationId: operation.operationId,
            claimToken: nextUuid(),
            attempt: {
              attemptNumber: 1,
              operationKey: operation.operationKey,
              startedAt: '2026-03-04T02:21:10.000Z',
              outcome: 'succeeded',
            },
            status: 'confirmed',
            statusDetail: 'dispatched',
            requiresReconciliation: false,
          }),
        ),
      (error: unknown) => errorCode(error) === 'claim_lost',
    );

    const stored = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.findById(COMPANY_A, operation.operationId),
    );
    assert.equal(stored?.status, 'in_flight', 'a lost claim cannot change the operation');
    assert.equal(stored?.attempts.length, 0);
  } finally {
    await harness.close();
  }
});

test('an attempt that reuses a different key is refused', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const claim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.ok(claim.kind === 'claimed');
    if (claim.kind !== 'claimed') return;

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.operations.recordAttemptResult({
            companyId: COMPANY_A,
            operationId: operation.operationId,
            claimToken: claim.claimToken,
            attempt: {
              attemptNumber: 1,
              operationKey: 'booking.change-different-key-20260306',
              startedAt: '2026-03-04T02:21:10.000Z',
              outcome: 'succeeded',
            },
            status: 'confirmed',
            statusDetail: 'dispatched',
            requiresReconciliation: false,
          }),
        ),
      (error: unknown) => errorCode(error) === 'claim_lost',
    );
  } finally {
    await harness.close();
  }
});

test('an unknown outcome blocks dispatch until the connector lookup reconciles it', async () => {
  const harness = await freshHarness();
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const claim = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.ok(claim.kind === 'claimed');
    if (claim.kind !== 'claimed') return;

    const unknown = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.recordAttemptResult({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimToken: claim.claimToken,
        attempt: {
          attemptNumber: 1,
          operationKey: operation.operationKey,
          startedAt: '2026-03-04T02:21:10.000Z',
          outcome: 'unknown',
        },
        status: 'unknown',
        statusDetail: 'timeout_after_write',
        requiresReconciliation: true,
      }),
    );
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.requiresReconciliation, true);

    const blocked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:22:00.000Z',
        expectedStatus: 'unknown',
      }),
    );
    assert.equal(blocked.kind, 'blocked');
    if (blocked.kind !== 'blocked') return;
    assert.equal(blocked.reason, 'requires_reconciliation');

    const reconciled = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.recordLookup({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        observedAt: '2026-03-04T02:23:00.000Z',
        found: true,
        status: 'confirmed',
        externalReference: 'BK-88213-LOOKUP',
      }),
    );
    assert.equal(reconciled.status, 'confirmed');
    assert.equal(reconciled.statusDetail, 'reconciled');
    assert.equal(reconciled.requiresReconciliation, false);
    assert.equal(reconciled.externalReference, 'BK-88213-LOOKUP');
    assert.equal(reconciled.lastReconciledAt, '2026-03-04T02:23:00.000Z');
    assert.equal(reconciled.attempts[0].outcome, 'succeeded');

    const after = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:24:00.000Z',
        expectedStatus: 'confirmed',
      }),
    );
    assert.equal(after.kind, 'blocked');
    if (after.kind !== 'blocked') return;
    assert.equal(after.reason, 'terminal_operation');
  } finally {
    await harness.close();
  }
});

test('a crashed claim is retaken before dispatch but not after an attempt', async () => {
  const harness = await freshHarness({ claimLeaseMs: 1_000 });
  try {
    await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const first = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:21:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(first.kind, 'claimed');
    if (first.kind !== 'claimed') return;

    const reclaim = (claimedBy: string, claimedAt: string) =>
      harness.store.transaction(COMPANY_A, (scope) => scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy,
        claimedAt,
        expectedStatus: 'in_flight',
        expiredClaimToken: first.claimToken,
      }));
    const reclaimTime = '2026-03-04T02:21:10.000Z';
    const candidates = await Promise.all([reclaim('recovery-one', reclaimTime), reclaim('recovery-two', reclaimTime)]);
    assert.deepEqual(candidates.map(({ kind }) => kind).sort(), ['already_claimed', 'claimed']);
    const reclaimed = candidates.find(({ kind }) => kind === 'claimed');
    assert.ok(reclaimed?.kind === 'claimed');
    assert.notEqual(reclaimed.claimToken, first.claimToken);
    assert.equal((await reclaim('stale-recovery', '2026-03-04T02:21:12.000Z')).kind, 'already_claimed');

    // Now simulate the request reaching the provider before the process died: an
    // attempt exists while the operation is still in flight.
    await harness.prisma.operationAttempt.create({
      data: {
        operationId: operation.operationId,
        attemptNumber: 1,
        operationKey: operation.operationKey,
        startedAt: new Date('2026-03-04T02:21:11.000Z'),
        outcome: 'unknown',
      },
    });

    const afterAttempt = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice-restarted',
        claimedAt: '2026-03-04T02:21:30.000Z',
        expectedStatus: 'in_flight',
      }),
    );
    assert.equal(afterAttempt.kind, 'blocked');
    if (afterAttempt.kind !== 'blocked') return;
    assert.equal(afterAttempt.reason, 'requires_reconciliation');
  } finally {
    await harness.close();
  }
});

test('a handoff pauses automated dispatch and releasing it resumes the case', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const handoff = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.cases.recordHandoff(operatorAcceptedHandoff()),
    );
    assert.equal(handoff.automationPaused, true);

    const blocked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:22:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(blocked.kind, 'blocked');
    if (blocked.kind !== 'blocked') return;
    assert.equal(blocked.reason, 'ownership_handoff');

    // Releasing back to automation is refused while the operator still holds it.
    const deniedRelease = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.ownership.release({
        companyId: COMPANY_A,
        caseId: seeded.case.caseId,
        expectedClaimVersion: 1,
        releasedAt: '2026-03-04T02:23:00.000Z',
      }),
    );
    assert.equal(deniedRelease.kind, 'forbidden');
    if (deniedRelease.kind !== 'forbidden') return;
    assert.equal(deniedRelease.reason, 'handoff_active');

    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.handoffs.updateStatus({
        companyId: COMPANY_A,
        handoffId: handoff.handoffId,
        status: 'completed',
        completedAt: '2026-03-04T02:24:00.000Z',
      }),
    );

    const claimed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:25:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(claimed.kind, 'claimed', 'completing the handoff resumes automation');
  } finally {
    await harness.close();
  }
});

test('an operator takeover and a dispatcher cannot both win the same version', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const takeover = () =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.ownership.claim({
          companyId: COMPANY_A,
          caseId: seeded.case.caseId,
          expectedClaimVersion: 1,
          ownerId: nextUuid(),
          claimedAt: '2026-03-04T02:22:00.000Z',
        }),
      );

    const outcomes = await Promise.all([takeover(), takeover()]);
    const kinds = outcomes.map((outcome) => outcome.kind).sort();
    assert.deepEqual(kinds, ['changed', 'stale']);

    const stale = outcomes.find((outcome) => outcome.kind === 'stale');
    assert.ok(stale && stale.kind === 'stale');
    assert.equal(stale.currentOwner.claimVersion, 2);
    assert.equal(stale.currentOwner.kind, 'operator');

    const blocked = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.claimDispatch({
        companyId: COMPANY_A,
        operationId: operation.operationId,
        claimedBy: 'dispatcher-voice',
        claimedAt: '2026-03-04T02:23:00.000Z',
        expectedStatus: 'pending',
      }),
    );
    assert.equal(blocked.kind, 'blocked');
    if (blocked.kind !== 'blocked') return;
    assert.equal(blocked.reason, 'ownership_handoff');

    const released = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.ownership.release({
        companyId: COMPANY_A,
        caseId: seeded.case.caseId,
        expectedClaimVersion: 2,
        releasedAt: '2026-03-04T02:24:00.000Z',
      }),
    );
    assert.equal(released.kind, 'changed');
    if (released.kind !== 'changed') return;
    assert.equal(released.owner.kind, 'automation');
    assert.equal(released.owner.claimVersion, 3);
  } finally {
    await harness.close();
  }
});

test('a changed parameter set invalidates an earlier approval', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = refundAwaitingApprovalSnapshot();
    await harness.store.transaction(COMPANY_A, async (scope) => {
      await scope.cases.insert(snapshot.case, legacyWebChatOrigin());
      await scope.verifications.record(snapshot.verification!);
      await scope.cases.recordProposal(snapshot.proposal!);
      await scope.cases.recordDecision(snapshot.decision!);
      await scope.cases.recordApproval(pendingRefundApproval());
    });

    const pending = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.approvals.findById(COMPANY_A, pendingRefundApproval().approvalId),
    );
    assert.equal(pending?.status, 'pending');

    // The customer changes the amount: a new proposal, a new digest.
    const changedProposal: ActionProposal = createActionProposal({
      proposalId: nextUuid(),
      caseId: snapshot.case.caseId,
      companyId: COMPANY_A,
      workflow: 'issue_refund',
      action: 'refund.issue',
      proposedBy: { kind: 'ai' },
      proposedAt: '2026-03-04T02:30:00.000Z',
      parameters: { ...(snapshot.proposal!.parameters as Record<string, unknown>), amountMinor: 65000 },
      status: 'awaiting_confirmation',
    });

    assert.equal(
      approvalAuthorizes(pending!, changedProposal),
      false,
      'an approval never authorises parameters the operator did not see',
    );

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.approvals.decide({
            companyId: COMPANY_A,
            approvalId: pendingRefundApproval().approvalId,
            decision: 'approved',
            decidedBy: { actorId: nextUuid(), role: 'refund-approver' },
            decidedAt: '2026-03-04T02:31:00.000Z',
            expectedParametersDigest: changedProposal.parametersDigest,
          }),
        ),
      (error: unknown) => errorCode(error) === 'stale',
    );

    const approved = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.approvals.decide({
        companyId: COMPANY_A,
        approvalId: pendingRefundApproval().approvalId,
        decision: 'approved',
        decidedBy: { actorId: nextUuid(), role: 'refund-approver' },
        decidedAt: '2026-03-04T02:32:00.000Z',
        note: 'Refund within policy for a failed service.',
      }),
    );
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decision?.decidedBy.role, 'refund-approver');

    await assert.rejects(
      async () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.approvals.decide({
            companyId: COMPANY_A,
            approvalId: pendingRefundApproval().approvalId,
            decision: 'rejected',
            decidedBy: { actorId: nextUuid(), role: 'refund-approver' },
            decidedAt: '2026-03-04T02:33:00.000Z',
          }),
        ),
      (error: unknown) => errorCode(error) === 'stale',
    );
  } finally {
    await harness.close();
  }
});

test('the persisted records satisfy the shared dispatch guard', async () => {
  const harness = await freshHarness();
  try {
    const snapshot = await seedOpenBookingCase(harness.store);
    const operation = pendingBookingOperation();
    await harness.store.transaction(COMPANY_A, (scope) => scope.operations.create(operation));

    const records = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.operations.loadDispatchRecords(COMPANY_A, operation.operationId),
    );

    assert.equal(records.operation.operationId, operation.operationId);
    assert.equal(records.serviceCase.caseId, snapshot.case.caseId);
    assert.equal(records.proposal.proposalId, snapshot.proposal!.proposalId);
    assert.equal(records.verification?.verificationId, snapshot.verification!.verificationId);
    assert.equal(records.decision?.outcome, 'allow');
    assert.equal(records.approval, null);
    assert.equal(records.handoff, null);

    const guard = evaluateDispatchGuard({
      actor: snapshot.actors[0]!,
      serviceCase: records.serviceCase,
      verification: records.verification,
      proposal: records.proposal,
      operation: records.operation,
      decision: records.decision,
      approval: records.approval,
      handoff: records.handoff,
      now: '2026-03-04T02:21:00.000Z',
    });
    assert.deepEqual(guard, { kind: 'allowed' });
  } finally {
    await harness.close();
  }
});
