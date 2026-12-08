import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createActionProposal,
  type ActionProposal,
  type AuthenticatedActor,
  type PolicyDecision,
} from '@teekirol/shared-types';
import {
  CompanyPolicyConfigurator,
  InMemoryPolicyRepository,
} from '@teekirol/workflow-engine/dist/policy/index.js';

import { ApprovalService } from '../approval.service.js';
import { mapConsumptionOutcome, mapDecisionOutcome, mapRequestOutcome } from '../http-mapping.js';
import { InMemoryApprovalAudit, InMemoryApprovalCaseStore, InMemoryApprovalStore } from '../in-memory.js';
import type { OperatorSession } from '../ports.js';

/**
 * Approval use cases against in-memory adapters.
 *
 * These tests cover the acceptance behaviour for policy and approvals: an
 * above-threshold refund produces an approval request and no dispatch, an unauthorised
 * operator cannot approve it, and a changed amount or destination stops the approval
 * from authorising the write.
 */

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const PAYMENT_ID = '99999999-0000-4000-8000-000000000001';
const CUSTOMER_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const APPROVER_ID = 'aaaaaaaa-0000-4000-8000-000000000003';
const READ_ONLY_OPERATOR_ID = 'aaaaaaaa-0000-4000-8000-000000000009';
const PROPOSAL_ID = 'cccccccc-0000-4000-8000-000000000011';

const REQUESTED_AT = '2026-03-04T02:18:00.000Z';
const DECIDED_AT = '2026-03-04T02:20:00.000Z';
const DISPATCH_AT = '2026-03-04T02:25:00.000Z';

function refundProposal(overrides: { amountMinor?: number; maskedInstrument?: string } = {}): ActionProposal {
  return createActionProposal({
    proposalId: PROPOSAL_ID,
    caseId: CASE_ID,
    companyId: COMPANY_ID,
    workflow: 'issue_refund',
    action: 'refund.issue',
    proposedBy: { kind: 'ai' },
    proposedAt: '2026-03-04T02:16:00.000Z',
    parameters: {
      paymentId: PAYMENT_ID,
      amountMinor: overrides.amountMinor ?? 48000,
      currency: 'AUD',
      destination: {
        kind: 'original_payment_method',
        maskedInstrument: overrides.maskedInstrument ?? 'visa-4242',
      },
      reason: 'service_not_delivered',
    },
    status: 'confirmed',
  });
}

function operatorSession(
  overrides: { readonly role?: string; readonly actor?: Partial<AuthenticatedActor> } = {},
): OperatorSession {
  return {
    role: overrides.role ?? 'refund_approver',
    actor: {
      contractVersion: '1.0',
      actorId: APPROVER_ID,
      companyId: COMPANY_ID,
      kind: 'operator',
      displayName: 'Daniel Okafor',
      authenticatedAt: '2026-03-04T02:15:00.000Z',
      identityAssurance: 'operator_sso',
      authorities: [{ resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write', 'approve'] }],
      ...overrides.actor,
    },
  };
}

interface Harness {
  readonly service: ApprovalService;
  readonly policies: InMemoryPolicyRepository;
  readonly approvals: InMemoryApprovalStore;
  readonly cases: InMemoryApprovalCaseStore;
  readonly audit: InMemoryApprovalAudit;
}

async function harness(
  options: { readonly proposal?: ActionProposal; readonly recordedDecision?: PolicyDecision; readonly publishPolicy?: boolean } = {},
): Promise<Harness> {
  const policies = new InMemoryPolicyRepository();
  const approvals = new InMemoryApprovalStore();
  const cases = new InMemoryApprovalCaseStore();
  const audit = new InMemoryApprovalAudit();

  if (options.publishPolicy !== false) {
    const configurator = new CompanyPolicyConfigurator(policies);
    await configurator.definePolicy({ companyId: COMPANY_ID, policyId: 'refunds', actions: ['refund.issue'] });
    await configurator.publishVersion({
      companyId: COMPANY_ID,
      policyId: 'refunds',
      version: '5.0.1',
      effectiveFrom: '2026-02-01T00:00:00.000Z',
      rules: [
        {
          kind: 'action_enablement',
          ruleId: 'enable-refund',
          action: 'refund.issue',
          description: 'The company allows refunds through the concierge.',
          enabled: true,
        },
        {
          kind: 'threshold',
          ruleId: 'refund-threshold',
          action: 'refund.issue',
          description: 'Refunds above AUD 250.00 need a refund approver.',
          field: 'amountMinor',
          threshold: { amountMinor: 25000, currency: 'AUD' },
          approverRole: 'refund_approver',
        },
      ],
      escalations: [
        {
          destinationId: 'refund-approvals',
          kind: 'approval_queue',
          queueId: 'refund-approvals',
          approverRole: 'refund_approver',
          handoffReason: 'approval_required',
          appliesTo: { actions: ['refund.issue'], reasonCodes: ['approval_required'] },
        },
      ],
    });
  }

  cases.seed({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    proposal: options.proposal ?? refundProposal(),
    requestSummary: 'Customer asked for a refund of AUD 480.00 on payment 99999999.',
    ...(options.recordedDecision === undefined ? {} : { recordedDecision: options.recordedDecision }),
  });

  return {
    service: new ApprovalService({ policies, approvals, cases, audit }),
    policies,
    approvals,
    cases,
    audit,
  };
}

test('an above-threshold refund raises an approval request and never dispatches', async () => {
  const { service, approvals, cases, audit } = await harness();

  const outcome = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });

  assert.equal(outcome.kind, 'approval_required');
  if (outcome.kind !== 'approval_required') return;
  assert.equal(outcome.approval.status, 'pending');
  assert.equal(outcome.decision.outcome, 'require_approval');
  assert.equal(outcome.escalation.kind, 'routed');
  if (outcome.escalation.kind === 'routed') {
    assert.equal(outcome.escalation.destination.queueId, 'refund-approvals');
  }

  const stored = await approvals.findById(COMPANY_ID, outcome.approval.approvalId);
  assert.equal(stored?.status, 'pending');
  assert.equal(cases.statusOf(COMPANY_ID, CASE_ID), 'awaiting_approval');

  const events = audit.forCase(CASE_ID);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'policy_evaluated');
  assert.equal(events[0].details?.approvalId, outcome.approval.approvalId);
});

