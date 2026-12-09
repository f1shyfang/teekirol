import {
  approvalSchema,
  hasAuthority,
  hasAuthorityForCase,
  parametersDigest,
  type ActionProposal,
  type Approval,
  type AuthenticatedActor,
  type PolicyDecision,
} from '@teekirol/shared-types';

import { deterministicUuid, truncateExplanation } from './deterministic.js';

/**
 * Approval requests and operator decisions, bound to the exact action parameters.
 *
 * An approval authorises one parameter set of one proposal under one policy decision.
 * It is created from a `require_approval` decision, decided by an operator holding the
 * required role and approval authority, and validated again when it is consumed. Every
 * check is repeated at consumption time because the amount, the destination, the
 * policy decision or the operator's authority may have changed in between.
 *
 * Refusals leave the approval untouched — a refused approval stays pending — so a
 * failure to approve never looks like an approval. The caller records the refusal with
 * its safe reason codes in the audit trail.
 *
 * `@teekirol/shared-types` exports `approvalAuthorizes`, which checks the status, the
 * proposal and the parameter digest. The checks here are deliberately stricter: they
 * also require the same policy decision, company and case, the required approver role,
 * and a validity window that has not passed.
 */

export type ApprovalRefusalCode =
  | 'proposal_digest_mismatch'
  | 'company_mismatch'
  | 'case_mismatch'
  | 'decision_binding_mismatch'
  | 'proposal_binding_mismatch'
  | 'approval_binding_mismatch'
  | 'parameter_digest_mismatch'
  | 'decision_not_awaiting_approval'
  | 'approval_not_pending'
  | 'approval_not_approved'
  | 'approval_expired'
  | 'operator_not_an_operator'
  | 'operator_not_authenticated'
  | 'operator_permission_missing'
  | 'approver_role_mismatch'
  | 'requester_cannot_approve'
  | 'rejection_note_missing';

export interface ApprovalRefusal {
  readonly code: ApprovalRefusalCode;
  readonly detail: string;
}

export interface ApprovalCaseScope {
  readonly companyId: string;
  readonly caseId: string;
}

export class ApprovalBindingError extends Error {
  readonly refusals: readonly ApprovalRefusal[];

  constructor(refusals: readonly ApprovalRefusal[]) {
    super(`approval cannot be created: ${refusals.map((refusal) => `${refusal.code} (${refusal.detail})`).join('; ')}`);
    this.name = 'ApprovalBindingError';
    this.refusals = refusals;
  }
}

const DEFAULT_VALIDITY_MINUTES = 60;
const OPERATOR_ASSURANCE = new Set(['operator_sso', 'service_attested']);

export function addMinutes(timestamp: string, minutes: number): string {
  return new Date(Date.parse(timestamp) + minutes * 60_000).toISOString();
}

/** The instant after which an approval can neither be decided nor consumed. */
export function approvalDeadline(approval: Approval, fallbackMinutes = DEFAULT_VALIDITY_MINUTES): string {
  return approval.authorization?.validUntil ?? addMinutes(approval.requestedAt, fallbackMinutes);
}

function isPast(now: string, deadline: string): boolean {
  return Date.parse(now) > Date.parse(deadline);
}

/**
 * Binding checks shared by creation, operator decision and consumption.
 *
 * When `approval` is supplied the approval must point at the same company, case,
 * proposal, decision and parameter digest as the proposal being approved.
 */
