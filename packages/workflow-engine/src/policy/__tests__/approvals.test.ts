import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  approvalAuthorizes,
  evaluateDispatchGuard,
  type AuthenticatedActor,
  type DispatchContext,
  type PolicyDecision,
} from '@teekirol/shared-types';

import {
  approvalDecidedAuditEvent,
  createApprovalRequest,
  decideApproval,
  evaluatePolicyDecision,
  policyEvaluatedAuditEvent,
  PolicyIntegrityError,
  validateApprovalForConsumption,
  ApprovalBindingError,
} from '../index.js';
import {
  APPROVER_ID,
  CASE_ID,
  COMPANY_ID,
  EVALUATED_AT,
  OTHER_COMPANY_ID,
  READ_ONLY_OPERATOR_ID,
  approverActor,
  customerActor,
  refundPolicyDocument,
  refundProposal,
} from './fixtures.js';

/**
 * Approval lifecycle: an above-threshold refund produces an approval request, an
 * unauthorised operator cannot approve it, and a change of amount or destination
 * invalidates the approval before any write is dispatched.
 */

const DECIDED_AT = '2026-03-04T02:20:00.000Z';

function refundDecision(proposal = refundProposal()): PolicyDecision {
  return evaluatePolicyDecision({
    proposal,
    documents: [refundPolicyDocument()],
    now: EVALUATED_AT,
  });
}

function serviceCase() {
  return { companyId: COMPANY_ID, caseId: CASE_ID };
}

function pendingApproval(proposal = refundProposal()) {
  const decision = refundDecision(proposal);
  const approval = createApprovalRequest({
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: EVALUATED_AT,
  });
  return { decision, proposal, approval };
}

function readSharedFixture(name: string): Record<string, never> {
  let directory = __dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(directory, 'shared-types', 'fixtures', 'v1', 'valid', name);
    if (existsSync(candidate)) return JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, never>;
    directory = dirname(directory);
  }
  throw new Error(`shared fixture ${name} was not found from ${__dirname}`);
}

test('an above-threshold refund produces a bounded approval request', () => {
  const { decision, approval } = pendingApproval();

  assert.equal(decision.outcome, 'require_approval');
  assert.equal(approval.status, 'pending');
  assert.equal(approval.companyId, COMPANY_ID);
  assert.equal(approval.caseId, CASE_ID);
  assert.equal(approval.decisionId, decision.decisionId);
  assert.equal(approval.parametersDigest, decision.parametersDigest);
  assert.deepEqual(approval.requirement, {
    approverRole: 'refund_approver',
    threshold: { amountMinor: 25000, currency: 'AUD' },
  });
  assert.equal(approval.authorization?.validUntil, '2026-03-04T03:18:00.000Z');
  assert.equal(approval.decision, undefined);
});

test('re-requesting the same approval returns the same id', () => {
  const first = pendingApproval();
  const second = pendingApproval();
  assert.equal(first.approval.approvalId, second.approval.approvalId);
});

test('an allowed proposal never gets an approval request', () => {
  const proposal = refundProposal({ amountMinor: 1500 });
  const decision = refundDecision(proposal);

  assert.equal(decision.outcome, 'allow');
  assert.throws(
    () => createApprovalRequest({ decision, proposal, serviceCase: serviceCase(), now: EVALUATED_AT }),
    (error: unknown) => error instanceof ApprovalBindingError,
  );
});

test('an authorised operator approves the exact parameters', () => {
  const { decision, proposal, approval } = pendingApproval();
  const result = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    note: 'Customer eligible; refund matches the original payment.',
    now: DECIDED_AT,
  });

  assert.equal(result.kind, 'approved');
  assert.equal(result.approval.status, 'approved');
  assert.deepEqual(result.approval.decision?.decidedBy, { actorId: APPROVER_ID, role: 'refund_approver' });
  assert.equal(result.approval.decision?.decidedAt, DECIDED_AT);
  assert.equal(result.approval.decision?.note, 'Customer eligible; refund matches the original payment.');
  assert.equal(result.approval.authorization?.validUntil, approval.authorization?.validUntil);

  // The shared contract helper agrees, and so does the consumption check.
  assert.equal(approvalAuthorizes(result.approval, proposal), true);
  assert.deepEqual(
    validateApprovalForConsumption({
      approval: result.approval,
      decision,
      proposal,
      serviceCase: serviceCase(),
      now: '2026-03-04T02:25:00.000Z',
    }),
    { ok: true },
  );
});