test('requesting the same approval twice keeps one pending approval', async () => {
  const { service, approvals } = await harness();

  const first = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  const second = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });

  assert.equal(first.kind, 'approval_required');
  assert.equal(second.kind, 'approval_required');
  if (first.kind !== 'approval_required' || second.kind !== 'approval_required') return;
  assert.equal(first.approval.approvalId, second.approval.approvalId);

  const pending = await approvals.listPending(COMPANY_ID);
  assert.equal(pending.length, 1);
});

test('an authorised operator approves, and only then is the write authorised', async () => {
  const { service, approvals, audit } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const before = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
  });
  assert.equal(before.kind, 'blocked');

  const decided = await service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession(),
    outcome: 'approve',
    note: 'Eligible refund; matches the original payment.',
    now: DECIDED_AT,
  });
  assert.equal(decided.kind, 'approved');

  const stored = await approvals.findById(COMPANY_ID, requested.approval.approvalId);
  assert.equal(stored?.status, 'approved');

  const after = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
  });
  assert.equal(after.kind, 'authorised');

  const events = audit.forCase(CASE_ID);
  assert.deepEqual(
    events.map((event) => event.kind),
    ['policy_evaluated', 'approval_decided'],
  );
  assert.equal(events[1].details?.status, 'approved');
  assert.equal(events[1].actorId, APPROVER_ID);
});

test('an operator without approval authority is refused and the approval stays pending', async () => {
  const { service, approvals, audit } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const decided = await service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession({
      actor: {
        actorId: READ_ONLY_OPERATOR_ID,
        authorities: [{ resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write'] }],
      },
    }),
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(decided.kind, 'refused');
  if (decided.kind !== 'refused') return;
  assert.deepEqual(decided.refusals.map((refusal) => refusal.code), ['operator_permission_missing']);

  const stored = await approvals.findById(COMPANY_ID, requested.approval.approvalId);
  assert.equal(stored?.status, 'pending');
  assert.equal(stored?.decision, undefined);

  const consumption = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
  });
  assert.equal(consumption.kind, 'blocked');

  const events = audit.forCase(CASE_ID);
  assert.equal(events.at(-1)?.kind, 'approval_decided');
  assert.deepEqual(events.at(-1)?.details?.refusalCodes, ['operator_permission_missing']);

  const mapped = mapDecisionOutcome(decided);
  assert.equal(mapped.status, 403);
  assert.deepEqual(mapped.body.refusalCodes, ['operator_permission_missing']);
});

test('a changed refund amount or destination stops the approved write', async () => {
  const { service } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const approved = await service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession(),
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(approved.kind, 'approved');

  const raised = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
    proposal: refundProposal({ amountMinor: 96000 }),
  });
  assert.equal(raised.kind, 'blocked');
  if (raised.kind === 'blocked') {
    assert.ok(raised.refusals.some((refusal) => refusal.code === 'parameter_digest_mismatch'));
  }

  const otherCard = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
    proposal: refundProposal({ maskedInstrument: 'visa-9999' }),
  });
  assert.equal(otherCard.kind, 'blocked');

  // The unchanged parameters still pass.
  const unchanged = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
  });
  assert.equal(unchanged.kind, 'authorised');

  const mapped = mapConsumptionOutcome(raised);
  assert.equal(mapped.status, 409);
  assert.equal(mapped.body.authorised, false);
});

