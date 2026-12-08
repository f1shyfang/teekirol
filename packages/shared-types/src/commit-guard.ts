import { hasAuthorityForCase, isIdentityEstablished } from './actor.js';
import { confirmationMatchesProposal } from './action.js';
import { handoffOwnsCase } from './handoff.js';
import { isTerminalOperationStatus, isUnknownOutcome } from './operation.js';
import { approvalAuthorizes } from './policy.js';
import { WORKFLOW_RESOURCE_TYPE } from './primitives.js';
import type { DispatchBlockReason, DispatchContext } from './repository.js';
import { verificationAuthorizes } from './verification.js';

export type DispatchGuardResult =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly reason: DispatchBlockReason; readonly detail: string };

function block(reason: DispatchBlockReason, detail: string): DispatchGuardResult {
  return { kind: 'blocked', reason, detail };
}

/**
 * The checks that must pass immediately before a write is dispatched, evaluated inside
 * the same transaction that claims the operation.
 *
 * Every input is re-read at this point instead of being reused from the conversation,
 * so a fact that changed since the customer confirmed — an expired verification, an
 * approval that was never granted, an operator who took the case, an earlier attempt
 * with an unknown outcome — stops the write here.
 */
export function evaluateDispatchGuard(context: DispatchContext): DispatchGuardResult {
  const { actor, serviceCase, verification, proposal, operation, decision, approval, handoff, now } = context;

  if (
    actor.companyId !== serviceCase.companyId ||
    operation.companyId !== serviceCase.companyId ||
    (verification !== null && verification.companyId !== serviceCase.companyId)
  ) {
    return block('company_mismatch', 'actor, case, verification and operation must belong to one company');
  }
  if (
    operation.caseId !== serviceCase.caseId ||
    operation.proposalId !== proposal.proposalId ||
    proposal.caseId !== serviceCase.caseId
  ) {
    return block('company_mismatch', 'operation, proposal and case must refer to the same case');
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
  if (verification === null) {
    return block('verification_expired', 'no scoped verification record is available');
  }
  if (verification.verificationId !== serviceCase.verification.verificationId) {
    return block('verification_expired', 'the verification does not belong to this case');
  }
  if (verification.scope.resourceType !== WORKFLOW_RESOURCE_TYPE[proposal.workflow]) {
    return block('authority_missing', 'the verification was scoped to a different kind of resource');
  }
  if (!verificationAuthorizes(verification, now, proposal.action)) {
    return block('verification_expired', `the verification is ${verification.status} for this action at ${now}`);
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
  if (!proposal.confirmation || !confirmationMatchesProposal(proposal)) {
    return block('confirmation_stale', 'the confirmation does not match the current parameters');
  }
  if (decision === null) {
    return block('policy_not_allowing', 'no policy decision was recorded for these parameters');
  }
  if (decision.parametersDigest !== proposal.parametersDigest || decision.action !== proposal.action) {
    return block('policy_not_allowing', 'the policy decision was made for different parameters');
  }
  if (decision.outcome === 'deny' || decision.outcome === 'review') {
    return block('policy_not_allowing', `the policy outcome is ${decision.outcome}`);
  }
  if (decision.outcome === 'require_approval' && (approval === null || !approvalAuthorizes(approval, proposal))) {
    return block('awaiting_approval', `approval is ${approval === null ? 'missing' : approval.status} for these parameters`);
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
