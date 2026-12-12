import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { extractConversationWireHeaders } from './headers.js';
import { isConversationV1Path } from './routing.js';
import {
  applyConversationWireHeaders,
  sendConversationTransportError,
} from './wire-errors.js';

/**
 * The bounded, undecoded bytes of a v1 request, captured before any JSON parser runs.
 *
 * Nest installs its JSON parser while the application initialises, so a body that reaches a route
 * through it has already been decoded, possibly inflated, and possibly discarded. The contract
 * cannot work that way: the wire bound has to hold *before* anything is decoded, an over-limit body
 * has to be answered 413 even when the credential is invalid, and a compressed body has to be
 * refused by the stage that has established ownership rather than inflated ahead of its checks.
 *
 * So this adapter reads the bytes itself, on the v1 base path only, and leaves them untouched on the
 * request for the later stages. It decodes nothing, inflates nothing, logs nothing and copies
 * nothing into a payload:
 *
 * - the request id and `Cache-Control: no-store` are written first, before a single byte is read, so
 *   even a transport refusal carries the same headers as an application answer;
 * - a declared or streamed entity over 65,536 wire bytes is refused with the closed 413 envelope as
 *   soon as the limit is crossed, and the connection is closed instead of drained;
 * - the captured value is the exact byte sequence, with the media type, coding and declared length
 *   as received, so the later stage can refuse an unsupported media type or coding itself;
 * - a body that cannot be read completely is answered with the same envelope as a 400, and a capture
 *   that fails unexpectedly is answered 503 rather than left dangling.
 *
 * Scope is the v1 base path and nothing else. The fixture merchant callback keeps its own adapter,
 * and every other route — chat, operator, approvals — keeps Nest's JSON handling exactly as it was.
 *
 * The wire path is the enabled fixture's: its root registers this adapter with `app.use` before the
 * first `listen`, which is what runs Nest's `init` and installs the JSON parser, so the capture really
 * does happen ahead of every parser. A captured request is also marked as already read, the way a body
 * parser marks one, so the parser behind this adapter never reads the stream a second time — not even
 * the empty one of a zero-byte GET, whose capture is an empty entity rather than an absent body.
 */

/** The contract's wire bound: 65,536 bytes of entity, declared or streamed. */
export const CONVERSATIONS_WIRE_MAX_BYTES = 65_536;

/**
 * The captured request, tied to the request object and to nothing global.
 *
 * No field is raw content that a log or an error payload would echo — the bytes stay here, and the
 * later stage is the only reader.
 */
export interface ConversationWireRequest {
  /** The server-generated UUID, equal to `X-Request-Id` and to any envelope's `requestId`. */
  readonly requestId: string;
  readonly receivedAt: Date;
  /** The entity exactly as received. Never decoded, inflated or trimmed by this layer. */
  readonly wireBytes: Buffer;
  readonly declaredLength: number | null;
  readonly contentType: string | null;
  readonly contentEncoding: string | null;
}

const WIRE_REQUEST = Symbol.for('teekirol.conversations.wire-request');

interface ConversationWireCarrier extends IncomingMessage {
  [WIRE_REQUEST]?: ConversationWireRequest;
  /**
   * The marker the parsers behind this adapter check before reading anything.
   *
   * It is set only after a complete capture, so a request this adapter answered itself never reaches
   * a route at all, and a captured request — including a bodyless GET — is never read twice.
   */
  _body?: boolean;
}

/** The capture for this request, or `null` when this adapter did not serve it. */
export function conversationWireRequestFor(
  request: IncomingMessage,
): ConversationWireRequest | null {
  return (request as ConversationWireCarrier)[WIRE_REQUEST] ?? null;
}

export interface ConversationsRawBodyOptions {
  /** The wire bound. Defaults to the contract's 65,536 bytes. */
  readonly maxBytes?: number;
  /** The base path to capture. Defaults to the contract's /v1/conversations. */
  readonly basePath?: string;
  /** The injected clock, so a test can pin `receivedAt`. */
  readonly now?: () => Date;
  /** The injected id source, so a test can pin the request id. */
  readonly newRequestId?: () => string;
}

type NextFunction = () => void;

export function createConversationsRawBodyMiddleware(
  options: ConversationsRawBodyOptions = {},
): (request: IncomingMessage, response: ServerResponse, next: NextFunction) => void {
  const maxBytes = options.maxBytes ?? CONVERSATIONS_WIRE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('the conversations wire bound must be a positive integer number of bytes');
  }
  const basePath = options.basePath;
  const now = options.now ?? (() => new Date());
  const newRequestId = options.newRequestId ?? (() => randomUUID());

  return (request, response, next) => {
    if (!isConversationV1Path(request.url, basePath)) {
      // Every other route, the fixture merchant callback included, is left exactly as it was.
      next();
      return;
    }

    const requestId = newRequestId();
    // First, before the first byte: the contract's id and no-store headers, on v1 routes only.
    applyConversationWireHeaders(response, requestId);

    const headers = extractConversationWireHeaders(request.rawHeaders ?? []);
    // A declared length past the bound is refused without reading a byte of the entity, which is
    // what keeps an oversized request from ever being buffered.
    if (headers.declaredLength !== null && headers.declaredLength > maxBytes) {
      request.pause();
      sendConversationTransportError(response, 'payload_too_large', requestId);
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;

    /** Exactly one outcome answers this request, and it detaches every listener. */
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('error', onTransportEnded);
      request.removeListener('aborted', onTransportEnded);
      request.removeListener('close', onTransportEnded);
      return true;
    };

    const refuse = (code: 'payload_too_large' | 'invalid_request' | 'temporarily_unavailable'): void => {
      if (!settle()) return;
      // Stop reading instead of growing, and never drain what this layer will not buffer.
      request.pause();
      chunks.length = 0;
      sendConversationTransportError(response, code, requestId);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      received += chunk.length;
      if (received > maxBytes) {
        refuse('payload_too_large');
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (!settle()) return;
      try {
        const wireBytes = Buffer.concat(chunks, received);
        chunks.length = 0;
        (request as ConversationWireCarrier)[WIRE_REQUEST] = {
          requestId,
          receivedAt: now(),
          wireBytes,
          declaredLength: headers.declaredLength,
          contentType: headers.contentType,
          contentEncoding: headers.contentEncoding,
        };
        // The entity is read: the parser installed behind this adapter must not read it again.
        (request as ConversationWireCarrier)._body = true;
      } catch {
        // A capture that cannot be handed over is a temporary failure of this surface, and the
        // listeners are already detached, so this answer is the only one this request gets.
        chunks.length = 0;
        request.pause();
        sendConversationTransportError(response, 'temporarily_unavailable', requestId);
        return;
      }
      // The request belongs to the rest of the chain from here: a failure past this point is the
      // downstream layer's to answer, and this adapter never writes a second response for it.
      next();
    };

    const onTransportEnded = (): void => {
      refuse('invalid_request');
    };

    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onTransportEnded);
    request.on('aborted', onTransportEnded);
    request.on('close', onTransportEnded);
  };
}
