import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';
import type { Verification } from '@teekirol/shared-types';

import {
  bookingWorld,
  dispatchRequest,
  refundWorld,
} from './support.js';

/**
 * Dispatch boundary behaviour: what is written, what is refused, and what is recorded when
 * the provider's answer is ambiguous. Every test runs against the shared fixtures and the
 * in-memory store, never a real backend.
 */

test('a verified, confirmed, allowed booking change is written exactly once', async () => {
  const world = await bookingWorld();

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'confirmed');
  if (outcome.kind !== 'confirmed') return;

  assert.equal(outcome.externalReference, 'BK-9001');
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);

  const operation = world.store.operation(world.operation.operationId);
  assert.equal(operation?.status, 'confirmed');
  assert.equal(operation?.attempts.length, 1);
  assert.equal(operation?.attempts[0]?.operationKey, operation?.operationKey);
  assert.equal(operation?.externalReference, 'BK-9001');

  const serviceCase = world.store.serviceCase(world.caseId);
  assert.equal(serviceCase?.status, 'resolved');
  assert.equal(serviceCase?.lastConfirmedStep.step, 'outcome_confirmed');
  assert.equal(serviceCase?.lastConfirmedStep.operationId, world.operation.operationId);
  assert.equal(serviceCase?.pendingActions[0]?.status, 'confirmed');

  const kinds = world.store.auditKinds();
  assert.ok(kinds.includes('operation_claimed'));
  assert.ok(kinds.includes('operation_dispatched'));
  assert.ok(kinds.includes('operation_result_recorded'));
});

test('a repeated dispatch after confirmation never reaches the provider again', async () => {
  const world = await bookingWorld();
  const first = await world.execution.dispatch(dispatchRequest(world, 'voice-1'));
  assert.equal(first.kind, 'confirmed');

  const second = await world.execution.dispatch(dispatchRequest(world, 'web-chat-1'));
  assert.equal(second.kind, 'blocked');
  if (second.kind !== 'blocked') return;
  assert.equal(second.block.reason, 'terminal_operation');
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
  assert.equal(world.store.operation(world.operation.operationId)?.attempts.length, 1);
});

test('two channels confirming at once produce one claim and one backend write', async () => {
  const world = await bookingWorld();

  let release: () => void = () => {};
  world.connector.gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const voice = world.execution.dispatch(dispatchRequest(world, 'voice-1'));
  // Let the voice dispatch claim the operation and reach the provider.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const chat = await world.execution.dispatch(dispatchRequest(world, 'web-chat-1'));
  assert.equal(chat.kind, 'concurrent_dispatch');
  if (chat.kind === 'concurrent_dispatch') {
    assert.equal(chat.claimedBy, world.customer.actorId);
  }

  release();
  const voiceOutcome = await voice;
  assert.equal(voiceOutcome.kind, 'confirmed');
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
  assert.equal(world.store.operation(world.operation.operationId)?.attempts.length, 1);
});

test('a backend rejection is a rejection, not an unknown outcome', async () => {
  const world = await bookingWorld();
  world.connector.behaviour = 'reject';

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;

  assert.equal(outcome.error.code, 'slot_unavailable');
  assert.equal(outcome.operation.status, 'rejected');
  assert.equal(outcome.operation.requiresReconciliation, false);
  assert.equal(outcome.operation.externalReference, undefined);
  assert.equal(world.connector.appliedWrites, 0);
  assert.equal(world.store.serviceCase(world.caseId)?.status, 'awaiting_customer');
});

test('a timeout after the provider applied the write stays unknown until lookup resolves it', async () => {
  const world = await bookingWorld();
  world.connector.behaviour = 'timeout_after_apply';

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'unknown');
  if (outcome.kind !== 'unknown') return;
  assert.equal(outcome.nextStep, 'lookup');
  assert.equal(outcome.operation.status, 'unknown');
  assert.equal(outcome.operation.requiresReconciliation, true);
  assert.equal(outcome.operation.externalReference, undefined);
  assert.equal(world.connector.appliedWrites, 1);

  const reconciled = await world.execution.reconcile({
    companyId: world.companyId,
    operationId: world.operation.operationId,
  });
  assert.equal(reconciled.kind, 'reconciled');
  if (reconciled.kind !== 'reconciled') return;
  assert.equal(reconciled.operation.status, 'confirmed');
  assert.equal(reconciled.operation.externalReference, 'BK-9001');
  assert.equal(reconciled.operation.operationKey, world.operation.operationKey);
  // The lookup resolved it; the write was not repeated.
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
  assert.equal(world.store.serviceCase(world.caseId)?.status, 'resolved');
});

