import { z } from 'zod';

import {
  bodyTextSchema,
  channelAddressSchema,
  channelSchema,
  deliveryIdSchema,
  explanationSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

export const consentSchema = z
  .object({
    status: z.enum(['granted', 'withheld', 'not_requested']),
    capturedAt: timestampSchema.optional(),
    consentId: uuidSchema.optional(),
  })
  .strict();

export type Consent = z.infer<typeof consentSchema>;

/**
 * One inbound customer message normalised from a channel adapter.
 *
 * `delivery.deliveryId` plus the channel address is the deduplication key. A repeated
 * delivery must not create a second case event or a second write.
 */
export const inboundMessageSchema = z
  .object({
    contractVersion: contractVersionSchema,
    messageId: uuidSchema,
    companyId: uuidSchema,
    delivery: z
      .object({
        channel: channelSchema,
        deliveryId: deliveryIdSchema,
        receivedAt: timestampSchema,
        provider: shortTextSchema.optional(),
        authenticated: z.boolean(),
        attempts: z.number().int().min(1),
      })
      .strict(),
    from: channelAddressSchema,
    /** Set only once identity is established; never from contact details alone. */
    caseId: uuidSchema.optional(),
    senderActorId: uuidSchema.optional(),
    contentType: z.enum(['text', 'audio_transcript', 'attachment', 'system']),
    text: bodyTextSchema,
    consent: consentSchema.optional(),
  })
  .strict();

export type InboundMessage = z.infer<typeof inboundMessageSchema>;

/** A batch as delivered by adapters, checked for duplicate delivery before any write. */
export const inboundMessageBatchSchema = z
  .object({
    contractVersion: contractVersionSchema,
    receivedAt: timestampSchema,
    messages: z.array(inboundMessageSchema).min(1).max(500),
  })
  .strict();

export type InboundMessageBatch = z.infer<typeof inboundMessageBatchSchema>;

/**
 * What a customer-facing reply asserts about the requested outcome.
 *
 * `action_confirmed` requires the backend reference, so a reply cannot claim a change
 * the backend has not confirmed. Work that is submitted but unsettled is reported as
 * `pending_update`.
 */
export const resolutionClaimSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('answer_from_record'),
      sourceRecord: shortTextSchema,
      readAt: timestampSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('action_confirmed'),
      operationId: uuidSchema,
      externalReference: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      kind: z.literal('pending_update'),
      operationId: uuidSchema,
      reason: z.enum(['backend_pending', 'outcome_unknown', 'awaiting_approval']),
    })
    .strict(),
  z.object({ kind: z.literal('next_step'), summary: explanationSchema }).strict(),
]);

export type ResolutionClaim = z.infer<typeof resolutionClaimSchema>;

export const outboundMessageSchema = z
  .object({
    contractVersion: contractVersionSchema,
    messageId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    inReplyToMessageId: uuidSchema.optional(),
    to: channelAddressSchema,
    createdAt: timestampSchema,
    status: z.enum(['queued', 'sent', 'delivered', 'failed']),
    content: z
      .object({
        kind: z.enum(['text', 'template', 'readback']),
        text: bodyTextSchema,
        templateId: shortTextSchema.optional(),
      })
      .strict(),
    resolutionClaim: resolutionClaimSchema,
  })
  .strict();

export type OutboundMessage = z.infer<typeof outboundMessageSchema>;

/** True when a reply claims the customer's requested outcome is achieved. */
export function claimsVerifiedResolution(message: OutboundMessage): boolean {
  return message.resolutionClaim.kind === 'action_confirmed' ||
    message.resolutionClaim.kind === 'answer_from_record';
}

/** The deduplication key a channel adapter must enforce before accepting a delivery. */
export function deliveryKey(message: InboundMessage): string {
  return `${message.delivery.channel}:${message.from.address}:${message.delivery.deliveryId}`;
}
