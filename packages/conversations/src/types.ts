/**
 * Public wire types for the Teekirol Conversations HTTP API, version 1.
 *
 * Identifiers supplied to the API (conversation, start key, client message,
 * proof submission and challenge) are canonical lowercase UUIDv4 strings, and
 * the credential kid is a canonical lowercase UUID. Server-generated message IDs
 * and request IDs are UUIDs without a version or case constraint: either hex
 * case is accepted and the exact characters are returned, never normalized.
 * Page message text is any string, including an empty one. Timestamps are UTC
 * RFC 3339 strings with milliseconds.
 *
 * Response objects may gain optional fields in a compatible release. The
 * client accepts and ignores them, so these types list only the approved
 * fields; every status and enum union below is closed.
 */

/** Operation identifiers, matching the published OpenAPI operationIds. */
export type ConversationOperationId =
  | 'startConversation'
  | 'sendMessage'
  | 'retryMessage'
  | 'getConversation'
  | 'listMessages'
  | 'submitVerification'
  | 'retryVerification'
  | 'requestHandoff';

/** Case attachment and read authorization reported for the caller. */
export type ConversationAccess = 'empty' | 'locked' | 'verified';

/** Committed verification state for the caller's own conversation. */
export type VerificationState =
  | 'none'
  | 'issuing'
  | 'answerable'
  | 'checking'
  | 'verified'
  | 'locked'
  | 'expired'
  | 'unavailable';

/** Durable message direction and trusted sender provenance. */
export type MessageRole = 'customer' | 'assistant' | 'adviser';

/** Public proof verdict. */
export type VerificationOutcome = 'verified' | 'mismatched' | 'locked' | 'expired';

/** Public adviser request status. */
export type HandoffStatus = 'requested' | 'accepted' | 'in_progress' | 'completed' | 'cancelled';

/** Receipt status; a receipt acknowledges durable admission only. */
export type ReceiptStatus = 'accepted';

/** Successful result of `startConversation`. */
export interface ConversationStart {
  conversationId: string;
  createdAt: string;
}

/** Result of `sendMessage` and `retryMessage`. */
export interface MessageReceipt {
  conversationId: string;
  clientMessageId: string;
  messageId: string;
  acceptedAt: string;
  status: ReceiptStatus;
}

/** Answerable challenge exposed by `getConversation`. */
export interface Challenge {
  challengeId: string;
  expiresAt: string;
}

/** Latest adviser request status exposed by `getConversation`. */
export interface ConversationHandoff {
  status: HandoffStatus;
}

/** Result of `getConversation`. */
export interface ConversationState {
  conversationId: string;
  createdAt: string;
  access: ConversationAccess;
  verificationState: VerificationState;
  challenge: Challenge | null;
  retrySubmissionId: string | null;
  handoff: ConversationHandoff | null;
}

/** One message in a `listMessages` page. */
export interface ConversationMessage {
  messageId: string;
  role: MessageRole;
  createdAt: string;
  text: string;
}

/** Result of `listMessages`. */
export interface MessagePage {
  messages: ConversationMessage[];
  nextCursor: string | null;
}

/** Result of `submitVerification` and `retryVerification`. */
export interface VerificationResult {
  outcome: VerificationOutcome;
}

/** Result of `requestHandoff`. */
export interface HandoffResult {
  status: HandoffStatus;
}

/** Named arguments for `startConversation`; the idempotency key is sent as `Idempotency-Key`. */
export interface StartConversationInput {
  idempotencyKey: string;
  signal?: AbortSignal;
}

/** Named arguments for `sendMessage`. */
export interface SendMessageInput {
  conversationId: string;
  clientMessageId: string;
  text: string;
  signal?: AbortSignal;
}

/** Named arguments for `retryMessage`; the retry carries no body. */
export interface RetryMessageInput {
  conversationId: string;
  clientMessageId: string;
  signal?: AbortSignal;
}

/** Named arguments for `getConversation`. */
export interface GetConversationInput {
  conversationId: string;
  signal?: AbortSignal;
}

/** Named arguments for `listMessages`. */
export interface ListMessagesInput {
  conversationId: string;
  /** Decimal integer 1-100; the server default of 50 applies when omitted. */
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
}

/** Named arguments for `submitVerification`. */
export interface SubmitVerificationInput {
  conversationId: string;
  challengeId: string;
  submissionId: string;
  code: string;
  signal?: AbortSignal;
}

/** Named arguments for `retryVerification`; the retry carries no body. */
export interface RetryVerificationInput {
  conversationId: string;
  challengeId: string;
  submissionId: string;
  signal?: AbortSignal;
}

/** Named arguments for `requestHandoff`. */
export interface RequestHandoffInput {
  conversationId: string;
  signal?: AbortSignal;
}

/** Minimal Fetch signature the client depends on. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Constructor options for `ConversationsClient`. */
export interface ConversationsClientOptions {
  /** Origin only: HTTPS, or HTTP on an explicit localhost loopback address. */
  baseUrl: string;
  /** `tkc_<kid>.<secret>`; never logged and never sent anywhere but this origin. */
  token: string;
  /** Stable partner-side pseudonym, 16-96 characters matching `[A-Za-z0-9_-]+`. */
  subject: string;
  /** Fetch implementation; defaults to the runtime's global `fetch`. */
  fetch?: FetchLike;
}
