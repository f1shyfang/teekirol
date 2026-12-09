import assert from 'node:assert/strict';
import test from 'node:test';

import {
  approvalSchema,
  caseSnapshotSchema,
  evaluateDispatchGuard,
  handoffSchema,
  parametersDigest,
  verificationAuthorizes,
} from '../src/index.js';
import type { ActionProposal, CaseSnapshot, DispatchBlockReason, DispatchContext, Verification } from '../src/index.js';
import { loadFixture } from './support/fixtures.js';

/**
 * The dispatch guard is the last check before a write leaves the system, so each rule
 * gets a case where the context is complete except for the one fact under test: a
 * record from another company or case, a verification that is not this actor's, an
 * approval that is not this decision's, and a proposal that claims a resource the
 * verification does not cover.
 */

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`the fixture is missing its ${label}`);
  return value;
}

const OTHER_COMPANY = '00000000-0000-4000-8000-0000000000ff';
const OTHER_CASE = '00000000-0000-4000-8000-0000000000fe';
const OTHER_PROPOSAL = '00000000-0000-4000-8000-0000000000fd';
const OTHER_ACTOR = '00000000-0000-4000-8000-0000000000fc';
const OTHER_DECISION = '00000000-0000-4000-8000-0000000000fb';
const OTHER_RESOURCE = '00000000-0000-4000-8000-0000000000fa';
const AT = '2026-03-04T02:20:00.000Z';

const booking: CaseSnapshot = caseSnapshotSchema.parse(loadFixture('valid/case-snapshot.booking-confirmed.json'));
const customer = required(booking.actors.find((actor) => actor.kind === 'customer'), 'customer actor');
const verification = required(booking.verification, 'scoped verification');
const proposal = required(booking.proposal, 'action proposal');
const decision = required(booking.decision, 'policy decision');
const confirmedOperation = required(booking.operations[0], 'operation');

/** The operation as it stands immediately before dispatch: never attempted. */
const pendingOperation = {
  ...confirmedOperation,
  status: 'pending' as const,
  statusDetail: 'awaiting_dispatch' as const,
  attempts: [],
  externalReference: undefined,
  lastReconciledAt: undefined,
};

function context(overrides: Partial<DispatchContext> = {}): DispatchContext {
  return {
    actor: customer,
    serviceCase: booking.case,
    verification,
    proposal,
    operation: pendingOperation,
    decision,
    approval: null,
    handoff: null,
    now: AT,
    ...overrides,
  };
}

function reasonOf(overrides: Partial<DispatchContext> = {}): DispatchBlockReason | 'allowed' {
  const result = evaluateDispatchGuard(context(overrides));
  return result.kind === 'blocked' ? result.reason : 'allowed';
}

/** The proposal and its digest bindings recomputed for a changed parameter set. */
function reparameterised(parameters: Record<string, unknown>): { proposal: ActionProposal; digest: string } {
  const digest = parametersDigest(parameters);
  const confirmation = required(proposal.confirmation, 'confirmation');
  return {
    digest,
    proposal: {
      ...proposal,
      parameters,
      parametersDigest: digest,
      confirmation: { ...confirmation, parametersDigest: digest },
    },
  };
}

const refund: CaseSnapshot = caseSnapshotSchema.parse(loadFixture('valid/case-snapshot.refund-awaiting-approval.json'));
const refundCustomer = required(refund.actors.find((actor) => actor.kind === 'customer'), 'refund customer');
const refundVerification = required(refund.verification, 'refund verification');
const refundProposal = required(refund.proposal, 'refund proposal');
const refundDecision = required(refund.decision, 'refund decision');
const refundOperation = required(refund.operations[0], 'refund operation');
const approvedRefund = approvalSchema.parse(loadFixture('valid/approval.approved-refund.json'));
const pendingApproval = approvalSchema.parse(loadFixture('valid/approval.pending-refund.json'));
const acceptedHandoff = handoffSchema.parse(loadFixture('valid/handoff.operator-accepted.json'));