test('a customer cannot approve a refund', () => {
  const { decision, proposal, approval } = pendingApproval();
  const result = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: customerActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.deepEqual(
    result.refusals.map((refusal) => refusal.code),
    ['operator_not_an_operator', 'operator_not_authenticated', 'operator_permission_missing'],
  );
  assert.equal(result.approval.status, 'pending');
  assert.equal(approvalAuthorizes(result.approval, proposal), false);

  const consumption = validateApprovalForConsumption({
    approval: result.approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: '2026-03-04T02:25:00.000Z',
  });
  assert.equal(consumption.ok, false);
});

test('an operator without approval authority is refused and nothing is recorded', () => {
  const { decision, proposal, approval } = pendingApproval();
  const readOnly: AuthenticatedActor = approverActor({
    actorId: READ_ONLY_OPERATOR_ID,
    authorities: [{ resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write'] }],
  });

  const result = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: readOnly,
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.deepEqual(result.refusals.map((refusal) => refusal.code), ['operator_permission_missing']);
  assert.equal(result.approval.status, 'pending');
  assert.equal(result.approval.decision, undefined);

  // The refused attempt is still auditable.
  const event = approvalDecidedAuditEvent({
    approval: result.approval,
    occurredAt: DECIDED_AT,
    actorId: READ_ONLY_OPERATOR_ID,
    refusalCodes: result.refusals.map((refusal) => refusal.code),
  });
  assert.equal(event.kind, 'approval_decided');
  assert.equal(event.details?.refused, true);
  assert.deepEqual(event.details?.refusalCodes, ['operator_permission_missing']);
});

test('the wrong role, a low-assurance operator and another company are all refused', () => {
  const { decision, proposal, approval } = pendingApproval();

  const wrongRole = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'support_agent',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(wrongRole.kind, 'refused');

  const contactEvidence = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor({ identityAssurance: 'contact_evidence' }),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(contactEvidence.kind, 'refused');
  if (contactEvidence.kind === 'refused') {
    assert.deepEqual(
      contactEvidence.refusals.map((refusal) => refusal.code),
      ['operator_not_authenticated'],
    );
  }

  const otherCompany = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor({
      companyId: OTHER_COMPANY_ID,
      authorities: [{ resourceType: 'company', resourceId: OTHER_COMPANY_ID, permissions: ['read', 'write', 'approve'] }],
    }),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(otherCompany.kind, 'refused');
  if (otherCompany.kind === 'refused') {
    assert.deepEqual(otherCompany.refusals.map((refusal) => refusal.code), ['company_mismatch']);
  }
});

test('the operator who requested an approval cannot also approve it', () => {
  const { decision, proposal } = pendingApproval();
  const approval = createApprovalRequest({
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: EVALUATED_AT,
    requestedBy: { kind: 'operator', actorId: APPROVER_ID },
  });

  const result = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.deepEqual(result.refusals.map((refusal) => refusal.code), ['requester_cannot_approve']);
});

test('a rejection records why and never authorises a write', () => {
  const { decision, proposal, approval } = pendingApproval();

  const missingNote = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'reject',
    now: DECIDED_AT,
  });
  assert.equal(missingNote.kind, 'refused');

  const rejected = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'reject',
    note: 'Payment was already refunded on 2 March.',
    now: DECIDED_AT,
  });

  assert.equal(rejected.kind, 'rejected');
  assert.equal(rejected.approval.status, 'rejected');
  assert.equal(rejected.approval.decision?.note, 'Payment was already refunded on 2 March.');
  assert.equal(approvalAuthorizes(rejected.approval, proposal), false);

  const consumption = validateApprovalForConsumption({
    approval: rejected.approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: '2026-03-04T02:25:00.000Z',
  });
  assert.equal(consumption.ok, false);
  if (!consumption.ok) {
    assert.deepEqual(consumption.refusals.map((refusal) => refusal.code), ['approval_not_approved']);
  }
});

