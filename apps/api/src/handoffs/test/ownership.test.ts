import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { caseSnapshotSchema, evaluateDispatchGuard, type CaseSnapshot } from '@teekirol/shared-types';

import {
  FIXED_NOW,
  approvingOperator,
  automationOwnedBookingCase,
  bookingCaseWithDispatchInFlight,
  principalFor,
  requestedHandoff,
  resolvedBookingCase,
  uncertainHandoffSnapshot,
} from './support.js';
import { createHarness, withOperations, withPendingOperation, type Harness } from './harness.js';

function dispatchGuard(snapshot: CaseSnapshot) {
  const proposal = snapshot.proposal;
  const operation = snapshot.operations[0];
  const customer = snapshot.actors.find((actor) => actor.kind === 'customer');
  assert.ok(proposal !== undefined);
  assert.ok(operation !== undefined);
  assert.ok(customer !== undefined);
  return evaluateDispatchGuard({
    actor: customer,
    serviceCase: snapshot.case,
    verification: snapshot.verification ?? null,
    proposal,
    operation,
    decision: snapshot.decision ?? null,
    approval: null,
    handoff: snapshot.handoff ?? null,
    now: FIXED_NOW,
  });
}

function storeSnapshot(harness: Harness): CaseSnapshot {
  const snapshot = harness.store.all()[0]?.snapshot;
  assert.ok(snapshot !== undefined);
  return snapshot;
}

