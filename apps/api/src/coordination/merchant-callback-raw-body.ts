import type { IncomingMessage, ServerResponse } from 'node:http';

import { DEFAULT_CALLBACK_MAX_BYTES, MERCHANT_CALLBACK_PATH } from './callback.js';

/**
 * The exact bytes of the fixture merchant callback, read before any JSON parser.
 *
 * Both callback proofs are computed over the bytes that arrived, so the body is a signature
 * input rather than JSON. Express's JSON parser is the wrong reader for it, in three ways:
 *
 * - it refuses a body it cannot decode, so bytes that are not UTF-8 or not JSON are answered
 *   by the parser with a generic Nest body before the verifier can name the condition;
 * - it runs ahead of the route, so a callback sent without a JSON content type reaches the
 *   verifier with no body at all and is answered `payload_missing` instead of the header or
 *   proof that is actually missing;
 * - it inflates a compressed body, so "which bytes were signed" would depend on a header.
 *
 * This middleware reads the callback's body itself, bounded by the callback's own configured
 * limit, and leaves it on `request.rawBody` for the verifier, which authenticates the bytes
 * first and decodes strictly afterwards. Nothing is decoded, normalised or inflated here, and
 * the body is never buffered past the limit: an oversized callback is answered `413` as soon
 * as the limit is crossed.
 *
 * Scope is one method and one path. Every other route — chat, operator, approvals — keeps
 * Nest's JSON handling untouched. It is registered with `app.use` before the first `listen`,
 * because Nest installs its parsers during `init`, which `listen` runs.
 *
 * Rejections carry the same `{ code, detail }` body the route itself answers with, and every
 * `detail` is a fixed string: nothing the caller sent is reflected back.
 */

export interface MerchantCallbackRawBodyOptions {
  /** The callback's configured limit. Defaults to the limit the config falls back to. */
  readonly maxBytes?: number;
  /** The path to read. Defaults to the callback route, so the literal is not repeated. */
  readonly path?: string;
}

interface MerchantCallbackRawBodyRequest extends IncomingMessage {
  /** The bytes exactly as received; the verifier never sees a parsed body. */
  rawBody?: Buffer;
}

type NextFunction = () => void;

/**
 * A path comparable to the registered route: no query string, no trailing slash, one case.
 *
 * The match is deliberately a superset of the route's own. Reading the body of a path that
 * ends up as a 404 costs nothing; missing the route's body would answer a correctly signed
 * callback with `payload_missing`.
 */
function normalizePath(value: string | undefined): string {
  const raw = value ?? '';
  const end = raw.search(/[?#]/);
  const withoutQuery = end === -1 ? raw : raw.slice(0, end);
  const trimmed = withoutQuery.toLowerCase().replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/** One header value, or the values joined, so a repeated header is never silently ignored. */
function headerValue(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string') return value === '' ? null : value;
  const joined = value.join(',');
  return joined === '' ? null : joined;
}

/**
 * The route's own rejection shape, sent without the controller.
 *
 * `{ code, detail }` is exactly what the controller throws as an `HttpException`, so a
 * transport-level refusal is indistinguishable in shape from an authentication refusal.
 */
function respond(
  response: ServerResponse,
  status: 400 | 413,
  code: string,
  detail: string,
): void {
  // Nothing more can be said to a caller that has gone, or to a response already answered.
  if (response.writableEnded || response.destroyed) return;
  // A write that fails because the peer disappeared must not become an unhandled 'error'.
  response.once('error', () => {});
  // The runtime answers a request that never completed itself, so only the end is left.
  if (response.headersSent) {
    response.end();
    return;
  }
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  // Every refusal here happens before the body has been read, so the connection cannot be
  // reused: closing it answers the caller instead of draining a body this route will not
  // buffer, and keeps a request that never completed out of the keep-alive pool.
  response.setHeader('connection', 'close');
  response.end(JSON.stringify({ code, detail }));
}

export function createMerchantCallbackRawBodyMiddleware(
  options: MerchantCallbackRawBodyOptions = {},
): (request: IncomingMessage, response: ServerResponse, next: NextFunction) => void {
  const maxBytes = options.maxBytes ?? DEFAULT_CALLBACK_MAX_BYTES;
  const path = normalizePath(options.path ?? MERCHANT_CALLBACK_PATH);

  return (request, response, next) => {
    if (request.method?.toUpperCase() !== 'POST' || normalizePath(request.url) !== path) {
      next();
      return;
    }

    // The proofs cover the bytes on the wire. A compressed body has no single meaning here,
    // so it is refused rather than inflated: the caller re-sends it uncompressed.
    const encoding = headerValue(request.headers['content-encoding']);
    if (encoding !== null && encoding.toLowerCase() !== 'identity') {
      respond(
        response,
        400,
        'payload_encoding_unsupported',
        'the callback must not be content-encoded',
      );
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

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      received += chunk.length;
      if (received > maxBytes) {
        // The configured limit is the buffer's limit: stop reading instead of growing.
        if (!settle()) return;
        request.pause();
        chunks.length = 0;
        respond(response, 413, 'payload_too_large', `the callback exceeds ${maxBytes} bytes`);
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (!settle()) return;
      const rawBody = Buffer.concat(chunks, received);
      chunks.length = 0;
      // The verifier reads these bytes and nothing else. An empty body stays empty, so it is
      // refused for having no body rather than for a missing signature.
      (request as MerchantCallbackRawBodyRequest).rawBody = rawBody;
      next();
    };

    const onTransportEnded = (): void => {
      if (!settle()) return;
      chunks.length = 0;
      respond(
        response,
        400,
        'payload_incomplete',
        'the callback body could not be read completely',
      );
    };

    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onTransportEnded);
    request.on('aborted', onTransportEnded);
    request.on('close', onTransportEnded);
  };
}
