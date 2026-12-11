import type { ServerResponse } from 'node:http';

import { isCanonicalUuid } from '../identifiers.js';
import {
  CONVERSATION_ERROR_STATUS,
  type ConversationErrorCode,
  type ConversationErrorStatus,
} from '../outcomes.js';

/**
 * The closed public failure vocabulary of the Conversations wire layer.
 *
 * Everything a caller can learn from a failure is here and nowhere else: one
 * `{error:{code,requestId}}` body whose `code` comes from the shared status table in `outcomes.ts`,
 * and the response headers the contract fixes for every answer — `X-Request-Id` equal to the body's
 * `requestId`, and `Cache-Control: no-store`.
 *
 * The transport codes below are a closed subset on purpose. The pre-parser adapter can answer only
 * these three: it runs before any credential, path or DTO check exists, so a status it invented
 * would be a decision the ordering in the contract has not reached yet. Everything else is decided
 * later, by the layer that has authenticated the request.
 *
 * Nothing here reflects a caller's value. A wire refusal may name which *declared* field it refused
 * and why, both from fixed tables in this module, which is telemetry and audit vocabulary — never a
 * public field, and never anything the caller sent.
 */

/** The response header carrying the server-generated request UUID. */
export const CONVERSATION_REQUEST_ID_HEADER = 'X-Request-Id';

/** The cache directive every v1 answer carries, successes included. */
export const CONVERSATION_CACHE_CONTROL_HEADER = 'Cache-Control';
export const CONVERSATION_NO_STORE = 'no-store';

/** The one integer `Retry-After` a temporary answer carries, in seconds. */
export const CONVERSATION_TEMPORARY_RETRY_AFTER_SECONDS = 1;

/** The only codes the pre-parser adapter may answer with. */
export type ConversationTransportErrorCode =
  | 'payload_too_large'
  | 'invalid_request'
  | 'temporarily_unavailable';

/** The exact failure shape of the contract. */
export interface ConversationErrorEnvelope {
  readonly error: {
    readonly code: ConversationErrorCode;
    readonly requestId: string;
  };
}

/**
 * The one failure body, built from the shared table.
 *
 * The request id is required to be the canonical UUID this server generated: an envelope whose id
 * could be any string would be a place for caller-influenced text to reach a payload.
 */
export function conversationErrorEnvelope(
  code: ConversationErrorCode,
  requestId: string,
): ConversationErrorEnvelope {
  if (!isCanonicalUuid(requestId)) {
    throw new TypeError('a conversation error envelope needs the server-generated request id');
  }
  return { error: { code, requestId } };
}

export function conversationErrorBody(code: ConversationErrorCode, requestId: string): string {
  return JSON.stringify(conversationErrorEnvelope(code, requestId));
}

/** The request id and no-store headers, set as soon as a v1 route is recognised. */
export function applyConversationWireHeaders(response: ServerResponse, requestId: string): void {
  if (!isCanonicalUuid(requestId)) {
    throw new TypeError('a conversation response header needs the server-generated request id');
  }
  if (response.headersSent) return;
  response.setHeader(CONVERSATION_REQUEST_ID_HEADER, requestId);
  response.setHeader(CONVERSATION_CACHE_CONTROL_HEADER, CONVERSATION_NO_STORE);
}

/** Which declared field a wire parse refused, from the contract's own closed field names. */
export type ConversationWireField =
  | 'clientMessageId'
  | 'text'
  | 'challengeId'
  | 'submissionId'
  | 'code'
  | 'limit'
  | 'cursor';

/** Why a wire shape was refused. Bounded vocabulary; never carries a submitted value. */
export type ConversationWireRefusalReason =
  | 'body_not_empty'
  | 'body_missing'
  | 'body_not_object'
  | 'body_not_utf8'
  | 'body_invalid_json'
  | 'body_unknown_field'
  | 'body_missing_field'
  | 'field_not_string'
  | 'field_not_uuid'
  | 'field_blank'
  | 'field_too_long'
  | 'query_unknown_parameter'
  | 'query_repeated_parameter'
  | 'query_malformed'
  | 'query_limit_malformed'
  | 'query_cursor_malformed'
  | 'malformed_start_key'
  | 'media_type_unsupported'
  | 'content_encoding_unsupported';

/**
 * The only codes a wire shape refusal may answer with, so a status is never guessed.
 *
 * `payload_too_large` is the one size answer the shape stage owns: a body whose declared field decodes
 * to more than the contract allows is the size contract, not a malformed request, and the contract
 * answers it 413 — the same code the transport bound already uses.
 */
export type ConversationWireRefusalCode =
  | 'invalid_request'
  | 'invalid_cursor'
  | 'unsupported_media_type'
  | 'payload_too_large';

/**
 * One refused wire shape.
 *
 * A refusal is the same record the later ordered checks hand upward: `code` and `status` come from
 * the shared table, `reason` and `field` are internal telemetry, and the HTTP answer renders only
 * `code` plus the request id.
 */
export interface ConversationWireRefusal {
  readonly ok: false;
  readonly code: ConversationWireRefusalCode;
  readonly status: ConversationErrorStatus;
  readonly reason: ConversationWireRefusalReason;
  readonly field: ConversationWireField | null;
}

export function conversationWireRefusal(
  code: ConversationWireRefusalCode,
  reason: ConversationWireRefusalReason,
  field: ConversationWireField | null = null,
): ConversationWireRefusal {
  return { ok: false, code, status: CONVERSATION_ERROR_STATUS[code], reason, field };
}

/**
 * The transport refusal, answered by the pre-parser adapter itself.
 *
 * Every header the contract names is written here rather than by the caller, the connection is
 * closed because the body was not drained, and a 503 carries the integer `Retry-After` the contract
 * requires. The body is the ordinary envelope, so a 413 or a 503 is indistinguishable in shape from
 * any later application rejection.
 */
export function sendConversationTransportError(
  response: ServerResponse,
  code: ConversationTransportErrorCode,
  requestId: string,
): void {
  // Nothing more can be said to a caller that has gone, or to a response already answered.
  if (response.writableEnded || response.destroyed) return;
  // A write that fails because the peer disappeared must not become an unhandled 'error'.
  response.once('error', () => {});
  if (response.headersSent) {
    response.end();
    return;
  }
  const status = CONVERSATION_ERROR_STATUS[code];
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader(CONVERSATION_REQUEST_ID_HEADER, requestId);
  response.setHeader(CONVERSATION_CACHE_CONTROL_HEADER, CONVERSATION_NO_STORE);
  if (status === 503) {
    response.setHeader('retry-after', String(CONVERSATION_TEMPORARY_RETRY_AFTER_SECONDS));
  }
  // The body was not read, so the connection cannot be reused: closing it answers the caller
  // instead of draining bytes this layer will never buffer, and keeps a half-read request out of
  // the keep-alive pool.
  response.setHeader('connection', 'close');
  response.end(conversationErrorBody(code, requestId));
}
