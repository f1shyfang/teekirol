import { isCanonicalUuid } from '../identifiers.js';
import {
  conversationLocation,
  type ConversationErrorCode,
  type ConversationFailure,
} from '../outcomes.js';
import type { ConversationHandoffRequested } from '../handoff-service.js';
import type { ConversationAcceptedOutcome, ConversationReceiptWire } from '../intake-service.js';
import type { ConversationProofVerdictOutcome } from '../proof-service.js';
import type {
  ConversationAttachedMessagePage,
  ConversationAttachedState,
  ConversationChallengeHint,
  ConversationMessage,
  ConversationMessagePageRead,
  ConversationPreCaseMessagePage,
  ConversationPreCaseState,
  ConversationStateRead,
  ConversationHandoffHint,
} from '../read-service.js';
import type { ConversationStartedOutcome } from '../start-service.js';
import {
  CONVERSATION_CACHE_CONTROL_HEADER,
  CONVERSATION_NO_STORE,
  CONVERSATION_REQUEST_ID_HEADER,
  CONVERSATION_TEMPORARY_RETRY_AFTER_SECONDS,
  conversationErrorBody,
} from './wire-errors.js';

/**
 * The one place a typed outcome becomes bytes on the wire.
 *
 * The contract fixes both halves of every answer: which fields are public, and which headers travel
 * with them. Both are built here, field by field, from the service's own typed outcome — never by
 * spreading it — so a field a service adds later cannot reach a caller by accident, and no internal
 * reason, identifier, raw value or upstream error has a path into a body.
 *
 * Every answer this module produces carries the same three transport facts: `X-Request-Id` equal to
 * the body's `requestId` (failures) or the envelope header (successes), `Cache-Control: no-store`, and
 * `application/json`. On top of those, only the four headers the contract names are ever added: a
 * `Location` for the start receipt, a `WWW-Authenticate` challenge on a 401, and an integer
 * `Retry-After` on a 429 or a 503.
 */

/** The one challenge a 401 carries, with no realm, error or scope detail. */
export const CONVERSATION_BEARER_CHALLENGE = 'Bearer';

/** A complete HTTP answer: status, the headers it must carry, and its JSON body. */
export interface ConversationWireAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** One operation's accepted outcome, tagged with the operation that produced it. */
export type ConversationWireSuccess =
  | { readonly operation: 'start'; readonly started: ConversationStartedOutcome }
  | { readonly operation: 'send' | 'send_retry'; readonly accepted: ConversationAcceptedOutcome }
  | { readonly operation: 'read'; readonly state: ConversationStateRead }
  | {
      readonly operation: 'read_messages';
      readonly page: ConversationMessagePageRead;
    }
  | { readonly operation: 'verify' | 'verify_retry'; readonly verdict: ConversationProofVerdictOutcome }
  | { readonly operation: 'handoff'; readonly handoff: ConversationHandoffRequested };

/** The headers every v1 answer carries, successes included. */
function baseHeaders(requestId: string): Record<string, string> {
  if (!isCanonicalUuid(requestId)) {
    throw new TypeError('a conversation answer needs the server-generated request id');
  }
  return {
    'content-type': 'application/json; charset=utf-8',
    [CONVERSATION_REQUEST_ID_HEADER]: requestId,
    [CONVERSATION_CACHE_CONTROL_HEADER]: CONVERSATION_NO_STORE,
  };
}

/** The receipt, exactly the contract's five fields and nothing else. */
function receiptBody(receipt: ConversationReceiptWire): Record<string, unknown> {
  return {
    conversationId: receipt.conversationId,
    clientMessageId: receipt.clientMessageId,
    messageId: receipt.messageId,
    acceptedAt: receipt.acceptedAt,
    status: receipt.status,
  };
}

/** The challenge hint, which is H and its deadline or nothing. */
function challengeBody(challenge: ConversationChallengeHint | null): Record<string, unknown> | null {
  if (challenge === null) return null;
  return { challengeId: challenge.challengeId, expiresAt: challenge.expiresAt };
}

/**
 * The handoff hint, which is the persisted status and nothing else.
 *
 * The row's identity, its instants, the operator behind it and any provider handle are internal facts
 * of this deployment: a caller learns that a transfer exists and how far it got.
 */
function handoffBody(handoff: ConversationHandoffHint | null): Record<string, unknown> | null {
  if (handoff === null) return null;
  return { status: handoff.status };
}

