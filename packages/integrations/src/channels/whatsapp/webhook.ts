import {
  CONTRACT_VERSION,
  deliveryKey,
  inboundMessageSchema,
  type InboundMessage,
} from '@teekirol/shared-types';

import { inboundMessageId } from './ids.js';
import { normalizePhoneNumber, type WhatsAppBusinessNumber, type WhatsAppNumberRegistry } from './numbers.js';
import { sha256Hex } from './sha256.js';

/**
 * Normalisation of a WhatsApp Cloud API callback into the contract's `inbound-message`.
 *
 * The payload is treated as untrusted provider data: every field is read defensively and
 * the document this module emits is validated against `inboundMessageSchema` before it is
 * returned, so the adapter cannot quietly diverge from the shared contract. What cannot
 * be normalised is reported as a problem, and what is not a customer message (delivery
 * receipts, business echoes) is reported as ignored. Neither creates a case event.
 */

export type NormalizationProblemReason =
  | 'invalid_payload'
  | 'unknown_number'
  | 'invalid_timestamp'
  | 'invalid_sender'
  | 'empty_text'
  | 'contract_violation';

export interface NormalizationProblem {
  readonly reason: NormalizationProblemReason;
  readonly detail: string;
  readonly providerMessageId?: string;
  readonly phoneNumberId?: string;
  /** Present when the business number resolved, so the refusal belongs to a company. */
  readonly companyId?: string;
}

export type IgnoredEventReason =
  | 'status_update'
  | 'outbound_echo'
  | 'unrecognised_field'
  | 'unsupported_message_type';

export interface IgnoredProviderEvent {
  readonly reason: IgnoredEventReason;
  readonly detail: string;
  readonly providerMessageId?: string;
  /** Present when the business number resolved and the item carried customer content. */
  readonly companyId?: string;
  /** The authenticated business number the item arrived on, when it resolved. */
  readonly phoneNumberId?: string;
}

export interface NormalizedInbound {
  readonly message: InboundMessage;
  readonly number: WhatsAppBusinessNumber;
  readonly providerMessageId: string;
  /** `channel:address:deliveryId`, the deduplication key from the shared contracts. */
  readonly deliveryKey: string;
}

export interface NormalizationResult {
  readonly messages: readonly NormalizedInbound[];
  readonly problems: readonly NormalizationProblem[];
  readonly ignored: readonly IgnoredProviderEvent[];
}

export interface NormalizeOptions {
  readonly registry: WhatsAppNumberRegistry;
  readonly receivedAt: string;
  /** Result of the callback signature check; `false` must never reach normalisation. */
  readonly authenticated: boolean;
  readonly provider?: string;
}

const CONTRACT_DELIVERY_ID = /^[A-Za-z0-9_.:-]{6,200}$/;
const MAX_BODY_LENGTH = 8000;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Provider message ids become the delivery id. A provider id that would not satisfy the
 * contract's `deliveryId` pattern is mapped to a stable digest of itself, so
 * deduplication still holds and no delivery is dropped for its punctuation.
 */
export function toContractDeliveryId(providerMessageId: string): string {
  if (CONTRACT_DELIVERY_ID.test(providerMessageId)) return providerMessageId;
  return `wa-${sha256Hex(providerMessageId).slice(0, 48)}`;
}

function parseProviderTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  const text = asText(value);
  if (text === undefined || text === '') return undefined;
  if (/^[0-9]+$/.test(text)) return new Date(Number(text) * 1000).toISOString();
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