export function approvalBindingRefusals(input: {
  readonly decision: PolicyDecision;
  readonly proposal: ActionProposal;
  readonly serviceCase: ApprovalCaseScope;
  readonly approval?: Approval;
}): readonly ApprovalRefusal[] {
  const { decision, proposal, serviceCase, approval } = input;
  const refusals: ApprovalRefusal[] = [];

  if (parametersDigest(proposal.parameters) !== proposal.parametersDigest) {
    refusals.push({
      code: 'proposal_digest_mismatch',
      detail: 'the proposal parameters changed after the digest was recorded',
    });
  }
  if (proposal.companyId !== serviceCase.companyId || decision.companyId !== proposal.companyId) {
    refusals.push({ code: 'company_mismatch', detail: 'the proposal, decision and case belong to different companies' });
  }
  if (proposal.caseId !== serviceCase.caseId || decision.caseId !== proposal.caseId) {
    refusals.push({ code: 'case_mismatch', detail: 'the proposal, decision and case refer to different cases' });
  }
  if (decision.proposalId !== proposal.proposalId) {
    refusals.push({ code: 'decision_binding_mismatch', detail: 'the decision was recorded for a different proposal' });
  }
  if (decision.action !== proposal.action) {
    refusals.push({ code: 'proposal_binding_mismatch', detail: 'the decision was recorded for a different action' });
  }
  if (decision.parametersDigest !== proposal.parametersDigest) {
    refusals.push({
      code: 'parameter_digest_mismatch',
      detail: 'the decision was made for different parameters than the proposal carries',
    });
  }
  if (decision.outcome !== 'require_approval' || decision.approvalRequirement === undefined) {
    refusals.push({
      code: 'decision_not_awaiting_approval',
      detail: `the decision outcome is ${decision.outcome}, so no approval is required`,
    });
  }

  if (approval !== undefined) {
    if (approval.companyId !== decision.companyId) {
      refusals.push({ code: 'company_mismatch', detail: 'the approval belongs to another company' });
    }
    if (approval.caseId !== serviceCase.caseId) {
      refusals.push({ code: 'case_mismatch', detail: 'the approval belongs to another case' });
    }
    if (approval.proposalId !== proposal.proposalId) {
      refusals.push({ code: 'approval_binding_mismatch', detail: 'the approval was requested for a different proposal' });
    }
    if (approval.decisionId !== decision.decisionId) {
      refusals.push({
        code: 'decision_binding_mismatch',
        detail: 'the approval was requested for a different policy decision',
      });
    }
    if (approval.parametersDigest !== proposal.parametersDigest) {
      refusals.push({
        code: 'parameter_digest_mismatch',
        detail: 'the approval is bound to different parameters than the proposal carries',
      });
    }
    const requiredRole = decision.approvalRequirement?.approverRole;
    if (requiredRole !== undefined && approval.requirement.approverRole !== requiredRole) {
      refusals.push({
        code: 'approver_role_mismatch',
        detail: `the approval requires ${approval.requirement.approverRole}, the decision requires ${requiredRole}`,
      });
    }
  }

  return refusals;
}

export interface CreateApprovalRequestInput {
  readonly decision: PolicyDecision;
  readonly proposal: ActionProposal;
  readonly serviceCase: ApprovalCaseScope;
  readonly now: string;
  readonly requestedBy?: { readonly kind: 'automation' | 'operator'; readonly actorId?: string };
  /** Minutes the request stays usable, for both the decision and the later write. */
  readonly validityMinutes?: number;
}

/**
 * Create the approval request for a `require_approval` decision.
 *
 * The id is derived from the decision and parameter digest, so re-evaluating the same
 * proposal produces the same approval request instead of a second one.
 */
export function createApprovalRequest(input: CreateApprovalRequestInput): Approval {
  const refusals = approvalBindingRefusals(input);
  if (refusals.length > 0) throw new ApprovalBindingError(refusals);

  const requirement = input.decision.approvalRequirement;
  if (requirement === undefined) throw new ApprovalBindingError([{ code: 'decision_not_awaiting_approval', detail: 'the decision carries no approval requirement' }]);

  const requestedBy = input.requestedBy ?? { kind: 'automation' as const };
  const validityMinutes = input.validityMinutes ?? DEFAULT_VALIDITY_MINUTES;

  return approvalSchema.parse({
    contractVersion: '1.0',
    approvalId: deterministicUuid('approval', [
      input.decision.companyId,
      input.decision.caseId,
      input.decision.proposalId,
      input.decision.decisionId,
      input.decision.parametersDigest,
    ]),
    companyId: input.decision.companyId,
    caseId: input.decision.caseId,
    proposalId: input.decision.proposalId,
    decisionId: input.decision.decisionId,
    parametersDigest: input.decision.parametersDigest,
    requestedAt: input.now,
    requestedBy:
      requestedBy.kind === 'operator' && requestedBy.actorId !== undefined
        ? { kind: 'operator', actorId: requestedBy.actorId }
        : requestedBy.kind === 'operator'
          ? { kind: 'operator' }
          : { kind: 'automation' },
    requirement:
      requirement.threshold === undefined
        ? { approverRole: requirement.approverRole }
        : { approverRole: requirement.approverRole, threshold: requirement.threshold },
    status: 'pending',
    authorization: { validUntil: addMinutes(input.now, validityMinutes) },
  });
}

