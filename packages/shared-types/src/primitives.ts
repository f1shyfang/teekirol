import { z } from 'zod';

/** Identifiers are UUIDs. Every record in a case is addressed by one. */
export const uuidSchema = z.string().uuid();

/**
 * Timestamps are RFC 3339 with an explicit `Z` or numeric offset so a value
 * recorded on one channel means the same instant on another.
 */
export const timestampSchema = z.string().datetime({ offset: true });

export const moneySchema = z
  .object({
    amountMinor: z.number().int().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();

export type Money = z.infer<typeof moneySchema>;

export const channelSchema = z.enum(['web_chat', 'email', 'voice', 'sms', 'whatsapp']);

export type Channel = z.infer<typeof channelSchema>;

export const channelAddressSchema = z
  .object({
    channel: channelSchema,
    address: z.string().min(3).max(320),
  })
  .strict();

export type ChannelAddress = z.infer<typeof channelAddressSchema>;

/** sha256 over the canonical JSON encoding of the bound object. */
export const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/**
 * Idempotency key for one logical write. The same key is reused by every channel
 * and every retry, and by the connector lookup that resolves an unknown outcome.
 */
export const operationKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/);

export const policyVersionSchema = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/);

/** Provider delivery identifier, unique per channel address. */
export const deliveryIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{6,200}$/);

/**
 * The authenticated endpoint a delivery arrived on or leaves through.
 *
 * It is an internal reference — a provisioned number id, a mailbox id, a chat session id — never
 * a transport address, and it is part of the identity of the work it scopes. The empty string is
 * the migration-time scope of a row recorded before an endpoint was part of that identity.
 */
export const endpointRefSchema = z.string().max(200);

export const workflowSchema = z.enum(['update_booking', 'issue_refund', 'replace_card', 'verify_identity']);

export type Workflow = z.infer<typeof workflowSchema>;

export const actionKindSchema = z.enum(['booking.update', 'refund.issue', 'card.replace', 'identity.verify']);

export type ActionKind = z.infer<typeof actionKindSchema>;

export const resourceTypeSchema = z.enum(['company', 'account', 'booking', 'payment', 'card', 'case']);

export type ResourceType = z.infer<typeof resourceTypeSchema>;

export const permissionSchema = z.enum(['read', 'write', 'approve']);

export type Permission = z.infer<typeof permissionSchema>;

export const shortTextSchema = z.string().min(1).max(200);
export const bodyTextSchema = z.string().min(1).max(8000);
export const explanationSchema = z.string().min(1).max(500);

/** Workflow-specific action parameters. Encoded with `canonicalJson` before hashing. */
export const parametersSchema = z.record(z.unknown());

/** The resource type each workflow acts on, used for authority checks. */
export const WORKFLOW_RESOURCE_TYPE: Readonly<Record<Workflow, ResourceType>> = {
  update_booking: 'booking',
  issue_refund: 'payment',
  replace_card: 'card',
  verify_identity: 'case',
};

/** The action each workflow performs. */
export const WORKFLOW_ACTION: Readonly<Record<Workflow, ActionKind>> = {
  update_booking: 'booking.update',
  issue_refund: 'refund.issue',
  replace_card: 'card.replace',
  verify_identity: 'identity.verify',
};
