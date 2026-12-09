import { z } from 'zod';

import {
  actionKindSchema,
  channelAddressSchema,
  channelSchema,
  explanationSchema,
  parametersSchema,
  policyVersionSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
  workflowSchema,
} from './primitives.js';
import { operationStatusSchema } from './operation.js';
import { verificationStatusSchema } from './verification.js';
import { contractVersionSchema } from './version.js';

export const caseStatusSchema = z.enum([
  'open',
  'awaiting_customer',
  'awaiting_operator',
  'awaiting_approval',
  'awaiting_backend',
  'resolved',
  'closed',
  'handed_off',
]);

export type CaseStatus = z.infer<typeof caseStatusSchema>;

export const caseOwnerSchema = z
  .object({
    kind: z.enum(['automation', 'operator']),
    ownerId: uuidSchema.optional(),
    claimedAt: timestampSchema.optional(),
    /** Optimistic concurrency token for ownership transitions. */
    claimVersion: z.number().int().min(1),
    automationPaused: z.boolean(),
  })
  .strict();

export type CaseOwner = z.infer<typeof caseOwnerSchema>;

export const caseParticipantSchema = z
  .object({
    participantId: uuidSchema,
    actorId: uuidSchema.optional(),
    role: z.enum(['customer', 'operator', 'observer']),
    channelAddress: channelAddressSchema,
    verifiedAt: timestampSchema.optional(),
    verificationId: uuidSchema.optional(),
  })
  .strict();

export type CaseParticipant = z.infer<typeof caseParticipantSchema>;

export const caseLinkedChannelSchema = z
  .object({
    channelAddress: channelAddressSchema,
    linkedAt: timestampSchema,
    /** A channel may only be linked to a case through a completed verification. */
    verificationId: uuidSchema,
  })
  .strict();

export type CaseLinkedChannel = z.infer<typeof caseLinkedChannelSchema>;

export const caseDecisionSummarySchema = z
  .object({
    decisionId: uuidSchema,
    outcome: z.enum(['allow', 'deny', 'require_approval', 'review']),
    policyVersion: policyVersionSchema,
  })
  .strict();

export const casePendingActionSchema = z
  .object({
    operationId: uuidSchema,
    action: actionKindSchema,
    status: operationStatusSchema,
    requiresReconciliation: z.boolean(),
  })
  .strict();

export const confirmedStepKindSchema = z.enum([
  'request_opened',
  'identity_verified',
  'options_presented',
  'parameters_confirmed',
  'dispatched',
  'outcome_confirmed',
  'handoff',
]);

export const caseConfirmedStepSchema = z
  .object({
    stepId: shortTextSchema,
    step: confirmedStepKindSchema,
    recordedAt: timestampSchema,
    operationId: uuidSchema.optional(),
  })
  .strict();

/**
 * A customer request and everything needed to continue it on any channel: the
 * request, verified participants, decisions, owner and pending actions.
 */
export const caseSchema = z
  .object({
    contractVersion: contractVersionSchema,
    caseId: uuidSchema,
    companyId: uuidSchema,
    status: caseStatusSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    workflow: workflowSchema,
    request: z
      .object({
        summary: explanationSchema,
        details: parametersSchema.optional(),
      })
      .strict(),
    primaryChannel: channelSchema,
    owner: caseOwnerSchema,
    participants: z.array(caseParticipantSchema).min(1).max(50),
    linkedChannels: z.array(caseLinkedChannelSchema).max(20),
    verification: z
      .object({
        verificationId: uuidSchema,
        status: verificationStatusSchema,
        expiresAt: timestampSchema,
      })
      .strict(),
    decisions: z.array(caseDecisionSummarySchema).max(50),
    pendingActions: z.array(casePendingActionSchema).max(20),
    lastConfirmedStep: caseConfirmedStepSchema,
  })
  .strict();

export type ServiceCase = z.infer<typeof caseSchema>;

/** True when a channel participant has been verified for this case. */
export function isVerifiedParticipant(participant: CaseParticipant): boolean {
  return participant.verificationId !== undefined && participant.verifiedAt !== undefined;
}

/** The step a resumed conversation continues from. */
export function resumePoint(serviceCase: ServiceCase): z.infer<typeof caseConfirmedStepSchema> {
  return serviceCase.lastConfirmedStep;
}