export interface DecideApprovalInput {
  readonly approval: Approval;
  readonly decision: PolicyDecision;
  readonly proposal: ActionProposal;
  readonly serviceCase: ApprovalCaseScope;
  readonly operator: AuthenticatedActor;
  /** The role the operator is acting in, from their authenticated session. */
  readonly operatorRole: string;
  readonly outcome: 'approve' | 'reject';
  readonly note?: string;
  readonly now: string;
  readonly validityMinutes?: number;
  /** Segregation of duties: an operator who raised the request cannot approve it. */
  readonly allowRequesterToApprove?: boolean;
}

export type DecideApprovalResult =
  | { readonly kind: 'approved'; readonly approval: Approval }
  | { readonly kind: 'rejected'; readonly approval: Approval }
  | { readonly kind: 'refused'; readonly approval: Approval; readonly refusals: readonly ApprovalRefusal[] }
  | { readonly kind: 'expired'; readonly approval: Approval; readonly refusals: readonly ApprovalRefusal[] };

/**
 * Apply an operator's decision to a pending approval.
 *
 * All refusals are collected before returning so the audit record explains every
 * reason the approval was refused, not just the first one found.
 */
export function decideApproval(input: DecideApprovalInput): DecideApprovalResult {
  const { approval, decision, proposal, serviceCase, operator, now } = input;
  const refusals: ApprovalRefusal[] = [
    ...approvalBindingRefusals({ decision, proposal, serviceCase, approval }),
  ];

  const deadline = approvalDeadline(approval, input.validityMinutes);
  if (isPast(now, deadline)) {
    refusals.push({ code: 'approval_expired', detail: `the approval expired at ${deadline}` });
  }
  if (approval.status !== 'pending') {
    refusals.push({ code: 'approval_not_pending', detail: `the approval is already ${approval.status}` });
  }
  if (operator.kind !== 'operator') {
    refusals.push({ code: 'operator_not_an_operator', detail: `the actor is a ${operator.kind}, not an operator` });
  }
  if (!OPERATOR_ASSURANCE.has(operator.identityAssurance)) {
    refusals.push({
      code: 'operator_not_authenticated',
      detail: `operator identity assurance is ${operator.identityAssurance}`,
    });
  }
  if (operator.companyId !== approval.companyId) {
    refusals.push({ code: 'company_mismatch', detail: 'the operator belongs to another company' });
  }
  if (
    !hasAuthorityForCase(operator, 'case', serviceCase.caseId, serviceCase.caseId, 'approve') &&
    !hasAuthority(operator, 'company', operator.companyId, 'approve')
  ) {
    refusals.push({
      code: 'operator_permission_missing',
      detail: 'the operator has no approval authority on this case or company',
    });
  }
  const operatorRole = input.operatorRole.trim();
  if (operatorRole === '' || operatorRole !== approval.requirement.approverRole) {
    refusals.push({
      code: 'approver_role_mismatch',
      detail: `the approval requires ${approval.requirement.approverRole}, the operator is acting as ${operatorRole === '' ? 'no role' : operatorRole}`,
    });
  }
  if (
    input.allowRequesterToApprove !== true &&
    approval.requestedBy.kind === 'operator' &&
    approval.requestedBy.actorId === operator.actorId
  ) {
    refusals.push({ code: 'requester_cannot_approve', detail: 'the operator who requested the approval cannot decide it' });
  }
  const note = input.note?.trim();
  if (input.outcome === 'reject' && (note === undefined || note === '')) {
    refusals.push({ code: 'rejection_note_missing', detail: 'a rejection must record why the action was refused' });
  }

  if (refusals.some((refusal) => refusal.code === 'approval_expired')) {
    return { kind: 'expired', approval: expireApproval(approval), refusals };
  }
  if (refusals.length > 0) {
    return { kind: 'refused', approval, refusals };
  }

  const decidedBy = { actorId: operator.actorId, role: operatorRole };
  const decisionNote = note === undefined || note === '' ? undefined : truncateExplanation(note, 500);

  if (input.outcome === 'reject') {
    return {
      kind: 'rejected',
      approval: approvalSchema.parse({
        ...approval,
        status: 'rejected',
        decision: {
          decidedBy,
          decidedAt: now,
          ...(decisionNote === undefined ? {} : { note: decisionNote }),
        },
      }),
    };
  }

  return {
    kind: 'approved',
    approval: approvalSchema.parse({
      ...approval,
      status: 'approved',
      decision: {
        decidedBy,
        decidedAt: now,
        ...(decisionNote === undefined ? {} : { note: decisionNote }),
      },
      authorization: { validUntil: deadline },
    }),
  };
}

