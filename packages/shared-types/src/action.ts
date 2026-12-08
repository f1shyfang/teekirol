import { z } from 'zod';

import { parametersDigest } from './digest.js';
import {
  actionKindSchema,
  channelSchema,
  digestSchema,
  explanationSchema,
  parametersSchema,
  timestampSchema,
  uuidSchema,
  workflowSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

/**
 * The customer's or operator's confirmation, bound to the exact parameters by digest.
 * Any change to the parameters changes the digest, so this confirmation no longer
 * authorises the action.
 */
export const confirmationSchema = z
  .object({
    contractVersion: contractVersionSchema,
    confirmationId: uuidSchema,
    proposalId: uuidSchema,
    parametersDigest: digestSchema,
    confirmedBy: z
      .object({
        actorId: uuidSchema,
        kind: z.enum(['customer', 'operator']),
      })
      .strict(),
    confirmedAt: timestampSchema,
    channel: channelSchema,
    /** Effects explained to the customer before they confirmed, such as a fee. */
    materialEffects: z.array(explanationSchema).min(1).max(10),
  })
  .strict();

export type Confirmation = z.infer<typeof confirmationSchema>;

export const proposalStatusSchema = z.enum([
  'proposed',
  'awaiting_confirmation',
  'confirmed',
  'superseded',
  'rejected',
  'expired',
]);

/**
 * A typed action the concierge proposes for a case, with the parameters a customer
 * would confirm.
 */
export const actionProposalSchema = z
  .object({
    contractVersion: contractVersionSchema,
    proposalId: uuidSchema,
    caseId: uuidSchema,
    companyId: uuidSchema,
    workflow: workflowSchema,
    action: actionKindSchema,
    proposedBy: z
      .object({
        kind: z.enum(['ai', 'operator', 'customer']),
        actorId: uuidSchema.optional(),
      })
      .strict(),
    proposedAt: timestampSchema,
    parameters: parametersSchema,
    parametersDigest: digestSchema,
    status: proposalStatusSchema,
    confirmation: confirmationSchema.optional(),
  })
  .strict();

export type ActionProposal = z.infer<typeof actionProposalSchema>;

/** Build a proposal with the digest already consistent with its parameters. */
export function createActionProposal(
  input: Omit<ActionProposal, 'contractVersion' | 'parametersDigest'>,
): ActionProposal {
  return actionProposalSchema.parse({
    ...input,
    contractVersion: '1.0',
    parametersDigest: parametersDigest(input.parameters),
  });
}

/**
 * True when the confirmation is bound to exactly the proposal's current parameters
 * and belongs to this proposal. A stale confirmation returns false.
 */
export function confirmationMatchesProposal(proposal: ActionProposal): boolean {
  const confirmation = proposal.confirmation;
  if (!confirmation) return false;
  return (
    confirmation.proposalId === proposal.proposalId &&
    confirmation.parametersDigest === proposal.parametersDigest &&
    parametersDigest(proposal.parameters) === proposal.parametersDigest
  );
}