function refundContext(overrides: Partial<DispatchContext> = {}): DispatchContext {
  return {
    actor: refundCustomer,
    serviceCase: refund.case,
    verification: refundVerification,
    proposal: refundProposal,
    operation: refundOperation,
    decision: refundDecision,
    approval: approvedRefund,
    handoff: null,
    now: AT,
    ...overrides,
  };
}

function refundReason(overrides: Partial<DispatchContext> = {}): DispatchBlockReason | 'allowed' {
  const result = evaluateDispatchGuard(refundContext(overrides));
  return result.kind === 'blocked' ? result.reason : 'allowed';
}

test('a complete booking change is still allowed', () => {
  assert.deepEqual(evaluateDispatchGuard(context()), { kind: 'allowed' });
});

test('a fully approved refund is allowed once the approval exists', () => {
  assert.deepEqual(evaluateDispatchGuard(refundContext()), { kind: 'allowed' });
});

// -- one company, one case ------------------------------------------------------------

test('records from another company never pass the guard', () => {
  assert.equal(reasonOf({ actor: { ...customer, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(reasonOf({ proposal: { ...proposal, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(reasonOf({ verification: { ...verification, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(reasonOf({ decision: { ...decision, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(reasonOf({ handoff: { ...acceptedHandoff, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(reasonOf({ operation: { ...pendingOperation, companyId: OTHER_COMPANY } }), 'company_mismatch');
  assert.equal(refundReason({ approval: { ...approvedRefund, companyId: OTHER_COMPANY } }), 'company_mismatch');
});

test('records from another case or proposal never pass the guard', () => {
  assert.equal(reasonOf({ proposal: { ...proposal, caseId: OTHER_CASE } }), 'company_mismatch');
  assert.equal(reasonOf({ operation: { ...pendingOperation, caseId: OTHER_CASE } }), 'company_mismatch');
  assert.equal(reasonOf({ operation: { ...pendingOperation, proposalId: OTHER_PROPOSAL } }), 'company_mismatch');
  assert.equal(reasonOf({ decision: { ...decision, caseId: OTHER_CASE } }), 'company_mismatch');
  assert.equal(reasonOf({ decision: { ...decision, proposalId: OTHER_PROPOSAL } }), 'company_mismatch');
  assert.equal(reasonOf({ handoff: { ...acceptedHandoff, caseId: OTHER_CASE } }), 'company_mismatch');
  assert.equal(refundReason({ approval: { ...approvedRefund, caseId: OTHER_CASE } }), 'company_mismatch');
  assert.equal(refundReason({ approval: { ...approvedRefund, proposalId: OTHER_PROPOSAL } }), 'company_mismatch');
});

// -- the verification must belong to this case, workflow and actor ---------------------

test('a verification the case does not point at blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, verificationId: OTHER_RESOURCE } }), 'verification_expired');
});

test('a verification bound to another case blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, caseId: OTHER_CASE } }), 'verification_expired');
});

test('a verification with no case binding blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, caseId: undefined } }), 'verification_expired');
  assert.equal(reasonOf({ verification: null }), 'verification_expired');
});

test('a verification issued for another workflow blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, workflow: 'issue_refund' } }), 'authority_missing');
});

test('a verification performed for another subject blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, subjectActorId: OTHER_ACTOR } }), 'authority_missing');
});

test('a proposal whose action belongs to another workflow blocks the write', () => {
  assert.equal(reasonOf({ proposal: { ...proposal, action: 'refund.issue' } }), 'authority_missing');
});

test('a verification scoped to another kind of resource blocks the write', () => {
  const paymentScoped: Verification = {
    ...verification,
    scope: { ...verification.scope, resourceType: 'payment' },
  };
  assert.equal(reasonOf({ verification: paymentScoped }), 'authority_missing');
});

// -- failed, contact-only, premature and exactly expired verifications ----------------

test('a failed or abandoned verification blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, status: 'failed' } }), 'verification_expired');
  assert.equal(reasonOf({ verification: { ...verification, status: 'abandoned' } }), 'verification_expired');
  assert.equal(reasonOf({ verification: { ...verification, status: 'locked' } }), 'verification_expired');
});

test('a contact-evidence verification blocks the write', () => {
  assert.equal(reasonOf({ verification: { ...verification, level: 'contact_evidence' } }), 'verification_expired');
});

test('a verification used before it completed blocks the write', () => {
  // `completedAt` is 02:15:40 in the fixture; a write at 02:15:20 is premature.
  assert.equal(reasonOf({ now: '2026-03-04T02:15:20.000Z' }), 'verification_expired');
  assert.equal(verificationAuthorizes(verification, '2026-03-04T02:15:20.000Z', 'booking.update'), false);
  assert.equal(reasonOf({ verification: { ...verification, completedAt: undefined } }), 'verification_expired');
});

test('a verification is expired at exactly its expiry instant', () => {
  assert.equal(reasonOf({ now: verification.expiresAt }), 'verification_expired');
  assert.equal(verificationAuthorizes(verification, verification.expiresAt, 'booking.update'), false);
  assert.equal(verificationAuthorizes(verification, '2026-03-04T03:14:59.999Z', 'booking.update'), true);
});

test('a dispatch time or expiry that is not a timestamp blocks the write', () => {
  assert.equal(reasonOf({ now: 'soon' }), 'verification_expired');
  assert.equal(reasonOf({ verification: { ...verification, expiresAt: 'soon' } }), 'verification_expired');
});

// -- the confirmation must be this actor's --------------------------------------------

test('a confirmation given by another actor blocks the write', () => {
  const confirmation = {
    ...required(proposal.confirmation, 'confirmation'),
    confirmedBy: { actorId: OTHER_ACTOR, kind: 'customer' as const },
  };
  assert.equal(reasonOf({ proposal: { ...proposal, confirmation } }), 'authority_missing');
});

test('a confirmation of a kind the actor does not have blocks the write', () => {
  const confirmation = {
    ...required(proposal.confirmation, 'confirmation'),
    confirmedBy: { actorId: customer.actorId, kind: 'operator' as const },
  };
  assert.equal(reasonOf({ proposal: { ...proposal, confirmation } }), 'authority_missing');
});

test('a customer who is not a participant cannot confirm this case', () => {
  const outsider = { ...customer, actorId: OTHER_ACTOR };
  const confirmation = {
    ...required(proposal.confirmation, 'confirmation'),
    confirmedBy: { actorId: OTHER_ACTOR, kind: 'customer' as const },
  };
  const reason = reasonOf({
    actor: outsider,
    verification: { ...verification, subjectActorId: OTHER_ACTOR },
    proposal: { ...proposal, confirmation },
  });
  assert.equal(reason, 'authority_missing');
});

// -- the decision must be the current one for these parameters ------------------------

test('a decision made for different parameters or another action blocks the write', () => {
  assert.equal(
    reasonOf({ decision: { ...decision, parametersDigest: `sha256:${'0'.repeat(64)}` } }),
    'policy_not_allowing',
  );
  assert.equal(reasonOf({ decision: { ...decision, action: 'refund.issue' } }), 'policy_not_allowing');
});

test('a superseded decision blocks the write', () => {
  // E re-evaluates policy by appending the new decision to the case; the earlier
  // decision is no longer the one the case records, so it may not release a write.
  const supersededCase = {
    ...booking.case,
    decisions: [
      ...booking.case.decisions,
      { decisionId: OTHER_DECISION, outcome: 'allow' as const, policyVersion: '3.3.0' },
    ],
  };
  assert.equal(reasonOf({ serviceCase: supersededCase }), 'policy_not_allowing');
});

test('a require_approval decision naming no approver role blocks the write', () => {
  assert.equal(refundReason({ decision: { ...refundDecision, approvalRequirement: undefined } }), 'policy_not_allowing');
});

// -- the approval must be this decision's, by the required role, and still valid ------

test('a pending or missing approval blocks the write', () => {
  assert.equal(refundReason({ approval: pendingApproval }), 'awaiting_approval');
  assert.equal(refundReason({ approval: null }), 'awaiting_approval');
});

test('an approval for another decision or other parameters blocks the write', () => {
  assert.equal(refundReason({ approval: { ...approvedRefund, decisionId: OTHER_DECISION } }), 'awaiting_approval');
  assert.equal(
    refundReason({ approval: { ...approvedRefund, parametersDigest: `sha256:${'0'.repeat(64)}` } }),
    'awaiting_approval',
  );
});

test('an approval for a different approver role or threshold blocks the write', () => {
  assert.equal(
    refundReason({ approval: { ...approvedRefund, requirement: { approverRole: 'support_agent' } } }),
    'awaiting_approval',
  );
  assert.equal(
    refundReason({
      approval: {
        ...approvedRefund,
        requirement: { ...approvedRefund.requirement, threshold: { amountMinor: 100, currency: 'AUD' } },
      },
    }),
    'awaiting_approval',
  );
});

test('an approval decided by a role other than the required one blocks the write', () => {
  const decidedBy = required(approvedRefund.decision, 'approval decision').decidedBy;
  assert.equal(
    refundReason({
      approval: { ...approvedRefund, decision: { ...required(approvedRefund.decision, 'd'), decidedBy: { ...decidedBy, role: 'support_agent' } } },
    }),
    'awaiting_approval',
  );
});

test('an approval from the actor who confirmed the action blocks the write', () => {
  const approvalDecision = required(approvedRefund.decision, 'approval decision');
  assert.equal(
    refundReason({
      approval: {
        ...approvedRefund,
        decision: { ...approvalDecision, decidedBy: { ...approvalDecision.decidedBy, actorId: refundCustomer.actorId } },
      },
    }),
    'awaiting_approval',
  );
});

test('an approval is expired at exactly its validUntil instant', () => {
  // Inside the verification's window, so only the approval's own expiry decides.
  const validUntil = '2026-03-04T03:00:00.000Z';
  const authorization = { ...required(approvedRefund.authorization, 'approval authorization'), validUntil };
  const approval = { ...approvedRefund, authorization };
  assert.equal(refundReason({ now: validUntil, approval }), 'awaiting_approval');
  assert.equal(refundReason({ now: '2026-03-04T02:59:59.999Z', approval }), 'allowed');
});

// -- a resource claim the verification does not cover is never tolerated --------------

test('a proposal claiming another booking blocks the write', () => {
  const { proposal: claimed, digest } = reparameterised({ ...proposal.parameters, bookingId: OTHER_RESOURCE });
  const reason = reasonOf({
    proposal: claimed,
    decision: { ...decision, parametersDigest: digest },
    operation: { ...pendingOperation, parametersDigest: digest },
  });
  assert.equal(reason, 'authority_missing');
});

test('a refund claiming another payment blocks the write', () => {
  const parameters = { ...refundProposal.parameters, paymentId: OTHER_RESOURCE };
  const digest = parametersDigest(parameters);
  const confirmation = required(refundProposal.confirmation, 'refund confirmation');
  assert.equal(
    refundReason({
      proposal: {
        ...refundProposal,
        parameters,
        parametersDigest: digest,
        confirmation: { ...confirmation, parametersDigest: digest },
      },
      decision: { ...refundDecision, parametersDigest: digest },
      approval: { ...approvedRefund, parametersDigest: digest },
      operation: { ...refundOperation, parametersDigest: digest },
    }),
    'authority_missing',
  );
});

test('a proposal that names no resource is left to the connector mapping', () => {
  // Assignment E maps the request onto a concrete resource and validates that id. The
  // guard only refuses a claim it can see contradicting the verified scope.
  const { bookingId: _unused, ...withoutClaim } = proposal.parameters;
  const { proposal: unnamed, digest } = reparameterised(withoutClaim);
  const result = evaluateDispatchGuard(
    context({
      proposal: unnamed,
      decision: { ...decision, parametersDigest: digest },
      operation: { ...pendingOperation, parametersDigest: digest },
    }),
  );
  assert.deepEqual(result, { kind: 'allowed' });
});
