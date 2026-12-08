import { hasAuthorityForCase, isIdentityEstablished } from './actor.js';
import { confirmationMatchesProposal } from './action.js';
import { handoffOwnsCase } from './handoff.js';
import { isTerminalOperationStatus, isUnknownOutcome } from './operation.js';
import { approvalAuthorizes } from './policy.js';
import { WORKFLOW_ACTION, WORKFLOW_RESOURCE_TYPE } from './primitives.js';
import type { ResourceType } from './primitives.js';
import type { DispatchBlockReason, DispatchContext } from './repository.js';
import type { PolicyDecision } from './policy.js';
import { verificationAuthorizes } from './verification.js';

/** The approval a decision demands and an approval request carries. */
type ApprovalRequirement = NonNullable<PolicyDecision['approvalRequirement']>;

export type DispatchGuardResult =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly reason: DispatchBlockReason; readonly detail: string };

function block(reason: DispatchBlockReason, detail: string): DispatchGuardResult {
  return { kind: 'blocked', reason, detail };
}

/** Parameters that name the resource a workflow acts on. */
const RESOURCE_ID_PARAMETERS: Readonly<Record<ResourceType, readonly string[]>> = {
  company: ['companyId'],
  account: ['accountId'],
  booking: ['bookingId'],
  payment: ['paymentId'],
  card: ['cardId'],
  case: ['caseId'],
};

/**
 * The resource ids a proposal claims in its own parameters, when it names any.
 *
 * Assignment E maps a request onto a concrete connector resource and validates that id
 * itself. This guard only refuses a claim it can see contradicting the verification's
 * scope, so an available conflict is never silently tolerated.
 */
function claimedResourceIds(parameters: Record<string, unknown>, resourceType: ResourceType): string[] {
  return ['resourceId', ...RESOURCE_ID_PARAMETERS[resourceType]].flatMap((key) => {
    const value = parameters[key];
    return typeof value === 'string' ? [value] : [];
  });
}

function sameRequirement(left: ApprovalRequirement | undefined, right: ApprovalRequirement): boolean {
  if (left === undefined) return false;
  if (left.approverRole !== right.approverRole) return false;
  if (left.threshold === undefined || right.threshold === undefined) {
    return left.threshold === right.threshold;
  }
  return (
    left.threshold.amountMinor === right.threshold.amountMinor && left.threshold.currency === right.threshold.currency
  );
}