export function normalizeCallbackPayload(payload: unknown, options: NormalizeOptions): NormalizationResult {
  const messages: NormalizedInbound[] = [];
  const problems: NormalizationProblem[] = [];
  const ignored: IgnoredProviderEvent[] = [];
  const provider = options.provider ?? 'whatsapp_cloud_api';

  const root = asRecord(payload);
  if (asText(root.object) !== 'whatsapp_business_account') {
    return {
      messages,
      problems: [
        {
          reason: 'invalid_payload',
          detail: 'the callback is not a whatsapp_business_account payload',
        },
      ],
      ignored,
    };
  }

  const entries = asList(root.entry);
  if (entries.length === 0) {
    return {
      messages,
      problems: [{ reason: 'invalid_payload', detail: 'the callback carried no entry' }],
      ignored,
    };
  }

  for (const entryValue of entries) {
    const entry = asRecord(entryValue);
    for (const changeValue of asList(entry.changes)) {
      const change = asRecord(changeValue);
      const field = asText(change.field);
      const value = asRecord(change.value);

      if (field === 'smb_message_echoes') {
        ignored.push({ reason: 'outbound_echo', detail: 'business message echo, not a customer message' });
        continue;
      }
      if (field !== 'messages') {
        ignored.push({
          reason: 'unrecognised_field',
          detail: `unhandled change field ${String(field)}`,
        });
        continue;
      }

      const metadata = asRecord(value.metadata);
      const phoneNumberId = asText(metadata.phone_number_id);
      const number = phoneNumberId === undefined ? undefined : options.registry.resolve(phoneNumberId);

      for (const statusValue of asList(value.statuses)) {
        const status = asRecord(statusValue);
        ignored.push({
          reason: 'status_update',
          detail: `delivery receipt ${asText(status.status) ?? 'unknown'} for a message this service sent`,
          providerMessageId: asText(status.id),
          // A receipt is an authenticated item too. When the business number resolved, the
          // tenant and the number it belongs to travel with it, so anything recorded about the
          // item names the real scope instead of a placeholder.
          ...(number === undefined ? {} : { companyId: number.companyId }),
          ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
        });
      }

      // A status-only callback needs no business number mapping; a customer message does.
      const customerMessages = asList(value.messages);
      if (customerMessages.length === 0) continue;

      if (number === undefined) {
        problems.push({
          reason: 'unknown_number',
          detail: `no company is configured for business number ${String(phoneNumberId)}`,
          phoneNumberId,
        });
        continue;
      }

      for (const messageValue of customerMessages) {
        const rawMessage = asRecord(messageValue);
        const providerMessageId = asText(rawMessage.id);
        if (providerMessageId === undefined || providerMessageId === '') {
          problems.push({ reason: 'invalid_payload', detail: 'a message carried no provider id' });
          continue;
        }

        const messageType = asText(rawMessage.type);
        if (messageType !== undefined && messageType !== 'text') {
          ignored.push({
            reason: 'unsupported_message_type',
            detail: `message type ${messageType} has no text body this adapter can normalise`,
            providerMessageId,
            ...(number === undefined ? {} : { companyId: number.companyId }),
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }

        const senderNumber = asText(rawMessage.from);
        const from = senderNumber === undefined ? undefined : normalizePhoneNumber(senderNumber);
        if (from === undefined) {
          problems.push({
            reason: 'invalid_sender',
            detail: 'the message carried no usable sender number',
            providerMessageId,
            companyId: number.companyId,
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }

        const receivedAt =
          parseProviderTimestamp(rawMessage.timestamp) ?? parseProviderTimestamp(options.receivedAt);
        if (receivedAt === undefined) {
          problems.push({
            reason: 'invalid_timestamp',
            detail: 'the message carried no parseable timestamp',
            providerMessageId,
            companyId: number.companyId,
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }

        // The complete logical body, exactly as the provider sent it. A body is never trimmed
        // before it is measured or decided: whitespace is part of the candidate the platform
        // has to account for, and only the projection the guard admits is forwarded or stored.
        const body = asText(asRecord(rawMessage.text).body);
        if (body === undefined || body.trim() === '') {
          problems.push({
            reason: 'empty_text',
            detail: 'the message had no text to interpret',
            providerMessageId,
            companyId: number.companyId,
            // The business number resolved, so the refusal belongs to that number: a known
            // tenant's refusal is never audited against a placeholder endpoint.
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }
        if (body.length > MAX_BODY_LENGTH) {
          problems.push({
            reason: 'contract_violation',
            detail: `text longer than the contract's ${MAX_BODY_LENGTH} character limit`,
            providerMessageId,
            companyId: number.companyId,
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }

        const deliveryId = toContractDeliveryId(providerMessageId);
        const candidate = {
          contractVersion: CONTRACT_VERSION,
          // Scoped to the registered number that issued the provider id, so the same legitimate
          // id delivered to two of a company's numbers produces two messages rather than one
          // message that collides with itself.
          messageId: inboundMessageId(`whatsapp:${number.phoneNumberId}:${from}:${deliveryId}`),
          companyId: number.companyId,
          delivery: {
            channel: 'whatsapp' as const,
            deliveryId,
            receivedAt,
            provider,
            authenticated: options.authenticated,
            attempts: 1,
          },
          from: { channel: 'whatsapp' as const, address: from },
          contentType: 'text' as const,
          text: body,
        };

        const parsed = inboundMessageSchema.safeParse(candidate);
        if (!parsed.success) {
          problems.push({
            reason: 'contract_violation',
            detail: parsed.error.issues
              .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
              .join('; '),
            providerMessageId,
            companyId: number.companyId,
            ...(phoneNumberId === undefined ? {} : { phoneNumberId }),
          });
          continue;
        }

        const message = parsed.data;
        messages.push({
          message,
          number,
          providerMessageId,
          deliveryKey: deliveryKey(message),
        });
      }
    }
  }

  return { messages, problems, ignored };
}
