import type { ChannelContentGuard } from '@teekirol/guardrails';
import type {
  Channel,
  Consent,
  GuardReasonCode,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
} from '@teekirol/shared-types';

import type { InboundIntakeConsumer } from '../intake.js';

/**
 * Ports for the email channel adapter.
 *
 * No inbound email provider is selected for the pilot, so the adapter is written against
 * these interfaces and a fixture provider. Replacing the fixture with a real provider is
 * a change of one implementation behind `EmailProviderPort` plus the callback route's
 * signature scheme; the normalisation, deduplication, threading and consent rules below
 * do not change.
 */

/** A provider callback exactly as the HTTP endpoint received it. */
export interface EmailCallbackRequest {
  /**
   * Header names are matched case-insensitively. A repeated header may arrive as an
   * array; the adapter joins it with a comma, as RFC 5322 allows.
   */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The bytes the provider signed, decoded as UTF-8. Never a re-serialised body. */
  readonly rawBody: string;
  /** When our endpoint accepted the request. */
  readonly receivedAt: string;
}

export type CallbackRejectionCode =
  | 'signature_missing'
  | 'signature_mismatch'
  | 'timestamp_missing'
  | 'timestamp_invalid'
  | 'timestamp_stale';

export type CallbackAuthentication =
  | { readonly kind: 'authenticated'; readonly signerId: string; readonly verifiedAt: string }
  | { readonly kind: 'rejected'; readonly code: CallbackRejectionCode; readonly detail: string };

/**
 * Verifies that a callback really came from the configured provider.
 *
 * `authenticate` must compare signatures in constant time and reject a timestamp outside
 * the replay window, so a captured callback cannot be replayed into a second delivery.
 */
export interface EmailCallbackAuthenticator {
  authenticate(request: EmailCallbackRequest, now: string): Promise<CallbackAuthentication>;
}

/**
 * The provider-neutral shape one inbound message is parsed into before it is normalised
 * into the shared `InboundMessage` contract. Provider payloads differ; this envelope is
 * what the rest of the adapter is allowed to rely on.
 */
export interface EmailInboundEnvelope {
  /** Provider identifier recorded on the delivery, e.g. `fixture-email`. */
  readonly provider: string;
  /** Provider message identity (an RFC 5322 Message-ID for real providers). */
  readonly providerMessageId: string;
  /** The company mailbox that received the message. */
  readonly recipient: string;
  /** The customer address, with any display name removed. */
  readonly sender: string;
  readonly subject: string;
  readonly text: string;
  /** RFC 3339 timestamp with an explicit offset. */
  readonly receivedAt: string;
  /** Provider retry counter, 1-based. Missing means first delivery. */
  readonly deliveryAttempt?: number;
  /** Message-ID this message replies to, kept as evidence only. */
  readonly inReplyTo?: string;
  /** Message-ID chain from the reply headers, kept as evidence only. */
  readonly references?: readonly string[];
  /**
   * Content types of attachments the provider reports. The bodies are never fetched; a
   * non-empty list is a scoped content refusal.
   */
  readonly attachments?: readonly string[];
  /**
   * Structured consent captured upstream. The adapter never infers consent from message
   * text: a sentence such as "text me on 04..." is interpreted by the AI service and
   * returned as a consent record, or it is not consent at all.
   */
  readonly consent?: Consent;
}

export type EmailInboundRejectionCode =
  | 'oversized_body'
  | 'unsupported_encoding'
  | 'malformed_body'
  | 'missing_field'
  | 'field_out_of_range'
  | 'unsafe_header'
  | 'address_not_email'
  | 'unknown_mailbox'
  | 'provider_mismatch';

export type EmailParseResult =
  | { readonly kind: 'parsed'; readonly envelope: EmailInboundEnvelope }
  | { readonly kind: 'invalid'; readonly code: EmailInboundRejectionCode; readonly detail: string };

/** Parses one provider callback into the canonical envelope. */
export interface EmailProviderPort {
  /** Provider identity recorded on every delivery this port produces. */
  readonly providerId: string;
  parseCallback(request: EmailCallbackRequest): EmailParseResult;
}

/** A company mailbox that accepts inbound email. Company scoping comes from here. */
export interface EmailMailbox {
  readonly mailboxId: string;
  readonly companyId: string;
  readonly address: string;
}

/**
 * Resolves the receiving address to the company that owns it. A callback for an address
 * that is not a configured mailbox is rejected rather than guessed at, because guessing
 * would attribute one company's message to another.
 */