function isInstant(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/**
 * The checks that must pass immediately before a write is dispatched, evaluated inside
 * the same transaction that claims the operation.
 *
 * Every input is re-read at this point instead of being reused from the conversation,
 * so a fact that changed since the customer confirmed — an expired verification, an
 * approval that was never granted, an operator who took the case, an earlier attempt
 * with an unknown outcome — stops the write here.
 *
 * `actor` is the authenticated actor the scoped verification was performed for, so an
 * automated worker dispatching a customer's confirmed action passes that customer rather
 * than itself.
 *
 * `company_mismatch` reports any record that belongs to a different company, case or
 * proposal: one company boundary and one case are both part of the same identity check,
 * and the reason codes are shared with the dispatch claim, so they are not split.
 */
export function evaluateDispatchGuard(context: DispatchContext): DispatchGuardResult {
  const { actor, serviceCase, verification, proposal, operation, decision, approval, handoff, now } = context;

  if (
    actor.companyId !== serviceCase.companyId ||
    proposal.companyId !== serviceCase.companyId ||
    operation.companyId !== serviceCase.companyId ||
    (verification !== null && verification.companyId !== serviceCase.companyId) ||
    (decision !== null && decision.companyId !== serviceCase.companyId) ||
    (approval !== null && approval.companyId !== serviceCase.companyId) ||
    (handoff !== null && handoff.companyId !== serviceCase.companyId)
  ) {
    return block(
      'company_mismatch',
      'actor, case, verification, proposal, decision, approval, handoff and operation must belong to one company',
    );
  }
  if (
    proposal.caseId !== serviceCase.caseId ||
    operation.caseId !== serviceCase.caseId ||
    operation.proposalId !== proposal.proposalId ||
    (decision !== null && (decision.caseId !== serviceCase.caseId || decision.proposalId !== proposal.proposalId)) ||
    (approval !== null && (approval.caseId !== serviceCase.caseId || approval.proposalId !== proposal.proposalId)) ||
    (handoff !== null && handoff.caseId !== serviceCase.caseId)
  ) {
    return block('company_mismatch', 'this write, its proposal, decision, approval and handoff must describe one case');
  }
  if (
    serviceCase.owner.kind === 'operator' ||
    serviceCase.owner.automationPaused ||
    (handoff !== null && handoffOwnsCase(handoff))
  ) {
    return block('ownership_handoff', 'an operator owns the case, so automated writes are paused');
  }
  if (!isIdentityEstablished(actor)) {
    return block('authority_missing', 'the actor identity is not established for this action');
  }

  // The scoped verification must be this case's record, for this workflow, covering this
  // actor. A record issued to someone else, or for another request, authorises nothing.
  if (verification === null) {
    return block('verification_expired', 'no scoped verification record is available');
  }
  if (verification.verificationId !== serviceCase.verification.verificationId) {
    return block('verification_expired', 'the case points at a different verification');
  }
  if (verification.caseId !== serviceCase.caseId) {
    return block('verification_expired', 'the verification is not bound to this case');
  }
  if (WORKFLOW_ACTION[proposal.workflow] !== proposal.action) {
    return block('authority_missing', 'the proposed action does not belong to its workflow');
  }
  if (verification.workflow !== proposal.workflow) {
    return block('authority_missing', 'the verification was issued for a different workflow');
  }
  if (verification.subjectActorId !== actor.actorId) {
    return block('authority_missing', 'the verification was performed for a different subject');
  }
  if (verification.scope.resourceType !== WORKFLOW_RESOURCE_TYPE[proposal.workflow]) {
    return block('authority_missing', 'the verification was scoped to a different kind of resource');
  }
  if (!verificationAuthorizes(verification, now, proposal.action)) {
    return block(
      'verification_expired',
      `the ${verification.level} verification is ${verification.status} at ${now} and does not authorise ${proposal.action}`,
    );
  }
  if (
    !hasAuthorityForCase(
      actor,
      verification.scope.resourceType,
      verification.scope.resourceId,
      serviceCase.caseId,
      'write',
    )
  ) {
    return block('authority_missing', 'the actor is not authorised to change this resource');
  }
  const conflictingClaim = claimedResourceIds(proposal.parameters ?? {}, verification.scope.resourceType).find(
    (claimed) => claimed !== verification.scope.resourceId,
  );
  if (conflictingClaim !== undefined) {
    return block(
      'authority_missing',
      `the proposal claims ${verification.scope.resourceType} ${conflictingClaim}, which the verification does not cover`,
    );
  }

  // The confirmation must be this actor's, on this proposal, over these exact parameters.
  const confirmation = proposal.confirmation;
  if (!confirmation || !confirmationMatchesProposal(proposal)) {
    return block('confirmation_stale', 'the confirmation does not match the current parameters');
  }
  if (confirmation.confirmedBy.actorId !== actor.actorId || confirmation.confirmedBy.kind !== actor.kind) {
    return block('authority_missing', 'the confirmation was given by a different actor');
  }
  if (
    confirmation.confirmedBy.kind === 'customer' &&
    !serviceCase.participants.some(
      (participant) => participant.actorId === actor.actorId && participant.role === 'customer',
    )
  ) {
    return block('authority_missing', 'the confirming customer is not a participant on this case');
  }

  // The decision must be this case's, for this proposal, over these exact parameters, and
  // still the decision the case records. When E re-evaluates policy it appends a newer
  // summary, and a superseded decision then stops releasing the write.
  if (decision === null) {
    return block('policy_not_allowing', 'no policy decision was recorded for these parameters');
  }
  if (decision.action !== proposal.action) {
    return block('policy_not_allowing', 'the policy decision was made for a different action');
  }
  if (decision.parametersDigest !== proposal.parametersDigest) {
    return block('policy_not_allowing', 'the policy decision was made for different parameters');
  }
  if (decision.outcome === 'deny' || decision.outcome === 'review') {
    return block('policy_not_allowing', `the policy outcome is ${decision.outcome}`);
  }
  const recordedDecision = serviceCase.decisions[serviceCase.decisions.length - 1];
  if (recordedDecision !== undefined && recordedDecision.decisionId !== decision.decisionId) {
    return block('policy_not_allowing', `the case records decision ${recordedDecision.decisionId}, not this one`);
  }

  // An approval only releases this write when it is the approval for this decision, for
  // an approver with the required role, still valid, and not the actor who confirmed it.
  if (decision.outcome === 'require_approval') {
    const required = decision.approvalRequirement;
    if (required === undefined) {
      return block('policy_not_allowing', 'the decision requires an approval but names no approver role');
    }
    if (approval === null) {
      return block('awaiting_approval', 'the decision requires an approval and none is recorded');
    }
    if (!approvalAuthorizes(approval, proposal)) {
      return block('awaiting_approval', `the approval is ${approval.status}, not an approval of these parameters`);
    }
    if (approval.decisionId !== decision.decisionId) {
      return block('awaiting_approval', 'the approval was requested against a different policy decision');
    }
    if (!sameRequirement(approval.requirement, required)) {
      return block('awaiting_approval', 'the approval was requested against a different approver role or threshold');
    }
    const approver = approval.decision?.decidedBy;
    if (approver === undefined) {
      return block('awaiting_approval', 'the approval records no approver decision');
    }
    if (approver.role !== required.approverRole) {
      return block('awaiting_approval', `the approving role ${approver.role} is not the required ${required.approverRole}`);
    }
    if (approver.actorId === actor.actorId) {
      return block('awaiting_approval', 'the actor who confirmed the action may not also approve it');
    }
    const validUntil = approval.authorization?.validUntil;
    if (validUntil !== undefined && (!isInstant(validUntil) || Date.parse(now) >= Date.parse(validUntil))) {
      return block('awaiting_approval', `the approval expired at ${validUntil}`);
    }
  }

  if (operation.parametersDigest !== proposal.parametersDigest || operation.action !== proposal.action) {
    return block('policy_not_allowing', 'the operation was prepared for different parameters');
  }
  if (isTerminalOperationStatus(operation.status)) {
    return block('terminal_operation', `the operation is already ${operation.status}`);
  }
  if (isUnknownOutcome(operation)) {
    return block('requires_reconciliation', 'the previous outcome is unknown; reconcile it before dispatching again');
  }
  return { kind: 'allowed' };
}
