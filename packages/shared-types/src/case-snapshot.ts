import { z } from 'zod';

import { authenticatedActorSchema } from './actor.js';
import { actionProposalSchema } from './action.js';
import { caseSchema } from './case.js';
import { handoffSchema } from './handoff.js';
import { inboundMessageSchema, outboundMessageSchema } from './message.js';
import { operationSchema } from './operation.js';
import { approvalSchema, policyDecisionSchema } from './policy.js';
import { timestampSchema } from './primitives.js';
import { verificationSchema } from './verification.js';
import { contractVersionSchema } from './version.js';

/**
 * A consistent view of one case with the records needed to decide whether an action
 * may proceed. This is the aggregate the invariants are checked against, and the
 * shape a persisted execution snapshot should be readable as.
 */
export const caseSnapshotSchema = z
  .object({
    contractVersion: contractVersionSchema,
    snapshotAt: timestampSchema,
    actors: z.array(authenticatedActorSchema).min(1).max(50),
    case: caseSchema,
    verification: verificationSchema.optional(),
    proposal: actionProposalSchema.optional(),
    decision: policyDecisionSchema.optional(),
    approval: approvalSchema.optional(),
    operations: z.array(operationSchema).max(20),
    handoff: handoffSchema.optional(),
    messages: z.array(z.union([inboundMessageSchema, outboundMessageSchema])).max(200).optional(),
  })
  .strict();

export type CaseSnapshot = z.infer<typeof caseSnapshotSchema>;

/** The actor record for `actorId`, if it is part of this snapshot. */
export function findActor(snapshot: CaseSnapshot, actorId: string) {
  return snapshot.actors.find((actor) => actor.actorId === actorId);
}

/** The operation a reply claims, if the reply refers to one. */
export function findClaimedOperation(snapshot: CaseSnapshot, operationId: string) {
  return snapshot.operations.find((operation) => operation.operationId === operationId);
}
