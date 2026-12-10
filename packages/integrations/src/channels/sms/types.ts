import type {
  AuthenticatedActor,
  Consent,
  GuardReasonCode,
  HandoffReason,
  InboundMessage,
  OutboundMessage,
  ResolutionClaim,
} from '@teekirol/shared-types';

/**
 * Provider-neutral types for the SMS channel.
 *
 * Nothing in this file names a vendor. A vendor adapter (`SmsProviderAdapter`) does the
 * three vendor-specific things — authenticate a callback, read its payload, describe its
 * send call — and every decision that carries product meaning (identity, consent,
 * duplicate delivery, what a reply may claim) is made here, once, for all providers.
 */

/** Identity assurance levels, taken from assignment A's actor contract. */
export type SmsIdentityAssurance = AuthenticatedActor['identityAssurance'];

/** E.164 with a leading `+`: at least 8 digits, at most 15. */
export const SMS_ADDRESS_PATTERN = /^\+[1-9][0-9]{6,14}$/;

export function isSmsAddress(value: string): boolean {
  return SMS_ADDRESS_PATTERN.test(value);
}

/**
 * A company's provisioned SMS endpoint: the number a customer texts us on.
 *
 * The endpoint is the only source of `companyId` for an inbound callback. A message is
 * never attributed to a company by the sender's number, and never by a claim inside the
 * provider payload.
 */
export interface SmsEndpoint {
  readonly endpointId: string;
  readonly companyId: string;
  /** Our number, E.164. Callbacks addressed to another number are rejected. */
  readonly address: string;
  readonly providerId: string;
  /** Which signing secret authenticates this endpoint's callbacks. Never the secret. */
  readonly secretId: string;
  readonly label?: string;
}

/**
 * A callback as the HTTP layer received it, before anything is parsed or trusted.
 *
 * `rawBody` must be the exact text of the request body: the provider signature covers
 * those bytes, so a re-serialised body would not verify.
 */
export interface SmsCallbackEnvelope {
  readonly endpointId: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly rawBody: string;
  readonly receivedAt: string;
}

/** One message delivery as the provider reports it, still unnormalised. */
export interface SmsProviderMessage {
  readonly kind: 'message';
  readonly providerMessageId: string;
  /** Customer number, E.164. */
  readonly from: string;
  /** Our number, E.164. Must match the endpoint the callback arrived on. */
  readonly to: string;
  readonly text: string;
  readonly sentAt: string;
  readonly contentType: 'text' | 'audio_transcript' | 'attachment' | 'system';
  /** Delivery attempt reported by the provider; 1 for a first delivery. */
  readonly attempt: number;
  readonly segments: number;
}

/** A delivery receipt for a message we sent, used to settle a queued SMS. */
export interface SmsProviderReceipt {
  readonly kind: 'receipt';
  readonly providerMessageId: string;
  readonly status: 'delivered' | 'failed' | 'unknown';
  readonly observedAt: string;
  readonly detail?: string;
}

export type SmsProviderDelivery =
  | SmsProviderMessage
  | SmsProviderReceipt
  | { readonly kind: 'unsupported'; readonly reason: string };

/** The provider call that sends one reply. */
export interface SmsSendPlan {
  readonly to: string;
  readonly from: string;
  readonly text: string;
  /**
   * Outbound message id. Sent as the provider's idempotency key so a retried send of the
   * same reply cannot deliver two SMS; the provider adapter decides how to express it.
   */
  readonly idempotencyKey: string;
  readonly templateId?: string;
  readonly segments: number;
}

export interface SmsProviderSendRequest {
  readonly providerId: string;
  readonly idempotencyKey: string;
  readonly body: string;
}

/** What the transport observed. `status` is the HTTP status when a response arrived. */
export interface SmsProviderSendResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly observedAt: string;
}

/**
 * The result of a send attempt.
 *
 * `unknown` means the request may have been accepted: it is neither a delivery nor a
 * failure, and the same outbound message must be reconciled before any resend, which is
 * why the outbound message is reported as `queued` in that case.
 */
