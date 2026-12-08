import { z } from 'zod';

import { parametersDigest } from './digest.js';
import {
  actionKindSchema,
  digestSchema,
  explanationSchema,
  moneySchema,
  policyVersionSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import type { ActionProposal } from './action.js';
import { contractVersionSchema } from './version.js';

export const policyOutcomeSchema = z.enum(['allow', 'deny', 'require_approval', 'review']);

export type PolicyOutcome = z.infer<typeof policyOutcomeSchema>;

export const policyDecisionSchema = z
  .object({
    contractVersion: contractVersionSchema,
    decisionId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    proposalId: uuidSchema,
    action: actionKindSchema,
    evaluatedAt: timestampSchema,
    policy: z
      .object({
        policyId: shortTextSchema,
        version: policyVersionSchema,
        effectiveFrom: timestampSchema.optional(),
      })
      .strict(),
    outcome: policyOutcomeSchema,
    reason: z
      .object({
        code: z.enum([
          'policy_allowed',
          'policy_denied',
          'approval_required',
          'missing_rule',
          'conflicting_rules',
          'limit_exceeded',
          'ineligible_resource',
          'authority_missing',
        ]),
        detail: explanationSchema,
      })
      .strict(),
    parametersDigest: digestSchema,
    approvalRequirement: z
      .object({
        approverRole: shortTextSchema,
        threshold: moneySchema.optional(),
      })
      .strict()
      .optional(),
    /** Present only when missing or conflicting rules forced a review. */
    conflicts: z
      .array(
        z
          .object({
            ruleId: shortTextSchema,
            description: explanationSchema,
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .optional(),
  })
  .strict();

export type PolicyDecision = z.infer<typeof policyDecisionSchema>;

export const approvalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

/**
 * An approval request bound to the same parameter digest as the proposal. Until the
 * status is `approved` no payment or other write instruction may be released.
 */
export const approvalSchema = z
  .object({
    contractVersion: contractVersionSchema,
    approvalId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    proposalId: uuidSchema,
    decisionId: uuidSchema,
    parametersDigest: digestSchema,
    requestedAt: timestampSchema,
    requestedBy: z
      .object({
        kind: z.enum(['automation', 'operator']),
        actorId: uuidSchema.optional(),
      })
      .strict(),
    requirement: z
      .object({
        approverRole: shortTextSchema,
        threshold: moneySchema.optional(),
      })
      .strict(),
    status: approvalStatusSchema,
    decision: z
      .object({
        decidedBy: z
          .object({
            actorId: uuidSchema,
            role: shortTextSchema,
          })
          .strict(),
        decidedAt: timestampSchema,
        note: explanationSchema.optional(),
      })
      .strict()
      .optional(),
    authorization: z
      .object({
        validUntil: timestampSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Approval = z.infer<typeof approvalSchema>;

/** True only when an authorised operator has approved this exact parameter set. */
export function approvalAuthorizes(approval: Approval, proposal: ActionProposal): boolean {
  return (
    approval.status === 'approved' &&
    approval.proposalId === proposal.proposalId &&
    approval.parametersDigest === proposal.parametersDigest &&
    approval.decision !== undefined
  );
}

/** True when a proposal may be dispatched without waiting for a human. */
export function decisionAllowsDispatch(decision: PolicyDecision): boolean {
  return decision.outcome === 'allow';
}