describe('taking ownership', () => {
  it('claims a case, accepts the open handoff and blocks new dispatch', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const principal = principalFor(approvingOperator());

    const transfer = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'customer' },
    });
    assert.equal(transfer.ok, true);

    assert.deepEqual(dispatchGuard(storeSnapshot(harness)), { kind: 'allowed' });

    const result = await harness.cases.claimCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.owner.kind, 'operator');
    assert.equal(result.value.owner.ownerId, principal.actor.actorId);
    assert.equal(result.value.owner.automationPaused, true);
    assert.equal(result.value.claimVersion, 2);
    assert.equal(result.value.handoff?.status, 'accepted');
    assert.equal(result.value.handoff?.assignedTo?.operatorId, principal.actor.actorId);
    assert.equal(result.value.newDispatchBlocked, true);
    assert.deepEqual(result.value.preservedDispatchIds, []);

    assert.equal(harness.ownership.claims.length, 1);
    assert.equal(harness.ownership.claims[0].companyId, snapshot.case.companyId);
    assert.equal(harness.ownership.claims[0].expectedClaimVersion, 1);
    assert.equal(harness.audit.events.at(-1)?.kind, 'handoff_started');

    assert.deepEqual(dispatchGuard(storeSnapshot(harness)), {
      kind: 'blocked',
      reason: 'ownership_handoff',
      detail: 'an operator owns the case, so automated writes are paused',
    });

    const released = await harness.cases.releaseCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: 2,
      note: 'Customer transfer completed; returning the case to automation.',
    });
    assert.equal(released.ok, true);
    if (!released.ok) return;
    assert.equal(released.value.owner.kind, 'automation');
    assert.equal(released.value.owner.automationPaused, false);
    assert.equal(released.value.newDispatchBlocked, false);
    assert.equal(released.value.handoff?.status, 'completed');
    assert.equal(harness.audit.events.at(-1)?.kind, 'handoff_completed');

    assert.deepEqual(dispatchGuard(withPendingOperation(storeSnapshot(harness))), { kind: 'allowed' });
  });

  it('leaves an already dispatched operation untouched and refuses release until it settles', async () => {
    const harness = createHarness();
    const snapshot = bookingCaseWithDispatchInFlight();
    harness.store.put(snapshot);
    const principal = principalFor(approvingOperator());

    const claim = await harness.cases.claimCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(claim.ok, true);
    if (!claim.ok) return;
    assert.deepEqual(claim.value.preservedDispatchIds, [snapshot.operations[0].operationId]);
    assert.equal(storeSnapshot(harness).operations[0].status, 'in_flight');

    const release = await harness.cases.releaseCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: claim.value.claimVersion,
    });

    assert.equal(release.ok, false);
    if (release.ok) return;
    assert.equal(release.error.code, 'blocked');
    assert.equal(release.error.blockedReason, 'operation_in_flight');
    assert.equal(harness.ownership.releases.length, 0);
  });

  it('returns ownership explicitly once the dispatched work is confirmed', async () => {
    const harness = createHarness();
    const base = automationOwnedBookingCase();
    const operator = approvingOperator();
    const handoff = requestedHandoff({
      status: 'accepted',
      automationPaused: true,
      assignedTo: { operatorId: operator.actorId },
      acceptedAt: '2026-03-04T02:21:00.000Z',
    });
    const snapshot = caseSnapshotSchema.parse({
      ...base,
      case: {
        ...base.case,
        status: 'awaiting_operator',
        owner: {
          kind: 'operator',
          ownerId: operator.actorId,
          claimedAt: '2026-03-04T02:21:00.000Z',
          claimVersion: 2,
          automationPaused: true,
        },
      },
      operations: [
        {
          ...base.operations[0],
          status: 'confirmed',
          statusDetail: 'reconciled',
          externalReference: 'BK-88213',
        },
      ],
      handoff,
    });
    harness.store.put(snapshot);

    const release = await harness.cases.releaseCase(principalFor(operator), snapshot.case.caseId, {
      expectedClaimVersion: 2,
    });

    assert.equal(release.ok, true);
    if (!release.ok) return;
    assert.equal(release.value.owner.kind, 'automation');
    assert.equal(release.value.claimVersion, 3);
    assert.equal(release.value.handoff?.status, 'completed');
    assert.equal(harness.audit.events.at(-1)?.kind, 'handoff_completed');
    assert.deepEqual(dispatchGuard(withPendingOperation(storeSnapshot(harness))), { kind: 'allowed' });
  });

  it('refuses release while an outcome is unknown', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    harness.store.put(snapshot);
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);

    const release = await harness.cases.releaseCase(principalFor(operator), snapshot.case.caseId, {
      expectedClaimVersion: 2,
    });

    assert.equal(release.ok, false);
    if (release.ok) return;
    assert.equal(release.error.code, 'blocked');
    assert.equal(release.error.blockedReason, 'uncertain_operation');
    assert.equal(harness.ownership.releases.length, 0);
  });

  it('refuses to take a resolved case', async () => {
    const harness = createHarness();
    const snapshot = resolvedBookingCase();
    harness.store.put(snapshot);
    const principal = principalFor(approvingOperator());

    const claim = await harness.cases.claimCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });
    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.blockedReason, 'case_not_awaiting_operator');
    assert.equal(harness.ownership.claims.length, 0);

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);
    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.capabilities.canClaim, false);
    assert.equal(detail.value.nextStep, 'This request is resolved. No further action is required.');
  });

  it('refuses release from an operator who does not own the case', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);

    const release = await harness.cases.releaseCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(release.ok, false);
    if (release.ok) return;
    assert.equal(release.error.blockedReason, 'not_case_owner');
    assert.equal(harness.ownership.releases.length, 0);
  });

  it('reports a stale claim version without calling the ownership port', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);

    const claim = await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 7,
    });

    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.code, 'stale_claim');
    assert.equal(claim.error.currentOwner?.claimVersion, 1);
    assert.equal(harness.ownership.claims.length, 0);
  });

  it('refuses to take a case another operator owns', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put({
      ...snapshot,
      case: {
        ...snapshot.case,
        owner: {
          kind: 'operator',
          ownerId: 'aaaaaaaa-0000-4000-8000-000000000009',
          claimedAt: '2026-03-04T02:21:00.000Z',
          claimVersion: 2,
          automationPaused: true,
        },
      },
    });

    const claim = await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 2,
    });

    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.blockedReason, 'already_owned_by_operator');
    assert.equal(harness.ownership.claims.length, 0);
  });

  it('treats a repeated claim by the owner as success without a second transition', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    harness.store.put(snapshot);
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);

    const claim = await harness.cases.claimCase(principalFor(operator), snapshot.case.caseId, {
      expectedClaimVersion: 2,
    });

    assert.equal(claim.ok, true);
    if (!claim.ok) return;
    assert.equal(claim.value.claimVersion, 2);
    assert.equal(harness.ownership.claims.length, 0);
  });

  it('surfaces an ownership block from the port', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    harness.ownership.claimOverride = () => ({
      kind: 'blocked',
      reason: 'case_not_awaiting_operator',
      detail: 'the case moved to awaiting_customer',
    });

    const claim = await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.code, 'blocked');
    assert.equal(claim.error.blockedReason, 'case_not_awaiting_operator');
  });

  it('reports a lost ownership race as a stale claim', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    harness.ownership.claimOverride = () => ({
      kind: 'stale',
      owner: {
        kind: 'operator',
        ownerId: 'aaaaaaaa-0000-4000-8000-000000000009',
        claimedAt: '2026-03-04T02:22:00.000Z',
        claimVersion: 2,
        automationPaused: true,
      },
    });

    const claim = await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.code, 'stale_claim');
    assert.equal(claim.error.currentOwner?.ownerId, 'aaaaaaaa-0000-4000-8000-000000000009');
  });

  it('reports a failed ownership transition instead of a successful claim', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    harness.ownership.failWith = new Error('connection reset');

    const claim = await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.equal(claim.ok, false);
    if (claim.ok) return;
    assert.equal(claim.error.code, 'upstream_unavailable');
    assert.match(claim.error.detail ?? '', /connection reset/);
  });
});

describe('dispatch on already dispatched work', () => {
  it('shows the in-flight operation in the detail view and keeps its identifier', async () => {
    const harness = createHarness();
    const snapshot = bookingCaseWithDispatchInFlight();
    harness.store.put(snapshot);
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);
    const principal = principalFor(operator);
    const claim = await harness.cases.claimCase(principal, snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });
    assert.equal(claim.ok, true);

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);
    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.operations.length, 1);
    assert.equal(detail.value.operations[0].status, 'in_flight');
    assert.deepEqual(detail.value.ownership.dispatchedOperationIds, [snapshot.operations[0].operationId]);
    assert.equal(detail.value.capabilities.canRelease, false);
    assert.equal(detail.value.ownership.release.reason, 'operation_in_flight');
  });
});

describe('case record integrity', () => {
  it('keeps the operation set unchanged when ownership changes', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const before = withOperations(snapshot, snapshot.operations).operations;

    await harness.cases.claimCase(principalFor(approvingOperator()), snapshot.case.caseId, {
      expectedClaimVersion: 1,
    });

    assert.deepEqual(storeSnapshot(harness).operations, before);
  });
});
