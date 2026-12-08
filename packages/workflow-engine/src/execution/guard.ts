import {
  approvalAuthorizes,
  confirmationMatchesProposal,
  evaluateDispatchGuard,
  isIdentityEstablished,
  WORKFLOW_ACTION,
  WORKFLOW_RESOURCE_TYPE,
} from '@teekirol/shared-types';
import type { DispatchContext } from '@teekirol/shared-types';

import type {
  CurrentPolicyRecord,
} from './ports.js';
import {
  BLOCKED_CASE_STATUSES,
  type DispatchBlock,
  type DispatchGuardVerdict,
  type ExecutionBlockCode,
  type ResourceBinding,
} from './types.js';

export interface ExecutionGuardInput {
  readonly context: DispatchContext;
  /** The exact resource named by the typed workflow request. */
  readonly binding: ResourceBinding;
  /** The policy version in force now, or `null` when the action has no policy. */
  readonly policy: CurrentPolicyRecord | null;
}

function block(code: ExecutionBlockCode, reason: DispatchBlock['reason'], detail: string): DispatchGuardVerdict {
  return { kind: 'blocked', block: { code, reason, detail } };
}

/**
 * The pre-dispatch checklist, evaluated inside the transaction that claims the operation.
 *
 * It runs the shared `evaluateDispatchGuard` first and then enforces the exact-identity
 * checks that a digest or a resource type cannot express:
 *
 * - the verified scope names the *same resource id* as the typed workflow request;
 * - the verification subject is the acting actor, and the confirmation is theirs (or an
 *   operator's on the same parameters);
 * - the policy decision and any approval carry this company, case, proposal and decision
 *   and the approval is still valid for the role that granted it;
 * - the policy version that decided still equals the version in force;
 * - the case is not in a terminal or handed-off state;
 * - every recorded attempt reuses the operation's idempotency key.
 *
 * Mutable backend facts are not checked here on purpose: only the live conditional commit
 * in the provider can decide availability or balance. A registry or policy change returns
 * `re_evaluate` so the caller records a new decision rather than reusing a stale one.
 */
