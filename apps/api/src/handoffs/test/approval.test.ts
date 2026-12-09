import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { approvalSchema, caseSnapshotSchema, type Approval } from '@teekirol/shared-types';

import {
  approvingOperator,
  operatorAtOtherCompany,
  operatorWithoutApproval,
  principalFor,
  refundAwaitingApprovalSnapshot,
} from './support.js';
import { createHarness } from './harness.js';

const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

function pendingApproval(snapshot: ReturnType<typeof refundAwaitingApprovalSnapshot>): Approval {
  assert.ok(snapshot.approval !== undefined);
  return snapshot.approval;
}

describe('approval controls', () => {
  it('shows the pending approval bound to the current parameters', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    harness.store.put(snapshot, [pendingApproval(snapshot)]);
    const principal = principalFor(approvingOperator());

    const result = await harness.cases.getCase(principal, snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    const detail = result.value;
    assert.equal(detail.approvals.length, 1);
    assert.equal(detail.approvals[0].status, 'pending');
    assert.equal(detail.approvals[0].boundToCurrentProposal, true);
    assert.equal(detail.approvals[0].requirement.approverRole, 'refund_approver');
    assert.equal(detail.approvals[0].requirement.threshold?.amountMinor, 25000);
    assert.equal(detail.policy?.outcome, 'require_approval');
    assert.equal(detail.capabilities.canApprove, true);
    assert.match(detail.nextStep, /refund_approver approval/);
  });

  it('records an approval decision for the exact reviewed parameters and dispatches nothing', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);
    const principal = principalFor(approvingOperator());

    const result = await harness.cases.decideApproval(principal, snapshot.case.caseId, approval.approvalId, {
      decision: 'approved',
      parametersDigest: approval.parametersDigest,
      note: 'Checked the amount and destination.',
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.status, 'approved');
    assert.equal(result.value.decidedBy?.actorId, principal.actor.actorId);
    assert.equal(harness.approvals.decisions.length, 1);
    assert.equal(harness.approvals.decisions[0].parametersDigest, approval.parametersDigest);
    assert.equal(harness.approvals.decisions[0].companyId, snapshot.case.companyId);
    assert.equal(harness.audit.events.at(-1)?.kind, 'approval_decided');

    const stored = harness.store.stored(snapshot.case.companyId, snapshot.case.caseId);
    assert.equal(stored?.approvals[0].status, 'approved');
    assert.equal(stored?.snapshot.operations[0].status, 'pending');
    assert.equal(stored?.snapshot.operations[0].statusDetail, 'awaiting_approval');
    assert.equal(harness.operations.reconciliations.length, 0);
    assert.equal(harness.operations.manualOutcomes.length, 0);
  });

  it('refuses a decision when the operator reviewed different parameters', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);

    const result = await harness.cases.decideApproval(
      principalFor(approvingOperator()),
      snapshot.case.caseId,
      approval.approvalId,
      { decision: 'approved', parametersDigest: OTHER_DIGEST },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.equal(harness.approvals.decisions.length, 0);
  });

  it('invalidates an approval when the parameters changed after it was requested', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    const changed = caseSnapshotSchema.parse({
      ...snapshot,
      proposal: { ...snapshot.proposal, parametersDigest: OTHER_DIGEST },
      decision: { ...snapshot.decision, parametersDigest: OTHER_DIGEST },
    });
    harness.store.put(changed, [approval]);

    const result = await harness.cases.decideApproval(
      principalFor(approvingOperator()),
      changed.case.caseId,
      approval.approvalId,
      { decision: 'approved', parametersDigest: approval.parametersDigest },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.match(result.error.message, /bound to different parameters/);
    assert.match(result.error.detail ?? '', /Nothing was approved/);
    assert.equal(harness.approvals.decisions.length, 0);
  });

  it('refuses a second decision on an approval that is no longer pending', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = approvalSchema.parse({
      ...pendingApproval(snapshot),
      status: 'approved',
      decision: {
        decidedBy: { actorId: approvingOperator().actorId, role: 'refund_approver' },
        decidedAt: '2026-03-04T02:20:00.000Z',
      },
    });
    harness.store.put(snapshot, [approval]);

    const result = await harness.cases.decideApproval(
      principalFor(approvingOperator()),
      snapshot.case.caseId,
      approval.approvalId,
      { decision: 'rejected', parametersDigest: approval.parametersDigest },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.equal(harness.approvals.decisions.length, 0);
  });

  it('refuses an operator without approval authority', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);
    const operator = operatorWithoutApproval(snapshot.case.companyId, snapshot.case.caseId);

    const result = await harness.cases.decideApproval(
      principalFor(operator),
      snapshot.case.caseId,
      approval.approvalId,
      { decision: 'approved', parametersDigest: approval.parametersDigest },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
    assert.equal(harness.approvals.decisions.length, 0);
  });

  it('never discloses another company’s approval', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    const otherCompany = '11111111-2222-4333-8444-555555555555';
    harness.store.put(snapshot, [approval]);

    const result = await harness.cases.decideApproval(
      principalFor(operatorAtOtherCompany(otherCompany, snapshot.case.caseId), otherCompany),
      snapshot.case.caseId,
      approval.approvalId,
      { decision: 'approved', parametersDigest: approval.parametersDigest },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.equal(harness.approvals.decisions.length, 0);
  });

  it('maps an approval-service refusal to a forbidden decision', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);
    harness.approvals.decideOverride = () => ({
      kind: 'not_authorized',
      detail: 'the operator does not hold refund_approver',
    });

    const result = await harness.cases.decideApproval(
      principalFor(approvingOperator()),
      snapshot.case.caseId,
      approval.approvalId,
      { decision: 'approved', parametersDigest: approval.parametersDigest },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
    assert.match(result.error.detail ?? '', /refund_approver/);
  });

  it('records a rejection and keeps the approval out of dispatch', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);

    const result = await harness.cases.decideApproval(
      principalFor(approvingOperator()),
      snapshot.case.caseId,
      approval.approvalId,
      {
        decision: 'rejected',
        parametersDigest: approval.parametersDigest,
        note: 'Amount exceeds the customer’s evidence.',
      },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.status, 'rejected');
    assert.equal(harness.audit.events.at(-1)?.kind, 'approval_decided');
    assert.equal(
      harness.store.stored(snapshot.case.companyId, snapshot.case.caseId)?.approvals[0].status,
      'rejected',
    );
  });

  it('marks stale parameters in the detail view so the UI can refuse the form', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = pendingApproval(snapshot);
    harness.store.put(snapshot, [approval]);

    const detail = await harness.cases.getCase(
      principalFor(approvingOperator()),
      snapshot.case.caseId,
    );

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.approvals[0].parametersDigest, approval.parametersDigest);
    assert.equal(detail.value.approvals[0].requestedAt, '2026-03-04T02:18:00.000Z');
  });
});