export type SmsSendOutcome =
  | { readonly kind: 'sent'; readonly providerMessageId: string; readonly segments: number; readonly acceptedAt: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'unknown'; readonly reason: 'timeout' | 'transport' | 'unparsable_response' };

/** How a provider signs its callbacks. Consumed by `authenticateSmsCallback`. */
export interface SmsSignatureScheme {
  readonly algorithm: 'hmac-sha256';
  readonly encoding: 'hex' | 'base64';
  /** Header names, matched case-insensitively. */
  readonly headers: {
    readonly signature: string;
    readonly timestamp: string;
    readonly nonce: string;
    readonly version?: string;
  };
  /** Value a version header must carry, when the provider sends one. */
  readonly requiredVersion?: string;
  /** Older or newer timestamps are refused, which bounds a captured callback's life. */
  readonly maxSkewSeconds: number;
  /** The exact string the provider signs, given the raw body and headers. */
  readonly signedPayload: (input: {
    readonly rawBody: string;
    readonly timestamp: string;
    readonly nonce: string;
  }) => string;
}

/**
 * The vendor boundary. An implementation knows one provider's wire format and nothing
 * about cases, identity or consent.
 */
export interface SmsProviderAdapter {
  readonly providerId: string;
  readonly signature: SmsSignatureScheme;
  parseDelivery(payload: unknown): SmsProviderDelivery;
  planSend(plan: SmsSendPlan): SmsProviderSendRequest;
  interpretSendResponse(response: SmsProviderSendResponse): SmsSendOutcome;
}

/**
 * Why a reply may not be sent.
 *
 * Every one of these is a refusal to send, not a reason to send something weaker: the
 * customer gets nothing rather than a reply that overstates what is known.
 */
export type SmsOutboundBlock =
  | {
      readonly reason: 'identity_insufficient';
      readonly detail: string;
      readonly claimKind: ResolutionClaim['kind'];
    }
  | { readonly reason: 'consent_required'; readonly detail: string; readonly purpose: SmsConsentPurpose }
  | { readonly reason: 'consent_withheld'; readonly detail: string }
  | { readonly reason: 'recipient_outside_conversation'; readonly detail: string }
  | { readonly reason: 'recipient_not_sms_address'; readonly detail: string }
  | { readonly reason: 'recipient_is_endpoint'; readonly detail: string }
  | { readonly reason: 'empty_body'; readonly detail: string }
  | { readonly reason: 'body_too_long'; readonly detail: string; readonly segments: number; readonly limit: number }
  /** The platform refused the exact text, or the rendering changed after it was measured. */
  | { readonly reason: 'content_refused'; readonly detail: string; readonly code: GuardReasonCode }
  /** The durable intent exists but this attempt did not win the one local dispatch claim. */
  | { readonly reason: 'dispatch_not_won'; readonly detail: string };

/** Consent purposes an SMS reply can be sent for. */
export const smsConsentPurposes = ['transactional_reply', 'sms_confirmation', 'channel_switch', 'marketing'] as const;

export type SmsConsentPurpose = (typeof smsConsentPurposes)[number];

/**
 * What the conversation layer asks the channel to send.
 *
 * `identity` is the assurance the conversation established for this customer; the channel
 * refuses an account-specific claim on anything less than an established identity, so a
 * reply can never be authorised by the phone number alone.
 */
export type SmsReplyInstruction =
  | {
      readonly kind: 'reply';
      /** The case the reply belongs to; the conversation layer knows it, the channel does not. */
      readonly caseId: string;
      readonly content: { readonly kind: 'text' | 'template' | 'readback'; readonly text: string; readonly templateId?: string };
      readonly resolutionClaim: ResolutionClaim;
      readonly identity: SmsReplyIdentity;
      readonly purpose: SmsConsentPurpose;
      /** Consent captured in the conversation, required for anything beyond a plain reply. */
      readonly consent?: Consent;
      /** Defaults to the address that sent the inbound message. */
      readonly recipient?: string;
      readonly inReplyToMessageId?: string;
    }
  | { readonly kind: 'no_reply'; readonly reason: string }
  | { readonly kind: 'handoff'; readonly reason: HandoffReason; readonly summary: string };