test('a rejection is recorded with its reason and does not authorise a write', async () => {
  const { service, approvals, cases } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const rejected = await service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession(),
    outcome: 'reject',
    note: 'Payment was already refunded on 2 March.',
    now: DECIDED_AT,
  });
  assert.equal(rejected.kind, 'rejected');

  const stored = await approvals.findById(COMPANY_ID, requested.approval.approvalId);
  assert.equal(stored?.status, 'rejected');
  assert.equal(stored?.decision?.note, 'Payment was already refunded on 2 March.');
  assert.equal(cases.statusOf(COMPANY_ID, CASE_ID), 'awaiting_operator');

  const consumption = await service.checkConsumption({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    now: DISPATCH_AT,
  });
  assert.equal(consumption.kind, 'blocked');
});

test('a below-threshold refund needs no approval request', async () => {
  const { service, approvals } = await harness({ proposal: refundProposal({ amountMinor: 1500 }) });

  const outcome = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(outcome.kind, 'no_approval_needed');
  assert.equal((await approvals.listPending(COMPANY_ID)).length, 0);

  const mapped = mapRequestOutcome(outcome);
  assert.equal(mapped.status, 200);
  assert.equal(mapped.body.status, 'no_approval_needed');
});

test('a proposal with no applicable rule goes to review, not to an approval', async () => {
  const { service } = await harness({ publishPolicy: false });

  const outcome = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.reason, 'policy_review');
  assert.match(outcome.detail, /cannot be decided automatically/);

  const mapped = mapRequestOutcome(outcome);
  assert.equal(mapped.status, 409);
  assert.equal(mapped.body.reason, 'policy_review');
});

test('a decision recorded before the policy changed cannot be approved', async () => {
  const base = await harness();
  const requested = await base.service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  // The case store now reports an older decision for the same proposal.
  base.cases.seed({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    proposal: refundProposal(),
    recordedDecision: {
      ...requested.decision,
      decisionId: 'dddddddd-0000-4000-8000-000000000999',
      policy: { policyId: 'refunds', version: '4.0.0' },
    },
  });

  const outcome = await base.service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.reason, 'stale_decision');

  const decided = await base.service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession(),
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(decided.kind, 'refused');
});

test('company scoping hides another company’s case and approval', async () => {
  const { service } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const foreignRequest = await service.requestApproval({
    companyId: OTHER_COMPANY_ID,
    caseId: CASE_ID,
    now: REQUESTED_AT,
  });
  assert.equal(foreignRequest.kind, 'blocked');
  if (foreignRequest.kind === 'blocked') assert.equal(foreignRequest.reason, 'case_not_found');

  const foreignDecision = await service.decide({
    companyId: OTHER_COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: operatorSession({ actor: { companyId: OTHER_COMPANY_ID } }),
    outcome: 'approve',
    now: DECIDED_AT,
  });
  assert.equal(foreignDecision.kind, 'not_found');
  assert.equal(mapDecisionOutcome(foreignDecision).status, 404);
});

test('the pending queue carries the expiry, role and escalation', async () => {
  const { service } = await harness();
  await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });

  const pending = await service.listPending(COMPANY_ID, REQUESTED_AT);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].approverRole, 'refund_approver');
  assert.equal(pending[0].thresholdMinor, 25000);
  assert.equal(pending[0].expiresAt, '2026-03-04T03:18:00.000Z');
  assert.equal(pending[0].action, 'refund.issue');
  assert.equal(pending[0].policyVersion, '5.0.1');
  assert.equal(pending[0].escalation?.kind, 'routed');
  assert.match(pending[0].requestSummary ?? '', /refund of AUD 480\.00/);
});

test('an operator session is required to approve', async () => {
  const { service } = await harness();
  const requested = await service.requestApproval({ companyId: COMPANY_ID, caseId: CASE_ID, now: REQUESTED_AT });
  assert.equal(requested.kind, 'approval_required');
  if (requested.kind !== 'approval_required') return;

  const customer = await service.decide({
    companyId: COMPANY_ID,
    approvalId: requested.approval.approvalId,
    session: {
      role: 'refund_approver',
      actor: {
        contractVersion: '1.0',
        actorId: CUSTOMER_ID,
        companyId: COMPANY_ID,
        kind: 'customer',
        authenticatedAt: '2026-03-04T02:15:00.000Z',
        identityAssurance: 'challenge_verified',
        authorities: [{ resourceType: 'payment', resourceId: PAYMENT_ID, permissions: ['read', 'write'] }],
      },
    },
    outcome: 'approve',
    now: DECIDED_AT,
  });

  assert.equal(customer.kind, 'refused');
  assert.equal(mapDecisionOutcome(customer).status, 403);
});