test('a changed refund amount invalidates the approval', () => {
  const { decision, proposal, approval } = pendingApproval();
  const approved = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(approved.kind, 'approved');

  const raised = refundProposal({ amountMinor: 96000 });
  assert.notEqual(raised.parametersDigest, proposal.parametersDigest);

  const consumption = validateApprovalForConsumption({
    approval: approved.approval,
    decision,
    proposal: raised,
    serviceCase: serviceCase(),
    now: '2026-03-04T02:25:00.000Z',
  });
  assert.equal(consumption.ok, false);
  if (!consumption.ok) {
    assert.ok(consumption.refusals.some((refusal) => refusal.code === 'parameter_digest_mismatch'));
  }
  assert.equal(approvalAuthorizes(approved.approval, raised), false);

  // Re-deciding against the changed parameters is refused too.
  const reDecision = decideApproval({
    approval: approved.approval,
    decision,
    proposal: raised,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(reDecision.kind, 'refused');
});

test('a changed refund destination invalidates the approval', () => {
  const { decision, proposal, approval } = pendingApproval();
  const approved = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(approved.kind, 'approved');

  const otherCard = refundProposal({ maskedInstrument: 'visa-9999' });
  const consumption = validateApprovalForConsumption({
    approval: approved.approval,
    decision,
    proposal: otherCard,
    serviceCase: serviceCase(),
    now: '2026-03-04T02:25:00.000Z',
  });

  assert.equal(consumption.ok, false);
  if (!consumption.ok) {
    assert.ok(consumption.refusals.some((refusal) => refusal.code === 'parameter_digest_mismatch'));
  }
  assert.equal(approvalAuthorizes(approved.approval, otherCard), false);
});

test('an approval for a different policy decision is refused', () => {
  const { proposal, approval } = pendingApproval();
  const otherProposal = refundProposal({ proposalId: 'cccccccc-0000-4000-8000-000000000099' });
  const otherDecision = refundDecision(otherProposal);

  const consumption = validateApprovalForConsumption({
    approval,
    decision: otherDecision,
    proposal,
    serviceCase: serviceCase(),
    now: '2026-03-04T02:25:00.000Z',
  });
  assert.equal(consumption.ok, false);
  if (!consumption.ok) {
    assert.ok(consumption.refusals.some((refusal) => refusal.code === 'decision_binding_mismatch'));
  }

  const decisionResult = decideApproval({
    approval,
    decision: otherDecision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(decisionResult.kind, 'refused');
});

test('an approval past its validity window expires and cannot be consumed', () => {
  const { decision, proposal, approval } = pendingApproval();
  const late = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: '2026-03-04T04:30:00.000Z',
  });

  assert.equal(late.kind, 'expired');
  assert.equal(late.approval.status, 'expired');
  assert.equal(late.approval.decision, undefined);

  const consumption = validateApprovalForConsumption({
    approval: late.approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: '2026-03-04T04:30:00.000Z',
  });
  assert.equal(consumption.ok, false);
});

test('an approved approval stops authorising once its window has passed', () => {
  const { decision, proposal, approval } = pendingApproval();
  const approved = decideApproval({
    approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(approved.kind, 'approved');

  const consumption = validateApprovalForConsumption({
    approval: approved.approval,
    decision,
    proposal,
    serviceCase: serviceCase(),
    now: '2026-03-04T06:00:00.000Z',
  });
  assert.equal(consumption.ok, false);
  if (!consumption.ok) {
    assert.deepEqual(consumption.refusals.map((refusal) => refusal.code), ['approval_expired']);
  }
});

test('a proposal whose parameters were changed after the decision is refused', () => {
  const { decision, proposal, approval } = pendingApproval();
  const tampered = { ...proposal, parameters: { ...proposal.parameters, amountMinor: 96000 } };

  const result = decideApproval({
    approval,
    decision,
    proposal: tampered,
    serviceCase: serviceCase(),
    operator: approverActor(),
    operatorRole: 'refund_approver',
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(result.kind, 'refused');
  if (result.kind !== 'refused') return;
  assert.ok(result.refusals.some((refusal) => refusal.code === 'proposal_digest_mismatch'));
  assert.equal(result.approval.status, 'pending');
});

test('policy evaluation is audit-recorded with the version and reason', () => {
  const decision = refundDecision();
  const event = policyEvaluatedAuditEvent(decision, { approvalId: 'eeeeeeee-0000-4000-8000-000000000001' });

  assert.equal(event.kind, 'policy_evaluated');
  assert.equal(event.companyId, COMPANY_ID);
  assert.equal(event.caseId, CASE_ID);
  assert.equal(event.details?.policyVersion, '5.0.1');
  assert.equal(event.details?.reasonCode, 'approval_required');
  assert.equal(event.details?.approvalRequired, true);
  assert.equal(event.details?.approverRole, 'refund_approver');
  assert.equal(event.details?.approvalId, 'eeeeeeee-0000-4000-8000-000000000001');
});

test('the shared dispatch guard blocks the write until the threshold approval exists', () => {
  // A's fixture: a confirmed AUD 480.00 refund with a pending approval request.
  const snapshot = readSharedFixture('case-snapshot.refund-awaiting-approval.json') as unknown as {
    actors: AuthenticatedActor[];
    case: DispatchContext['serviceCase'];
    verification: DispatchContext['verification'];
    proposal: NonNullable<DispatchContext['proposal']>;
    decision: PolicyDecision;
    approval: NonNullable<DispatchContext['approval']>;
    operations: DispatchContext['operation'][];
  };
  const now = '2026-03-04T02:20:00.000Z';

  const baseContext: DispatchContext = {
    actor: snapshot.actors[0],
    serviceCase: snapshot.case,
    verification: snapshot.verification,
    proposal: snapshot.proposal,
    operation: snapshot.operations[0],
    decision: snapshot.decision,
    approval: snapshot.approval,
    handoff: null,
    now,
  };

  assert.deepEqual(evaluateDispatchGuard(baseContext), {
    kind: 'blocked',
    reason: 'awaiting_approval',
    // The merged shared guard (contract commit 5dd2a0e) says the approval is pending
    // rather than approved; the refusal is the same and no write is released.
    detail: 'the approval is pending, not an approval of these parameters',
  });

  const approved = decideApproval({
    approval: snapshot.approval,
    decision: snapshot.decision,
    proposal: snapshot.proposal,
    serviceCase: { companyId: snapshot.case.companyId, caseId: snapshot.case.caseId },
    operator: snapshot.actors[1],
    operatorRole: 'refund_approver',
    outcome: 'approve',
    note: 'Eligible refund, matches the original payment.',
    now,
  });
  assert.equal(approved.kind, 'approved');

  assert.deepEqual(evaluateDispatchGuard({ ...baseContext, approval: approved.approval }), { kind: 'allowed' });

  // The same approval cannot authorise a changed amount.
  const changedProposal = refundProposal({ amountMinor: 96000 });
  const changedDecision = evaluatePolicyDecision({
    proposal: changedProposal,
    documents: [refundPolicyDocument()],
    now,
  });
  const changedContext: DispatchContext = {
    ...baseContext,
    proposal: { ...changedProposal, confirmation: undefined },
    decision: changedDecision,
  };
  const blocked = evaluateDispatchGuard(changedContext);
  assert.equal(blocked.kind, 'blocked');
});

test('a proposal with a mismatched digest is rejected before an approval can exist', () => {
  const proposal = refundProposal();
  const tampered = { ...proposal, parameters: { ...proposal.parameters, amountMinor: 96000 } };

  assert.throws(
    () =>
      evaluatePolicyDecision({
        proposal: tampered,
        documents: [refundPolicyDocument()],
        now: EVALUATED_AT,
      }),
    (error: unknown) => error instanceof PolicyIntegrityError,
  );
});
