import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { handoffSchema, type HandoffReason } from '@teekirol/shared-types';

import { queueWaitReason } from '../domain/queue.js';
import {
  actorOfKind,
  automationOwnedBookingCase,
  principalFor,
  refundAwaitingApprovalSnapshot,
  resolvedBookingCase,
  uncertainHandoffSnapshot,
} from './support.js';
import { createHarness } from './harness.js';

describe('customer-requested transfer', () => {
  it('records the request without pausing automation, claiming the case or writing to a backend', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = snapshot.approval;
    assert.ok(approval !== undefined);
    harness.store.put(snapshot, [approval]);
    const customer = snapshot.actors.find((actor) => actor.kind === 'customer');
    assert.ok(customer !== undefined);

    const result = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'customer', actorId: customer.actorId },
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    const handoff = result.value.handoff;
    assert.equal(result.value.reused, false);
    assert.equal(handoff.status, 'requested');
    assert.equal(handoff.reason, 'customer_request');
    assert.equal(handoff.automationPaused, false);
    assert.equal(handoff.requestedBy.kind, 'customer');
    assert.equal(handoff.summary.verificationStatus, 'verified');
    assert.deepEqual(handoff.summary.attemptedOperationIds, [snapshot.operations[0].operationId]);
    assert.match(handoff.summary.nextStep, /refund_approver approval/);

    assert.equal(harness.ownership.claims.length, 0);
    assert.equal(harness.ownership.releases.length, 0);
    const stored = harness.store.stored(snapshot.case.companyId, snapshot.case.caseId);
    assert.equal(stored?.snapshot.case.owner.kind, 'automation');
    assert.equal(stored?.snapshot.case.owner.automationPaused, false);
    assert.equal(stored?.snapshot.operations[0].status, 'pending');
    assert.equal(harness.audit.events.at(-1)?.kind, 'handoff_started');
    assert.equal(harness.audit.events.at(-1)?.details?.handoffRequestOnly, true);
  });

  it('queues the case as a customer-requested transfer until an operator takes it', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);

    const transfer = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'customer' },
    });
    assert.equal(transfer.ok, true);

    const stored = harness.store.stored(snapshot.case.companyId, snapshot.case.caseId);
    assert.ok(stored?.snapshot.handoff !== undefined);
    assert.equal(
      queueWaitReason({
        case: stored.snapshot.case,
        handoff: stored.snapshot.handoff,
        pendingOperationCount: 0,
        inFlightOperationCount: 0,
        uncertainOperationCount: 0,
        pendingApprovalCount: 0,
      }),
      'customer_requested_transfer',
    );

    const manifest = handoffSchema.safeParse(stored.snapshot.handoff);
    assert.equal(manifest.success, true);
  });

  it('returns the open handoff instead of creating a second queue item', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const input = {
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request' as HandoffReason,
      requestedBy: { kind: 'customer' as const },
    };

    const first = await harness.intake.requestHandoff(input);
    const second = await harness.intake.requestHandoff(input);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(first.value.reused, false);
    assert.equal(second.value.reused, true);
    assert.equal(first.value.handoff.handoffId, second.value.handoff.handoffId);
    assert.equal(harness.handoffRecords.created.length, 1);
  });

  it('never transfers another company’s case', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    const otherCompany = '11111111-2222-4333-8444-555555555555';
    harness.store.put({ ...snapshot, case: { ...snapshot.case, companyId: otherCompany } });

    const result = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'customer' },
    });

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.equal(harness.handoffRecords.created.length, 0);
  });

  it('refuses to transfer a resolved case', async () => {
    const harness = createHarness();
    const snapshot = resolvedBookingCase();
    harness.store.put(snapshot);

    const result = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'customer' },
    });

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.equal(harness.handoffRecords.created.length, 0);
  });

  it('rejects an unknown transfer reason', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);

    const result = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'because' as HandoffReason,
      requestedBy: { kind: 'customer' },
    });

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'invalid_request');
  });

  it('takes an operator-logged request with the operator as requester', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const principal = principalFor(actorOfKind(snapshot, 'operator'));

    const result = await harness.intake.requestHandoff({
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      reason: 'customer_request',
      requestedBy: { kind: 'operator', actorId: principal.actor.actorId },
      nextStep: 'Call the customer back on the number verified for this case.',
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.handoff.requestedBy.kind, 'operator');
    assert.equal(result.value.handoff.requestedBy.actorId, principal.actor.actorId);
    assert.equal(
      result.value.handoff.summary.nextStep,
      'Call the customer back on the number verified for this case.',
    );
  });
});
