import { inboundMessageSchema, type Consent, type InboundMessage } from '@teekirol/shared-types';

import { consentFromKeyword, interpretSmsConsentKeyword } from './consent.js';
import { isSmsAddress } from './types.js';
import type { SmsEndpoint, SmsProviderMessage, SmsRejection } from './types.js';

/**
 * Normalisation from a provider payload to assignment A's `inbound-message` contract.
 *
 * What this function refuses to do matters as much as what it does:
 *
 * - it never sets `caseId` or `senderActorId`. The sender's number is contact evidence,
 *   not identity, so the message arrives without a case link and the conversation layer
 *   establishes identity before associating one. A provider payload field claiming a case
 *   is ignored, because the provider cannot know our cases;
 * - it never guesses the company from the sender's number. The company comes from the
 *   provisioned endpoint the callback arrived on;
 * - it never treats a delivery retry as a new message: the provider delivery id is carried
 *   through unchanged so the ledger can deduplicate it.
 */

export function parseSmsBody(rawBody: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawBody) as unknown };
  } catch {
    return { ok: false };
  }
}

export interface SmsNormalisationInput {
  readonly delivery: SmsProviderMessage;
  readonly endpoint: SmsEndpoint;
  readonly messageId: string;
  /** The adapter's receipt time, which is what the delivery record and the audit use. */
  readonly receivedAt: string;
  /**
   * The exact text the platform guard admitted, when the caller has already decided the
   * delivery. It is used verbatim: the message must carry the projection the decision covers,
   * so normalisation never trims it a second time.
   */
  readonly admittedText?: string;
  /**
   * The consent status the intake decision recorded for this delivery.
   *
   * A retry resumes the declaration the first attempt was admitted under instead of reading the
   * keyword out of its own copy of the body. Absent means the admission recorded none, and the
   * ordinary interpretation applies.
   */
  readonly admittedConsentStatus?: Consent['status'];
}

export type SmsNormalisationResult =
  | { readonly kind: 'normalised'; readonly message: InboundMessage }
  | { readonly kind: 'rejected'; readonly rejection: SmsRejection };

const MAX_TEXT_LENGTH = 8000;

export function normalizeSmsInbound(input: SmsNormalisationInput): SmsNormalisationResult {
  const { delivery, endpoint } = input;

  if (!isSmsAddress(delivery.from)) {
    return {
      kind: 'rejected',
      rejection: {
        kind: 'rejected',
        reason: 'invalid_sender_address',
        detail: `the sender ${JSON.stringify(delivery.from)} is not an E.164 number`,
      },
    };
  }
  if (delivery.to !== endpoint.address) {
    return {
      kind: 'rejected',
      rejection: {
        kind: 'rejected',
        reason: 'endpoint_address_mismatch',
        detail: `the callback for ${endpoint.endpointId} is addressed to ${JSON.stringify(delivery.to)}`,
      },
    };
  }
  const text = input.admittedText ?? delivery.text.trim();
  if (text.length === 0) {
    return {
      kind: 'rejected',
      rejection: {
        kind: 'rejected',
        reason: 'empty_message_body',
        detail: 'the provider delivered a message with no text; nothing can be interpreted',
      },
    };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return {
      kind: 'rejected',
      rejection: {
        kind: 'rejected',
        reason: 'unsupported_payload',
        detail: `the message body is ${text.length} characters, above the ${MAX_TEXT_LENGTH} the contract accepts`,
      },
    };
  }

  const declared = consentFromKeyword(interpretSmsConsentKeyword(text), input.receivedAt);
  const consent =
    input.admittedConsentStatus === undefined
      ? declared
      : { ...declared, status: input.admittedConsentStatus };
  const candidate = {
    contractVersion: '1.0' as const,
    messageId: input.messageId,
    companyId: endpoint.companyId,
    delivery: {
      channel: 'sms' as const,
      deliveryId: delivery.providerMessageId,
      receivedAt: input.receivedAt,
      provider: endpoint.providerId,
      authenticated: true,
      attempts: Math.max(1, delivery.attempt),
    },
    from: { channel: 'sms' as const, address: delivery.from },
    contentType: delivery.contentType,
    text,
    consent,
  };

  const parsed = inboundMessageSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      kind: 'rejected',
      rejection: {
        kind: 'rejected',
        reason: 'unsupported_payload',
        detail: `the normalised message does not satisfy the v1 inbound-message contract: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      },
    };
  }
  return { kind: 'normalised', message: parsed.data };
}
