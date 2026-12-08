import { z } from 'zod';

import {
  bodyTextSchema,
  explanationSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

export const handoffReasonSchema = z.enum([
  'customer_request',
  'approval_required',
  'identity_unresolved',
  'cannot_complete',
  'uncertain_operation',
  'policy_review',
]);

export type HandoffReason = z.infer<typeof handoffReasonSchema>;

export const handoffStatusSchema = z.enum(['requested', 'accepted', 'in_progress', 'completed', 'cancelled']);

export type HandoffStatus = z.infer<typeof handoffStatusSchema>;

/**
 * Transfer of a case to an operator, carrying the request, verification status,
 * policy decision, attempted operations and the next step. While the operator owns
 * the case, `automationPaused` stops any automated write.
 */
export const handoffSchema = z
  .object({
    contractVersion: contractVersionSchema,
    handoffId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    createdAt: timestampSchema,
    reason: handoffReasonSchema,
    status: handoffStatusSchema,
    requestedBy: z
      .object({
        kind: z.enum(['customer', 'automation', 'operator']),
        actorId: uuidSchema.optional(),
      })
      .strict(),
    assignedTo: z
      .object({
        operatorId: uuidSchema,
        queueId: shortTextSchema.optional(),
      })
      .strict()
      .optional(),
    summary: z
      .object({
        request: bodyTextSchema,
        verificationStatus: z.enum(['verified', 'pending', 'failed', 'expired', 'not_started']),
        policyDecisionId: uuidSchema.optional(),
        attemptedOperationIds: z.array(uuidSchema).max(20),
        nextStep: explanationSchema,
      })
      .strict(),
    automationPaused: z.boolean(),
    acceptedAt: timestampSchema.optional(),
    completedAt: timestampSchema.optional(),
  })
  .strict();

export type Handoff = z.infer<typeof handoffSchema>;

/** True while an operator owns the case and automated writes must stay paused. */
export function handoffOwnsCase(handoff: Handoff): boolean {
  return handoff.status === 'accepted' || handoff.status === 'in_progress';
}
