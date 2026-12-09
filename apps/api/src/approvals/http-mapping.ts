import type {
  ApprovalConsumptionOutcome,
  ApprovalDecisionOutcome,
  ApprovalRequestOutcome,
} from './approval.service.js';

/**
 * HTTP mapping for approval outcomes.
 *
 * The mapping is data, not control flow, so it can be tested without a Nest
 * application and reused by any transport. Response bodies carry identifiers, safe
 * reason codes and explanations only: never action parameters, verification data or
 * customer records. An operator sees the case itself through the case routes, subject
 * to their own authority checks.
 */

export interface HttpOutcome {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export function mapDecisionOutcome(outcome: ApprovalDecisionOutcome): HttpOutcome {
  switch (outcome.kind) {
    case 'approved':
      return {
        status: 200,
        body: {
          approvalId: outcome.approval.approvalId,
          caseId: outcome.approval.caseId,
          proposalId: outcome.approval.proposalId,
          status: outcome.approval.status,
          approverRole: outcome.approval.requirement.approverRole,
          parametersDigest: outcome.approval.parametersDigest,
          decidedAt: outcome.approval.decision?.decidedAt,
          validUntil: outcome.approval.authorization?.validUntil,
        },
      };
    case 'rejected':
      return {
        status: 200,
        body: {
          approvalId: outcome.approval.approvalId,
          caseId: outcome.approval.caseId,
          status: outcome.approval.status,
          decidedAt: outcome.approval.decision?.decidedAt,
          note: outcome.approval.decision?.note,
        },
      };
    case 'refused':
      return {
        status: 403,
        body: {
          approvalId: outcome.approval.approvalId,
          status: outcome.approval.status,
          refusalCodes: outcome.refusals.map((refusal) => refusal.code),
          detail: 'the approval was refused; it remains pending and the attempt is audited',
        },
      };
    case 'expired':
      return {
        status: 409,
        body: {
          approvalId: outcome.approval.approvalId,
          status: outcome.approval.status,
          refusalCodes: outcome.refusals.map((refusal) => refusal.code),
          detail: 'the approval expired before it was decided',
        },
      };
    case 'not_found':
      return { status: 404, body: { detail: 'no approval with that id is available to this company' } };
    case 'blocked':
      return { status: 409, body: { detail: outcome.detail, reason: outcome.reason } };
  }
}

export function mapRequestOutcome(outcome: ApprovalRequestOutcome): HttpOutcome {
  switch (outcome.kind) {
    case 'approval_required':
      return {
        status: 202,
        body: {
          approvalId: outcome.approval.approvalId,
          caseId: outcome.approval.caseId,
          proposalId: outcome.approval.proposalId,
          decisionId: outcome.decision.decisionId,
          status: outcome.approval.status,
          policy: outcome.decision.policy,
          reason: outcome.decision.reason,
          requirement: outcome.approval.requirement,
          expiresAt: outcome.approval.authorization?.validUntil,
          escalation: outcome.escalation,
        },
      };
    case 'already_decided':
      return {
        status: 200,
        body: {
          approvalId: outcome.approval.approvalId,
          status: outcome.approval.status,
          decisionId: outcome.decision.decisionId,
        },
      };
    case 'no_approval_needed':
      return {
        status: 200,
        body: {
          status: 'no_approval_needed',
          decisionId: outcome.decision.decisionId,
          outcome: outcome.decision.outcome,
          policy: outcome.decision.policy,
          reason: outcome.decision.reason,
        },
      };
    case 'blocked':
      return {
        status: outcome.reason === 'case_not_found' ? 404 : 409,
        body: {
          status: 'blocked',
          reason: outcome.reason,
          detail: outcome.detail,
          ...(outcome.decision === null
            ? {}
            : {
                decisionId: outcome.decision.decisionId,
                outcome: outcome.decision.outcome,
                policy: outcome.decision.policy,
                conflictRuleIds: (outcome.decision.conflicts ?? []).map((conflict) => conflict.ruleId),
              }),
        },
      };
  }
}

export function mapConsumptionOutcome(outcome: ApprovalConsumptionOutcome): HttpOutcome {
  switch (outcome.kind) {
    case 'authorised':
      return {
        status: 200,
        body: {
          authorised: true,
          approvalId: outcome.approval.approvalId,
          decisionId: outcome.decision.decisionId,
          parametersDigest: outcome.approval.parametersDigest,
          validUntil: outcome.approval.authorization?.validUntil,
        },
      };
    case 'blocked':
      return {
        status: 409,
        body: {
          authorised: false,
          refusalCodes: outcome.refusals.map((refusal) => refusal.code),
        },
      };
    case 'not_found':
      return { status: 404, body: { authorised: false, detail: 'the approval is not available to this company' } };
  }
}