/** Mark an approval expired; an expired approval carries no operator decision. */
export function expireApproval(approval: Approval): Approval {
  const next: Record<string, unknown> = { ...approval, status: 'expired' };
  delete next.decision;
  return approvalSchema.parse(next);
}

export interface ApprovalConsumptionInput {
  readonly approval: Approval;
  readonly decision: PolicyDecision;
  readonly proposal: ActionProposal;
  readonly serviceCase: ApprovalCaseScope;
  readonly now: string;
  readonly validityMinutes?: number;
}

export type ApprovalConsumptionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusals: readonly ApprovalRefusal[] };

/**
 * Re-validate an approval immediately before its write is dispatched.
 *
 * This is the consumption half of the binding: the approval must still be the approved
 * record for this proposal, this policy decision and this exact parameter digest, the
 * operator must have held the required role, and the validity window must not have
 * passed. Anything else blocks the write.
 */
export function validateApprovalForConsumption(input: ApprovalConsumptionInput): ApprovalConsumptionCheck {
  const { approval, decision, proposal, serviceCase, now } = input;
  const refusals: ApprovalRefusal[] = [
    ...approvalBindingRefusals({ decision, proposal, serviceCase, approval }),
  ];

  if (approval.status !== 'approved') {
    refusals.push({ code: 'approval_not_approved', detail: `the approval is ${approval.status}` });
  }
  if (approval.decision === undefined) {
    refusals.push({ code: 'approval_not_approved', detail: 'the approval carries no operator decision' });
  } else if (approval.decision.decidedBy.role !== approval.requirement.approverRole) {
    refusals.push({
      code: 'approver_role_mismatch',
      detail: `the approval was decided by ${approval.decision.decidedBy.role}, not ${approval.requirement.approverRole}`,
    });
  }
  if (approval.authorization?.validUntil === undefined) {
    refusals.push({
      code: 'approval_expired',
      detail: 'the approval records no validity window, so it cannot authorise a write',
    });
  } else if (isPast(now, approval.authorization.validUntil)) {
    refusals.push({
      code: 'approval_expired',
      detail: `the approval expired at ${approval.authorization.validUntil}`,
    });
  }

  return refusals.length === 0 ? { ok: true } : { ok: false, refusals };
}

/** Convenience boolean form for callers that only need a gate. */
export function approvalAuthorisesDispatch(input: ApprovalConsumptionInput): boolean {
  return validateApprovalForConsumption(input).ok;
}