export interface EmailMailboxRegistry {
  resolveMailbox(recipientAddress: string): Promise<EmailMailbox | null>;
}

/** One message we sent, as the provider identifies it. */
export interface EmailSentMessage {
  readonly companyId: string;
  readonly caseId: string;
  /** The shared `OutboundMessage.messageId` this reference belongs to. */
  readonly messageId: string;
  /** Provider Message-ID a follow-up reply threads under. */
  readonly providerMessageId: string;
  readonly subject: string;
  readonly recordedAt: string;
}

/**
 * Remembers which provider message our own outbound messages became.
 *
 * It has two jobs: it is the idempotency record for a repeated send of the same
 * outbound `messageId`, and it is the only source of a threading parent. A reference is
 * looked up by case, so a `In-Reply-To` header pointing at another case's message can
 * never be used to thread a reply into someone else's conversation.
 */
export interface EmailThreadStore {
  findSentMessage(companyId: string, caseId: string, messageId: string): Promise<EmailSentMessage | null>;
  recordSentMessage(message: EmailSentMessage): Promise<void>;
}

/** A provider-ready message. Header values are already validated and free of CR/LF. */
export interface EmailDispatch {
  readonly companyId: string;
  readonly caseId: string;
  /** The shared outbound `messageId`; also the provider idempotency key. */
  readonly messageId: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type EmailSendFailureReason = 'timeout' | 'transport' | 'unparsable_response';

export type EmailSendResult =
  | { readonly kind: 'sent'; readonly providerMessageId: string; readonly sentAt: string }
  | { readonly kind: 'rejected'; readonly code: string; readonly detail: string; readonly sentAt: string }
  | {
      readonly kind: 'unknown';
      readonly reason: EmailSendFailureReason;
      readonly detail: string;
      readonly sentAt: string;
    };

/**
 * Hands one message to the provider. `unknown` means the provider may have accepted it:
 * it is not a rejection and must not be retried without checking the idempotency key.
 */
export interface EmailDeliveryPort {
  send(dispatch: EmailDispatch): Promise<EmailSendResult>;
}

/** What the API layer and the composition root hand to `send`. */
export interface EmailOutboundCommand {
  readonly message: OutboundMessage;
  /** The channel the customer first contacted us on, from the case record. */
  readonly caseOriginChannel: Channel;
  /** Consent to reply on a channel other than the origin channel. */
  readonly consent?: Consent;
  /** The company mailbox the reply is sent from. */
  readonly from: EmailMailbox;
  /**
   * Subject for the reply. When omitted the stored subject of the parent message is
   * reused and prefixed, falling back to the adapter's default subject.
   */
  readonly subject?: string;
}

export type EmailOutboundBlockCode =
  | 'invalid_message'
  | 'not_email_channel'
  | 'company_mismatch'
  | 'consent_required'
  /**
   * The sending mailbox is not one this deployment's directory holds for this company.
   *
   * The command's `from` is a claim about identity; the mailbox registry is the authority. An
   * unregistered address, or a record presented for another mailbox or another company, sends
   * nothing.
   */
  | 'mailbox_not_authorised';

export type EmailThreadingOutcome =
  | { readonly mode: 'reply'; readonly inReplyTo: string; readonly references: readonly string[] }
  | { readonly mode: 'new_thread'; readonly ignoredReference?: string };

export type EmailOutboundResult =
  | {
      readonly kind: 'sent';
      readonly messageId: string;
      readonly providerMessageId: string;
      readonly sentAt: string;
      readonly threading: EmailThreadingOutcome;
    }
  | {
      /** The provider already accepted this outbound message; nothing was sent again. */
      readonly kind: 'duplicate';
      readonly messageId: string;
      readonly providerMessageId: string;
      readonly recordedAt: string;
    }
  | { readonly kind: 'blocked'; readonly code: EmailOutboundBlockCode; readonly detail: string }
  /** The platform refused this send; nothing reached the provider. */
  | { readonly kind: 'withheld'; readonly code: GuardReasonCode; readonly decisionId?: string }
  /** The exact intent exists but no dispatch attempt was won (unknown outcome: reconcile). */
  | { readonly kind: 'already_dispatched'; readonly decisionId: string; readonly intentId: string }
  /** No durable commit: do not send, report a retryable service failure. */
  | { readonly kind: 'guard_unavailable' }
  | {
      readonly kind: 'rejected';
      readonly code: string;
      readonly detail: string;
      readonly sentAt: string;
      readonly threading: EmailThreadingOutcome;
    }
  | {
      readonly kind: 'unknown';
      readonly reason: EmailSendFailureReason;
      readonly detail: string;
      readonly sentAt: string;
      readonly threading: EmailThreadingOutcome;
    };

/**
 * What the reply headers on an inbound message said. Evidence for the case layer only: a
 * Message-ID never associates a case, because that would let a stranger name their way into
 * someone else's conversation.
 */
export interface InboundThreadHints {
  /** Provider Message-ID this message replies to. Evidence only, never a case link. */
  readonly inReplyTo?: string;
  readonly references: readonly string[];
  /**
   * How many threading values were dropped, as a bounded count.
   *
   * The dropped values themselves are never returned. They are caller-supplied text — a
   * malformed header, or a well-formed identifier belonging to a domain this mailbox does not
   * thread — and carrying them into a handoff would present them as identifiers of this
   * conversation.
   */
  readonly rejectedCount: number;
}

export type EmailInboundResult =
  | {
      readonly kind: 'accepted';
      readonly message: InboundMessage;
      readonly mailboxId: string;
      readonly threading: InboundThreadHints;
      /** True when the body exceeded the shared contract limit and was cut. */
      readonly truncated: boolean;
      /**
       * True when this callback finished intake work a previous attempt left pending: the delivery
       * was already recorded, and the message is the one its checkpoint admitted.
       */
      readonly resumed?: boolean;
      /**
       * True when no durable consumer was wired, so the admitted message was never handed on: the
       * intake is still pending in the checkpoint and the caller must not acknowledge it as
       * delivered. The route asks the provider to retry, and the retry reports the same message.
       */
      readonly pendingConsumer?: boolean;
    }
  | {
      readonly kind: 'duplicate';
      readonly deliveryKey: string;
      readonly messageId: string;
      readonly firstReceivedAt: string;
    }
  | { readonly kind: 'unauthenticated'; readonly code: CallbackRejectionCode; readonly detail: string }
  | { readonly kind: 'invalid'; readonly code: EmailInboundRejectionCode; readonly detail: string }
  /** A durable, scoped platform refusal: acknowledge the provider, process nothing. */
  | { readonly kind: 'guard_refused'; readonly code: GuardReasonCode; readonly decisionId?: string }
  /** No durable commit: answer 503 and let the provider retry the same callback. */
  | { readonly kind: 'guard_unavailable' };

/** The single method the callback route depends on. */
export interface EmailInboundHandler {
  receive(request: EmailCallbackRequest): Promise<EmailInboundResult>;
}

/** Everything the adapter needs. Every dependency is a port except the clock. */
export interface EmailChannelAdapterDependencies {
  readonly authenticator: EmailCallbackAuthenticator;
  readonly provider: EmailProviderPort;
  readonly mailboxes: EmailMailboxRegistry;
  /** Inbound deduplication. Backed by the database in production. */
  readonly deliveries: InboundDeliveryRepository;
  /**
   * The durable consumer of an admitted message.
   *
   * The adapter records a delivery's intake as finished only after this port commits the message,
   * and the commit is idempotent for the message identity so a crash between the two is resumed
   * without a second downstream effect. Without one, no intake is completed: the checkpoint stays
   * pending and a repeat callback returns the same admitted message instead of a bare duplicate.
   */
  readonly consumer?: InboundIntakeConsumer;
  readonly threads: EmailThreadStore;
  readonly delivery: EmailDeliveryPort;
  /**
   * The platform content guard. It is required for enforcement: an adapter constructed
   * without one refuses every inbound callback and every send rather than delivering
   * unchecked content.
   */
  readonly guard?: ChannelContentGuard;
  /** RFC 3339 clock. Injected so tests and replays are deterministic. */
  readonly now?: () => string;
  /**
   * Domains this deployment sends its own mail from, besides the receiving mailbox's own.
   *
   * A threading Message-ID is retained only when it belongs to one of these domains: anything
   * else is a caller's reference to someone else's mail system, not evidence about this
   * conversation, so it is dropped and counted.
   */
  readonly threadingDomains?: readonly string[];
  /** Callback bodies larger than this are rejected before parsing. Default 262144. */
  readonly maxBodyBytes?: number;
  /** Subject used when a reply starts a new thread. */
  readonly defaultSubject?: string;
  /** Maximum Message-IDs kept in a `References` header. Default 10. */
  readonly maxReferences?: number;
}