/** The State, exactly the contract's seven fields. */
function stateBody(state: ConversationPreCaseState | ConversationAttachedState): Record<string, unknown> {
  return {
    conversationId: state.conversationId,
    createdAt: state.createdAt,
    access: state.access,
    verificationState: state.verificationState,
    challenge: challengeBody(state.challenge),
    retrySubmissionId: state.retrySubmissionId,
    handoff: handoffBody(state.handoff),
  };
}

/** One projected message: the four reported fields, re-built rather than passed through. */
function messageBody(message: ConversationMessage): Record<string, unknown> {
  return {
    messageId: message.messageId,
    role: message.role,
    createdAt: message.createdAt,
    text: message.text,
  };
}

/** The page, exactly `{messages, nextCursor}`. */
function pageBody(
  page: ConversationPreCaseMessagePage | ConversationAttachedMessagePage,
): Record<string, unknown> {
  return {
    messages: page.messages.map(messageBody),
    nextCursor: page.nextCursor,
  };
}

/**
 * One accepted outcome as an answer.
 *
 * A continuation is answered with the same 202 receipt as the original send, so the two share one
 * branch; a verdict and a handoff are each one field, and both are rebuilt from the typed outcome
 * rather than trusted as a shape.
 */
export function conversationSuccessAnswer(
  success: ConversationWireSuccess,
  requestId: string,
): ConversationWireAnswer {
  const headers = baseHeaders(requestId);
  switch (success.operation) {
    case 'start': {
      const { started } = success;
      return {
        status: started.status,
        headers: {
          ...headers,
          // Built from the public id and the published base path, never from anything a service
          // echoed: the receipt and the resource it names cannot disagree.
          location: conversationLocation(started.conversationId),
        },
        body: JSON.stringify({
          conversationId: started.conversationId,
          createdAt: started.createdAt,
        }),
      };
    }
    case 'send':
    case 'send_retry':
      return {
        status: success.accepted.status,
        headers,
        body: JSON.stringify(receiptBody(success.accepted.receipt)),
      };
    case 'read':
      return { status: success.state.status, headers, body: JSON.stringify(stateBody(success.state.state)) };
    case 'read_messages':
      return { status: success.page.status, headers, body: JSON.stringify(pageBody(success.page.page)) };
    case 'verify':
    case 'verify_retry':
      // The public verdict is the whole body: no challenge, submission, attempt count or record.
      return {
        status: success.verdict.status,
        headers,
        body: JSON.stringify({ outcome: success.verdict.outcome }),
      };
    case 'handoff': {
      const hint = success.handoff.handoff;
      return {
        status: success.handoff.status,
        headers,
        body: JSON.stringify({ status: hint.status }),
      };
    }
  }
}

/** The codes a 503 carries a wait for, exactly as the contract names them. */
const TEMPORARY_CODES: readonly ConversationErrorCode[] = ['rate_limited', 'temporarily_unavailable'];

/**
 * One failure as an answer: the shared envelope, and only the headers its status requires.
 *
 * The wait is an integer number of seconds — the budget's own remaining window for a 429, the service's
 * bounded second for a 503 — and a 401 carries the bare `Bearer` challenge. Nothing else about the
 * failure travels: its internal reason stays inside this process.
 */
export function conversationFailureAnswer(
  failure: ConversationFailure,
  requestId: string,
): ConversationWireAnswer {
  const headers = baseHeaders(requestId);
  if (failure.status === 401) headers['www-authenticate'] = CONVERSATION_BEARER_CHALLENGE;
  if (TEMPORARY_CODES.includes(failure.code)) {
    const seconds = failure.retryAfterSeconds ?? CONVERSATION_TEMPORARY_RETRY_AFTER_SECONDS;
    // The contract says integer seconds, so a fractional or non-finite value is refused rather than
    // rendered as something no client can parse.
    headers['retry-after'] = String(Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 1);
  }
  return { status: failure.status, headers, body: conversationErrorBody(failure.code, requestId) };
}

/** The bounded 503 any unexpected dependency failure is answered with. */
export function conversationTemporaryAnswer(requestId: string): ConversationWireAnswer {
  return conversationFailureAnswer(
    {
      ok: false,
      code: 'temporarily_unavailable',
      status: 503,
      reason: 'persistence_unavailable',
      retryAfterSeconds: CONVERSATION_TEMPORARY_RETRY_AFTER_SECONDS,
    },
    requestId,
  );
}