export function evaluateExecutionGuard(input: ExecutionGuardInput): DispatchGuardVerdict {
  const { context, binding, policy } = input;
  const { actor, serviceCase, verification, proposal, operation, decision, approval, now } = context;

  const shared = evaluateDispatchGuard(context);
  if (shared.kind === 'blocked') {
    return block('contract_guard', shared.reason, shared.detail);
  }

  // The typed request has to name one exact resource, and it has to be the verified one.
  if (binding.kind === 'invalid') {
    return block('resource_binding_mismatch', 'authority_missing', binding.detail);
  }
  if (proposal.workflow !== binding.workflow || proposal.action !== binding.action) {
    return block(
      'workflow_action_mismatch',
      'authority_missing',
      `the proposal is ${proposal.workflow}/${proposal.action} but the request binds ${binding.workflow}/${binding.action}`,
    );
  }
  if (proposal.action !== WORKFLOW_ACTION[proposal.workflow] || binding.resourceType !== WORKFLOW_RESOURCE_TYPE[proposal.workflow]) {
    return block(
      'workflow_action_mismatch',
      'authority_missing',
      `the ${proposal.workflow} workflow does not perform ${proposal.action} on a ${binding.resourceType}`,
    );
  }
  if (verification === null) {
    // `evaluateDispatchGuard` already refuses this; kept for the type narrowing below.
    return block('contract_guard', 'verification_expired', 'no scoped verification record is available');
  }
  if (verification.scope.resourceType !== binding.resourceType) {
    return block(
      'resource_binding_mismatch',
      'authority_missing',
      `the verification was scoped to a ${verification.scope.resourceType}, not a ${binding.resourceType}`,
    );
  }
  if (verification.scope.resourceId !== binding.resourceId) {
    return block(
      'resource_binding_mismatch',
      'authority_missing',
      `the verification authorises ${verification.scope.resourceId}, not the requested ${binding.resourceId}`,
    );
  }
  if (verification.workflow !== proposal.workflow) {
    return block(
      'workflow_action_mismatch',
      'authority_missing',
      `the verification belongs to the ${verification.workflow} workflow, not ${proposal.workflow}`,
    );
  }

  // The actor must be the subject the verification was issued to.
  if (!isIdentityEstablished(actor)) {
    return block('verification_subject_mismatch', 'authority_missing', 'the actor identity is not established');
  }
  if (verification.subjectActorId !== actor.actorId) {
    return block(
      'verification_subject_mismatch',
      'authority_missing',
      `the verification was issued to ${verification.subjectActorId}, not the acting actor ${actor.actorId}`,
    );
  }
  // `actor.verificationId` may reference an earlier verification of the same subject on
  // the same case, so the subject is matched on `verification.subjectActorId` only.

  // The confirmation has to belong to the verified subject, or be an operator's on the
  // same parameters. A confirmation held by somebody else authorises nothing.
  if (!proposal.confirmation || !confirmationMatchesProposal(proposal)) {
    return block('contract_guard', 'confirmation_stale', 'the confirmation does not match the current parameters');
  }
  const confirmer = proposal.confirmation.confirmedBy;
  const confirmerIsSubject = confirmer.actorId === verification.subjectActorId;
  const confirmerIsOperator = confirmer.kind === 'operator' && confirmer.actorId === actor.actorId;
  if (!confirmerIsSubject && !confirmerIsOperator) {
    return block(
      'confirmation_subject_mismatch',
      'confirmation_stale',
      `the confirmation was given by ${confirmer.actorId}, who is not the verified subject`,
    );
  }

  if (decision === null) {
    return block('contract_guard', 'policy_not_allowing', 'no policy decision was recorded for these parameters');
  }
  if (
    decision.companyId !== serviceCase.companyId ||
    decision.caseId !== serviceCase.caseId ||
    decision.proposalId !== proposal.proposalId
  ) {
    return block(
      'decision_scope_mismatch',
      'policy_not_allowing',
      'the policy decision was not made for this company, case and proposal',
    );
  }
  if (Date.parse(decision.evaluatedAt) > Date.parse(now)) {
    return block('decision_scope_mismatch', 'policy_not_allowing', 'the policy decision is dated after this dispatch');
  }

  // A rule change is a re-evaluation, not a silent reuse of the old decision.
  if (policy === null) {
    return {
      kind: 're_evaluate',
      code: 'policy_registry_changed',
      detail: `no policy is in force for ${proposal.action}; re-evaluate before dispatching`,
    };
  }
  if (policy.policyId !== decision.policy.policyId) {
    return {
      kind: 're_evaluate',
      code: 'policy_registry_changed',
      detail: `the decision used policy ${decision.policy.policyId}, but ${policy.policyId} is in force`,
    };
  }
  if (policy.version !== decision.policy.version) {
    return {
      kind: 're_evaluate',
      code: 'policy_version_superseded',
      detail: `the decision used policy version ${decision.policy.version}, but ${policy.version} is in force`,
    };
  }

  if (decision.outcome === 'require_approval') {
    if (approval === null || !approvalAuthorizes(approval, proposal)) {
      return block(
        'contract_guard',
        'awaiting_approval',
        `approval is ${approval === null ? 'missing' : approval.status} for these parameters`,
      );
    }
    if (
      approval.companyId !== serviceCase.companyId ||
      approval.caseId !== serviceCase.caseId ||
      approval.proposalId !== proposal.proposalId ||
      approval.decisionId !== decision.decisionId
    ) {
      return block(
        'approval_scope_mismatch',
        'awaiting_approval',
        'the approval does not belong to this company, case, proposal and decision',
      );
    }
    const requirement = decision.approvalRequirement;
    if (requirement !== undefined && approval.requirement.approverRole !== requirement.approverRole) {
      return block(
        'approval_scope_mismatch',
        'awaiting_approval',
        `the approval was requested from ${approval.requirement.approverRole}, not ${requirement.approverRole}`,
      );
    }
    if (approval.decision === undefined) {
      return block('approval_scope_mismatch', 'awaiting_approval', 'the approval records no operator decision');
    }
    if (approval.decision.decidedBy.role !== approval.requirement.approverRole) {
      return block(
        'approval_role_unauthorized',
        'awaiting_approval',
        `the approval was given by role ${approval.decision.decidedBy.role}, which is not ${approval.requirement.approverRole}`,
      );
    }
    const validUntil = approval.authorization?.validUntil;
    if (validUntil === undefined) {
      return block(
        'approval_expired',
        'awaiting_approval',
        'the approval carries no validity window, so it cannot be shown to be current',
      );
    }
    if (Date.parse(validUntil) <= Date.parse(now)) {
      return block('approval_expired', 'awaiting_approval', `the approval expired at ${validUntil}`);
    }
    if (approval.decision.decidedAt > validUntil) {
      return block('approval_expired', 'awaiting_approval', 'the approval decision is dated after its validity window');
    }
  }

  if (BLOCKED_CASE_STATUSES.includes(serviceCase.status)) {
    const reason = serviceCase.status === 'handed_off' ? 'ownership_handoff' : 'terminal_operation';
    return block('case_status_blocked', reason, `the case is ${serviceCase.status}, so no automated write may start`);
  }

  if (operation.attempts.some((attempt) => attempt.operationKey !== operation.operationKey)) {
    return block(
      'operation_key_unstable',
      'terminal_operation',
      'an earlier attempt used a different operation key; the operation cannot be repeated safely',
    );
  }

  return { kind: 'allowed' };
}
