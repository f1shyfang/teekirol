/**
 * `@teekirol/conversations` — standalone ESM Fetch client for the Teekirol
 * Conversations HTTP API, version 1.
 *
 * ```ts
 * const client = new ConversationsClient({
 *   baseUrl: 'https://partner.example',
 *   token: process.env.TEEKIROL_TOKEN,
 *   subject: process.env.TEEKIROL_SUBJECT,
 * });
 * const started = await client.startConversation({ idempotencyKey });
 * ```
 */

export { ConversationsClient } from './client.js';
export {
  ConversationsAbortError,
  ConversationsError,
  ConversationsInputError,
  ConversationsNetworkError,
  ConversationsResponseError,
} from './errors.js';
export type { ClientErrorCode, ConversationsErrorCode, WireErrorCode } from './errors.js';
export {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  MAX_MESSAGE_TEXT_UTF16_UNITS,
  MAX_VERIFICATION_CODE_UTF16_UNITS,
} from './validation.js';
export type {
  Challenge,
  ConversationAccess,
  ConversationHandoff,
  ConversationMessage,
  ConversationOperationId,
  ConversationStart,
  ConversationState,
  ConversationsClientOptions,
  FetchLike,
  GetConversationInput,
  HandoffResult,
  HandoffStatus,
  ListMessagesInput,
  MessagePage,
  MessageReceipt,
  MessageRole,
  ReceiptStatus,
  RequestHandoffInput,
  RetryMessageInput,
  RetryVerificationInput,
  SendMessageInput,
  StartConversationInput,
  SubmitVerificationInput,
  VerificationOutcome,
  VerificationResult,
  VerificationState,
} from './types.js';
