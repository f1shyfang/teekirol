import {
  auditEventSchema,
  findVerificationSecrets,
  type Approval,
  type AuditEvent,
  type PolicyDecision,
} from '@teekirol/shared-types';

import { deterministicUuid } from './deterministic.js';

/**
 * Audit records for policy and approval decisions.
 *
 * The shared audit contract has no dedicated records for "policy evaluated" and
 * "approval decided", so both are emitted as the shared `policy_evaluated` and
 * `approval_decided` kinds with a small, safe detail object. Details carry identifiers,
 * the policy version, the parameter digest and the reason codes — enough for an
 * operator to reconstruct who authorised an action and which policy applied, without
 * copying customer parameters or verification secrets into the trace.
 *
 * Event ids are derived from their content so a retried append produces an identical
 * event rather than a duplicate.
 */

function safeDetails(details: Record<string, unknown>, label: string): Record<string, unknown> {
  const secrets = findVerificationSecrets(details);
  if (secrets.length > 0) {
    throw new TypeError(`${label}: audit details must not carry verification secrets (${secrets.join(', ')})`);
  }
  return details;
}

export interface PolicyEvaluatedAuditOptions {
  /** Set when the caller created an approval request from this decision. */
  readonly approvalId?: string;
}

/** Record the outcome, policy version and reason of one evaluation. */
export function policyEvaluatedAuditEvent(
  decision: PolicyDecision,
  options: PolicyEvaluatedAuditOptions = {},
): AuditEvent {
  const requirement = decision.approvalRequirement;
  const details = safeDetails(
    {
      decisionId: decision.decisionId,
      proposalId: decision.proposalId,
      action: decision.action,
      outcome: decision.outcome,
      policyId: decision.policy.policyId,
      policyVersion: decision.policy.version,
      reasonCode: decision.reason.code,
      reasonDetail: decision.reason.detail,
      parametersDigest: decision.parametersDigest,
      approvalRequired: decision.outcome === 'require_approval',
      ...(requirement === undefined ? {} : { approverRole: requirement.approverRole }),
      ...(requirement?.threshold === undefined
        ? {}
        : { thresholdMinor: requirement.threshold.amountMinor, currency: requirement.threshold.currency }),
      ...(decision.conflicts === undefined ? {} : { conflictRuleIds: decision.conflicts.map((conflict) => conflict.ruleId) }),
      ...(options.approvalId === undefined ? {} : { approvalId: options.approvalId }),
    },
    'policy_evaluated',
  );

  return auditEventSchema.parse({
    contractVersion: '1.0',
    eventId: deterministicUuid('audit-event', [
      'policy_evaluated',
      decision.companyId,
      decision.caseId,
      decision.decisionId,
      decision.outcome,
      decision.parametersDigest,
      options.approvalId ?? '',
    ]),
    companyId: decision.companyId,
    caseId: decision.caseId,
    occurredAt: decision.evaluatedAt,
    kind: 'policy_evaluated',
    details,
  });
}

export interface ApprovalDecidedAuditOptions {
  readonly approval: Approval;
  readonly occurredAt: string;
  /** Actor whose decision, or refusal, is recorded. */
  readonly actorId?: string;
  /** Safe reason codes from a refusal; empty for an applied decision. */
  readonly refusalCodes?: readonly string[];
  /** Set when the approval was found expired at decision time. */
  readonly expired?: boolean;
}

/**
 * Record an operator's approval or rejection — and every refused attempt, so an
 * unauthorised approval cannot disappear from the history.
 */
export function approvalDecidedAuditEvent(options: ApprovalDecidedAuditOptions): AuditEvent {
  const { approval } = options;
  const details = safeDetails(
    {
      approvalId: approval.approvalId,
      decisionId: approval.decisionId,
      proposalId: approval.proposalId,
      status: approval.status,
      approverRole: approval.requirement.approverRole,
      parametersDigest: approval.parametersDigest,
      requestedBy: approval.requestedBy.kind,
      ...(approval.decision === undefined
        ? {}
        : { decidedByRole: approval.decision.decidedBy.role, note: approval.decision.note ?? '' }),
      ...(options.refusalCodes === undefined || options.refusalCodes.length === 0
        ? {}
        : { refused: true, refusalCodes: [...options.refusalCodes].sort() }),
      ...(options.expired === true ? { expired: true } : {}),
    },
    'approval_decided',
  );

  return auditEventSchema.parse({
    contractVersion: '1.0',
    eventId: deterministicUuid('audit-event', [
      'approval_decided',
      approval.companyId,
      approval.caseId,
      approval.approvalId,
      approval.status,
      options.occurredAt,
      (options.refusalCodes ?? []).slice().sort().join(','),
    ]),
    companyId: approval.companyId,
    caseId: approval.caseId,
    occurredAt: options.occurredAt,
    kind: 'approval_decided',
    ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
    details,
  });
}
