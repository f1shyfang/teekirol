import type { ConversationOperationId } from './types.js';

/** Failure codes the server may return in an error envelope. */
export type WireErrorCode =
  | 'invalid_request'
  | 'invalid_cursor'
  | 'invalid_credential'
  | 'insufficient_scope'
  | 'verification_required'
  | 'not_found'
  | 'message_conflict'
  | 'intake_not_committed'
  | 'replay_unavailable'
  | 'verification_unavailable'
  | 'handoff_closed'
  | 'turn_pending'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'content_refused'
  | 'rate_limited'
  | 'temporarily_unavailable';

/** Failures the client reports without a server verdict. */
export type ClientErrorCode = 'invalid_input' | 'aborted' | 'network_error' | 'invalid_response';

/** Every code a `ConversationsError` can carry. */
export type ConversationsErrorCode = WireErrorCode | ClientErrorCode;

interface ConversationsErrorInit {
  status?: number;
  code?: ConversationsErrorCode;
  requestId?: string | null;
  retryAfterSeconds?: number | null;
  commitUnknown?: boolean;
  operation?: ConversationOperationId | undefined;
}

/**
 * Typed failure for every Conversations operation.
 *
 * `status` is the HTTP status, or `0` when no response was received. `code` is
 * the server error code, or a client code for input, transport and contract
 * failures. `commitUnknown` is true only when a dispatched write may have been
 * committed, so a caller can decide whether the documented idempotent retry is
 * appropriate. Messages never contain the bearer token, message text or proof.
 */
export class ConversationsError extends Error {
  readonly status: number;
  readonly code: ConversationsErrorCode;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly commitUnknown: boolean;
  readonly operation: ConversationOperationId | undefined;

  constructor(message: string, init: ConversationsErrorInit = {}) {
    super(message);
    this.name = 'ConversationsError';
    this.status = init.status ?? 0;
    this.code = init.code ?? 'invalid_request';
    this.requestId = init.requestId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
    this.commitUnknown = init.commitUnknown ?? false;
    this.operation = init.operation;
  }
}

/** Arguments failed local validation, so no request was sent. */
export class ConversationsInputError extends ConversationsError {
  constructor(message: string, operation?: ConversationOperationId) {
    super(message, { status: 0, code: 'invalid_input', operation });
    this.name = 'ConversationsInputError';
  }
}

/** The caller's `AbortSignal` ended the call. */
export class ConversationsAbortError extends ConversationsError {
  constructor(message: string, init: { commitUnknown: boolean; operation?: ConversationOperationId }) {
    super(message, { status: 0, code: 'aborted', commitUnknown: init.commitUnknown, operation: init.operation });
    this.name = 'ConversationsAbortError';
  }
}

/** No response arrived, for example a refused redirect or a closed connection. */
export class ConversationsNetworkError extends ConversationsError {
  constructor(message: string, init: { commitUnknown: boolean; operation?: ConversationOperationId }) {
    super(message, { status: 0, code: 'network_error', commitUnknown: init.commitUnknown, operation: init.operation });
    this.name = 'ConversationsNetworkError';
  }
}

/** The server answered with something outside the published contract. */
export class ConversationsResponseError extends ConversationsError {
  constructor(
    message: string,
    init: {
      status: number;
      requestId: string | null;
      commitUnknown?: boolean;
      operation?: ConversationOperationId;
    },
  ) {
    super(message, {
      status: init.status,
      code: 'invalid_response',
      requestId: init.requestId,
      commitUnknown: init.commitUnknown ?? false,
      operation: init.operation,
    });
    this.name = 'ConversationsResponseError';
  }
}