test('a verification for another booking of the same type cannot authorise the request', async () => {
  const world = await bookingWorld();
  // The customer may act on a second booking and the verification was scoped to it, so
  // the shared guard passes. Only the exact resource id in the typed request can catch it.
  const otherBookingId = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4099';
  const otherBooking: Verification = {
    ...world.verification,
    scope: { ...world.verification.scope, resourceId: otherBookingId },
  };
  world.store.seed({
    actors: [
      {
        ...world.customer,
        authorities: [
          ...world.customer.authorities,
          { resourceType: 'booking', resourceId: otherBookingId, permissions: ['read', 'write'] },
        ],
      },
    ],
    verifications: [otherBooking],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  // The shared `evaluateDispatchGuard` in @teekirol/shared-types checks the resource
  // binding, the verification subject and the approval scope itself as of contract
  // commit 5dd2a0e, so the merged contract refuses before this layer's extra check runs.
  // Either code is a refusal: the assertion below proves nothing was dispatched.
  assert.ok(
    outcome.block.code === 'contract_guard' || outcome.block.code === 'resource_binding_mismatch',
    `unexpected block ${outcome.block.code}`,
  );
  assert.equal(outcome.block.reason, 'authority_missing');
  assert.equal(world.connector.calls.length, 0);
});

test('a verification issued to another person cannot authorise the request', async () => {
  const world = await bookingWorld();
  world.store.seed({ verifications: [{ ...world.verification, subjectActorId: world.operator.actorId }] });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  // The shared `evaluateDispatchGuard` in @teekirol/shared-types checks the resource
  // binding, the verification subject and the approval scope itself as of contract
  // commit 5dd2a0e, so the merged contract refuses before this layer's extra check runs.
  // Either code is a refusal: the assertion below proves nothing was dispatched.
  assert.ok(
    outcome.block.code === 'contract_guard' || outcome.block.code === 'verification_subject_mismatch',
    `unexpected block ${outcome.block.code}`,
  );
  assert.equal(world.connector.calls.length, 0);
});

test('an expired verification stops the write before the claim', async () => {
  const world = await bookingWorld();
  world.store.seed({ verifications: [{ ...world.verification, expiresAt: '2026-03-04T02:19:00.000Z' }] });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'verification_expired');
  assert.equal(world.connector.calls.length, 0);
});

test('a changed parameter invalidates the customer confirmation', async () => {
  const world = await bookingWorld();
  // The change stays inside the absolute fee ceiling, so the only reason to refuse is the
  // confirmation binding: a fee above the ceiling is a platform refusal that takes precedence
  // and would hide the stale-confirmation behaviour this test exists to prove.
  world.store.seed({
    proposals: [
      {
        ...world.proposal,
        parameters: { ...world.proposal.parameters, feeMinor: 2500 },
      },
    ],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'confirmation_stale');
  assert.equal(world.connector.calls.length, 0);
});

test('a fee above the absolute ceiling is refused even with a matching confirmation', async () => {
  const world = await bookingWorld();
  const changed = { ...world.proposal.parameters, feeMinor: 9500 };
  const digest = parametersDigest(changed);
  const confirmation = world.proposal.confirmation;
  world.store.seed({
    proposals: [
      {
        ...world.proposal,
        parameters: changed,
        // The confirmation is made against the changed parameters, so the immutable ceiling is
        // the only thing left that can refuse the write, and no policy or approval can raise it.
        parametersDigest: digest,
        ...(confirmation === undefined ? {} : { confirmation: { ...confirmation, parametersDigest: digest } }),
      },
    ],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.code, 'booking_ceiling_refused');
  assert.equal(outcome.block.reason, 'policy_not_allowing');
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('a superseded policy version is re-evaluated instead of dispatched', async () => {
  const world = await bookingWorld();
  world.policy.set('booking.update', { policyId: 'booking-changes', version: '3.3.0' });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 're_evaluate');
  if (outcome.kind !== 're_evaluate') return;
  assert.equal(outcome.code, 'policy_version_superseded');
  assert.equal(world.connector.calls.length, 0);
});

test('a disabled action forces re-evaluation, not a silent reuse of the decision', async () => {
  const world = await bookingWorld();
  world.policy.set('booking.update', null);

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 're_evaluate');
  if (outcome.kind !== 're_evaluate') return;
  assert.equal(outcome.code, 'policy_registry_changed');
  assert.equal(world.connector.calls.length, 0);
});

test('an approved refund above the threshold is written once', async () => {
  const world = await refundWorld();

  const outcome = await world.execution.dispatch(dispatchRequest(world, 'voice-refund-1'));
  assert.equal(outcome.kind, 'confirmed');
  if (outcome.kind !== 'confirmed') return;
  assert.equal(outcome.operation.status, 'confirmed');
  assert.equal(world.connector.appliedWrites, 1);
  // The recorded guarantees travel with the operation for the audit trail.
  assert.equal(outcome.operation.connector.idempotentWrite, false);

  const again = await world.execution.dispatch(dispatchRequest(world, 'web-chat-refund-1'));
  assert.equal(again.kind, 'blocked');
  assert.equal(world.connector.appliedWrites, 1);
});

test('an approval without a validity window does not release the refund', async () => {
  const world = await refundWorld();
  const approval = world.approval;
  assert.ok(approval !== null);
  if (approval === null) return;
  const { authorization: _dropped, ...withoutWindow } = approval;
  world.store.seed({ approvals: [{ ...withoutWindow } as typeof approval] });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.code, 'approval_expired');
  assert.equal(world.connector.calls.length, 0);
});

test('an expired approval does not release the refund', async () => {
  const world = await refundWorld();
  const approval = world.approval;
  if (approval === null) return;
  world.store.seed({
    approvals: [{ ...approval, authorization: { validUntil: '2026-03-04T02:19:00.000Z' } }],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  // The shared `evaluateDispatchGuard` in @teekirol/shared-types checks the resource
  // binding, the verification subject and the approval scope itself as of contract
  // commit 5dd2a0e, so the merged contract refuses before this layer's extra check runs.
  // Either code is a refusal: the assertion below proves nothing was dispatched.
  assert.ok(
    outcome.block.code === 'contract_guard' || outcome.block.code === 'approval_expired',
    `unexpected block ${outcome.block.code}`,
  );
  assert.equal(world.connector.calls.length, 0);
});

test('an approval from a role the policy did not ask for does not release the refund', async () => {
  const world = await refundWorld();
  const approval = world.approval;
  if (approval === null) return;
  world.store.seed({
    approvals: [
      {
        ...approval,
        decision: {
          ...approval.decision!,
          decidedBy: { actorId: world.operator.actorId, role: 'support_agent' },
        },
      },
    ],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  // The shared `evaluateDispatchGuard` in @teekirol/shared-types checks the resource
  // binding, the verification subject and the approval scope itself as of contract
  // commit 5dd2a0e, so the merged contract refuses before this layer's extra check runs.
  // Either code is a refusal: the assertion below proves nothing was dispatched.
  assert.ok(
    outcome.block.code === 'contract_guard' || outcome.block.code === 'approval_role_unauthorized',
    `unexpected block ${outcome.block.code}`,
  );
  assert.equal(world.connector.calls.length, 0);
});

test('an approval recorded for another case or company never releases the refund', async () => {
  const world = await refundWorld();
  const approval = world.approval;
  if (approval === null) return;

  world.store.seed({ approvals: [{ ...approval, caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3999' }] });
  const wrongCase = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(wrongCase.kind, 'blocked');
  if (wrongCase.kind === 'blocked') {
    // The fake store keys approvals by proposal, so a mismatched record is still read;
    // the approval must be refused on its own identifiers. The merged shared guard may
    // refuse it first.
    assert.ok(
      wrongCase.block.code === 'approval_scope_mismatch' || wrongCase.block.code === 'contract_guard',
      `unexpected block ${wrongCase.block.code}`,
    );
  }

  world.store.seed({
    approvals: [{ ...approval, companyId: '00000000-0000-4000-8000-0000000000ff' }],
  });
  const wrongCompany = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(wrongCompany.kind, 'blocked');
  if (wrongCompany.kind === 'blocked') {
    assert.ok(
      wrongCompany.block.code === 'approval_scope_mismatch' || wrongCompany.block.code === 'contract_guard',
      `unexpected block ${wrongCompany.block.code}`,
    );
  }
  assert.equal(world.connector.calls.length, 0);
});

test('a refund awaiting approval is not dispatched', async () => {
  const world = await refundWorld({ withApproval: false });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'awaiting_approval');
  assert.equal(world.connector.calls.length, 0);
});
