/**
 * The typed outcome vocabulary the Conversations services and their HTTP surface share.
 *
 * The status table below is the spec's error contract in one place: a service returns a named
 * code, and the HTTP layer that mounts v1 renders `{error:{code,requestId}}` from the code and the
 * table without deciding statuses of its own. Only bounded, non-sensitive reasons travel with a
 * failure; no submitted value, no foreign identifier and no credential material is ever carried on
 * one.
 *
 * The whole documented set is declared here so every service reuses these names instead of
 * inventing near-duplicates.
 */

export const CONVERSATION_ERROR_STATUS = {
  invalid_request: 400,
  invalid_cursor: 400,
  invalid_credential: 401,
  insufficient_scope: 403,
  verification_required: 403,
  not_found: 404,
  message_conflict: 409,
  intake_not_committed: 409,
  replay_unavailable: 409,
  turn_pending: 409,
  verification_unavailable: 409,
  handoff_closed: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  content_refused: 422,
  rate_limited: 429,
  temporarily_unavailable: 503,
} as const;

export type ConversationErrorCode = keyof typeof CONVERSATION_ERROR_STATUS;

export type ConversationErrorStatus = (typeof CONVERSATION_ERROR_STATUS)[ConversationErrorCode];

/**
 * The bounded internal reasons a service may attach to a failure.
 *
 * A reason is telemetry and audit vocabulary, never a public field: it distinguishes which
 * check refused so a test can assert the check, and the HTTP adapter drops it.
 */
export type ConversationFailureReason =
  | 'malformed_authorization'
  | 'duplicate_authorization'
  | 'unknown_kid'
  | 'secret_mismatch'
  | 'kid_expired'
  | 'kid_revoked'
  | 'principal_retired'
  | 'principal_binding_mismatch'
  | 'credential_scope_unknown'
  | 'missing_scope'
  | 'malformed_subject'
  | 'malformed_start_key'
  | 'malformed_conversation_id'
  | 'malformed_client_message_id'
  | 'malformed_challenge_alias'
  | 'malformed_submission_id'
  | 'malformed_proof'
  | 'retired_start_key'
  | 'subject_alias_conflict'
  | 'conversation_binding_mismatch'
  | 'conversation_not_found'
  | 'text_too_large'
  | 'turn_occupied'
  | 'retention_pending'
  | 'text_conflict'
  | 'witness_unavailable'
  | 'intake_not_committed'
  | 'content_refused'
  | 'guard_unavailable'
  | 'challenge_unavailable'
  | 'challenge_expired'
  | 'challenge_settled'
  | 'submission_spent'
  | 'verification_pending'
  | 'provider_unavailable'
  | 'completion_unavailable'
  | 'serialization_conflict'
  | 'persistence_unavailable'
  /* The attached-case read vocabulary: cursor refusals and unproven case authority. */
  | 'malformed_cursor'
  | 'cursor_expired'
  | 'cursor_mismatch'
  | 'case_unproven'
  | 'case_read_unauthorized'
  | 'transcript_unavailable'
  | 'revision_drift'
  /* The handoff request vocabulary: the case's one transfer already ended. */
  | 'handoff_closed'
  /* The wire layer's own bounded reasons: which ordered check refused, never what it read. */
  | 'rate_limited'
  | 'wire_shape_refused'
  | 'wire_media_refused'
  | 'wire_body_too_large'
  | 'wire_query_refused';

export interface ConversationFailure {
  readonly ok: false;
  readonly code: ConversationErrorCode;
  readonly status: ConversationErrorStatus;
  readonly reason: ConversationFailureReason;
  /** Present only on 429 and 503, as integer seconds. */
  readonly retryAfterSeconds?: number;
}

export interface ConversationFailureOptions {
  readonly retryAfterSeconds?: number;
}

/** A failure outcome, with the status taken from the one table above. */
export function conversationFailure(
  code: ConversationErrorCode,
  reason: ConversationFailureReason,
  options: ConversationFailureOptions = {},
): ConversationFailure {
  const status = CONVERSATION_ERROR_STATUS[code];
  const retryAfterSeconds = options.retryAfterSeconds;
  if (retryAfterSeconds === undefined) return { ok: false, code, status, reason };
  return { ok: false, code, status, reason, retryAfterSeconds };
}

export function isConversationFailure(value: unknown): value is ConversationFailure {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

/**
 * The public base path of the versioned surface.
 *
 * `Location` is built from this constant and the public conversation id only, so a later route
 * mount and the start receipt cannot disagree about the resource it names.
 */
export const CONVERSATION_API_PATH = '/v1/conversations';

export function conversationLocation(
  conversationId: string,
  basePath: string = CONVERSATION_API_PATH,
): string {
  return `${basePath}/${conversationId}`;
}

/**
 * Timestamps are UTC RFC 3339 with milliseconds.
 *
 * The instant is normalised to whole milliseconds before formatting, so a value that arrived
 * from a driver with sub-millisecond precision cannot produce a representation PostgreSQL would
 * store differently from the one the caller was told.
 */
export function utcIso(value: Date): string {
  const millis = value.getTime();
  if (!Number.isFinite(millis)) throw new TypeError('a valid instant is required for a timestamp');
  return new Date(Math.floor(millis)).toISOString();
}