export interface SmsReplyIdentity {
  readonly assurance: SmsIdentityAssurance;
  readonly verificationId?: string;
}

/** The accepted inbound turn handed to the conversation layer, after deduplication. */
export interface SmsInboundTurn {
  readonly message: InboundMessage;
  readonly endpoint: SmsEndpoint;
  readonly deliveryKey: string;
  readonly acceptedAt: string;
}

export interface SmsReceiptNotice {
  readonly endpoint: SmsEndpoint;
  readonly providerMessageId: string;
  readonly status: SmsProviderReceipt['status'];
  readonly observedAt: string;
  readonly detail?: string;
}

/** Reasons a callback is refused. Each maps to one HTTP status in `ack.ts`. */
export type SmsRejectionReason =
  | 'oversized_callback'
  | 'unknown_endpoint'
  | 'missing_signature'
  | 'unknown_secret'
  | 'signature_mismatch'
  | 'stale_timestamp'
  | 'unsupported_signature_version'
  | 'replayed_delivery'
  | 'malformed_payload'
  | 'unsupported_payload'
  | 'endpoint_address_mismatch'
  | 'invalid_sender_address'
  | 'empty_message_body';

export interface SmsRejection {
  readonly kind: 'rejected';
  readonly reason: SmsRejectionReason;
  readonly detail: string;
}

/**
 * Everything one callback can produce.
 *
 * `duplicate` carries the first receipt time so the caller can audit the repeat without
 * writing a second case event; `blocked` records a reply the channel refused to send.
 */
export type SmsCallbackResult =
  | {
      readonly kind: 'replied';
      readonly inbound: InboundMessage;
      readonly outbound: OutboundMessage;
      readonly providerMessageId: string;
    }
  | {
      readonly kind: 'reply_failed';
      readonly inbound: InboundMessage;
      readonly outbound: OutboundMessage;
      readonly failure: { readonly reason: string; readonly retryable: boolean };
    }
  | {
      readonly kind: 'reply_unknown';
      readonly inbound: InboundMessage;
      readonly outbound: OutboundMessage;
      readonly reason: 'timeout' | 'transport' | 'unparsable_response';
    }
  | { readonly kind: 'duplicate'; readonly inbound: InboundMessage; readonly firstReceivedAt: string }
  | { readonly kind: 'no_reply'; readonly inbound: InboundMessage; readonly reason: string }
  | { readonly kind: 'blocked'; readonly inbound: InboundMessage; readonly block: SmsOutboundBlock }
  | { readonly kind: 'handoff'; readonly inbound: InboundMessage; readonly reason: HandoffReason; readonly summary: string }
  | { readonly kind: 'receipt_recorded'; readonly notice: SmsReceiptNotice }
  | {
      /**
       * A durable platform refusal: the provider is acknowledged and nothing is processed.
       *
       * Content-free by construction. The delivery identity and the typed code are everything a
       * caller needs to record and acknowledge the refusal, so this outcome never carries the
       * rejected message: a refusal that echoed the body would be the leak the refusal exists
       * to prevent.
       */
      readonly kind: 'guard_blocked';
      readonly delivery: {
        readonly channel: 'sms';
        readonly deliveryId: string;
        readonly receivedAt: string;
      };
      readonly code: GuardReasonCode;
      readonly decisionId?: string;
    }
  | { readonly kind: 'guard_unavailable' }
  | {
      /**
       * No durable outcome was committed: the provider must retry the same callback.
       *
       * The reason is a bounded code, never a sentence from the layer that failed. A retry
       * resumes the same delivery: the intake is still pending, the downstream port is
       * idempotent for the same delivery key, and the reply keeps its single dispatch attempt.
       */
      readonly kind: 'retry';
      readonly reason:
        | 'conversation_unavailable'
        | 'intake_unavailable'
        | 'refusal_unavailable'
        | 'handoff_unavailable';
    }
  | SmsRejection;
