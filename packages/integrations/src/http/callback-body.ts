/**
 * Bounded reading of one provider callback body.
 *
 * Every deployed callback route — email, SMS, WhatsApp and voice — authenticates a provider
 * signature over the *original* bytes of the request. Three things therefore have to be true
 * before any parse, any decode into a document and any downstream effect:
 *
 * 1. the size is decided on the bytes as they arrive, against an inclusive cap, so a chunked
 *    or growing body is refused before it is buffered;
 * 2. the transport encoding is one this process implements, because compression would let an
 *    authenticated body expand past the cap and an unknown charset would let two runtimes
 *    decode the same bytes differently;
 * 3. the bytes are decoded once, fatally, so malformed UTF-8 is a refusal rather than a
 *    silent replacement that no longer matches the signature.
 *
 * Nothing here re-serialises a parsed document, and nothing logs a body: the verdict carries
 * a size, a typed failure and the exact text, and the text round-trips to the same bytes for
 * any body that survived the fatal decode.
 */

import { CODE_CEILINGS } from '@teekirol/shared-types';

/** Uncompressed bytes of one callback request, inclusive. Matches the code ceiling. */
export const CALLBACK_BODY_MAX_BYTES = CODE_CEILINGS.callbackEnvelopeBytes;

/**
 * The inclusive cap in force for one read.
 *
 * A caller may only tighten the cap: an endpoint that accepts less than the platform envelope
 * gets its own smaller number, and any larger number is clamped to the immutable ceiling, so no
 * public option can widen what a callback reader accepts. Endpoints keep their resolved cap so
 * the size they report refusing at is the size they enforce.
 */
export function resolveCallbackBodyCap(requested: number | undefined): number {
  const maxBytes = requested ?? CALLBACK_BODY_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('the callback body cap must be a positive integer');
  }
  return Math.min(maxBytes, CALLBACK_BODY_MAX_BYTES);
}

export type CallbackBodyFailure =
  /** No bytes were captured at all: the route cannot authenticate what it did not receive. */
  | 'missing_body'
  /** A `content-encoding` or `charset` this process does not implement. */
  | 'unsupported_encoding'
  /** More than the inclusive cap, decided before the body was buffered or decoded. */
  | 'body_too_large'
  /** The bytes are not well-formed UTF-8, so they cannot be a provider's JSON body. */
  | 'malformed_text';

export type CallbackBodyVerdict =
  | {
      readonly kind: 'accepted';
      /** The exact decoded text. Never a re-serialisation of a parsed document. */
      readonly text: string;
      readonly byteLength: number;
      /** The original bytes, for a signature check that wants them directly. */
      readonly bytes: Uint8Array;
    }
  | { readonly kind: 'rejected'; readonly failure: CallbackBodyFailure; readonly byteLength?: number };

/** The header bag a framework request or a fixture supplies. Case-insensitive lookup. */
export interface CallbackHeaderBag {
  readonly [name: string]: string | readonly string[] | undefined;
}

const ACCEPTED_MEDIA_TYPES = ['application/json', 'text/plain'];
const SUPPORTED_CHARSETS = ['utf-8', 'utf8', 'us-ascii'];

/** First value of a header, matched case-insensitively. */
export function readCallbackHeader(headers: CallbackHeaderBag | undefined, name: string): string {
  if (headers === undefined) return '';
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value;
    return Array.isArray(value) ? (value[0] ?? '') : '';
  }
  return '';
}

/** How many values a header carried. Two values cannot be negotiated as one encoding. */
function callbackHeaderCount(headers: CallbackHeaderBag | undefined, name: string): number {
  if (headers === undefined) return 0;
  const wanted = name.toLowerCase();
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    count += Array.isArray(value) ? value.length : 1;
  }
  return count;
}

/**
 * The transport encoding problem for this request, if any.
 *
 * A compressed body and a body in an unimplemented charset are both refused: the first would
 * expand past the cap after it was read, and the second would be interpreted differently by
 * different runtimes while the signature covers the bytes either way. The negotiation has to
 * name exactly one encoding and at most one charset: a repeated header or two different
 * charsets would let the reader pick one of them, so it is refused instead.
 */
export function callbackEncodingProblem(
  headers: CallbackHeaderBag | undefined,
): CallbackBodyFailure | null {
  if (callbackHeaderCount(headers, 'content-encoding') > 1) return 'unsupported_encoding';
  const encoding = readCallbackHeader(headers, 'content-encoding').trim().toLowerCase();
  if (encoding.length > 0 && encoding !== 'identity') return 'unsupported_encoding';

  if (callbackHeaderCount(headers, 'content-type') > 1) return 'unsupported_encoding';
  const contentType = readCallbackHeader(headers, 'content-type').trim().toLowerCase();
  if (contentType.length === 0) return null;
  const [mediaType, ...parameters] = contentType.split(';').map((part) => part.trim());
  if (mediaType !== undefined && mediaType.length > 0 && !ACCEPTED_MEDIA_TYPES.includes(mediaType)) {
    return 'unsupported_encoding';
  }
  const charsets: string[] = [];
  for (const parameter of parameters) {
    if (!parameter.startsWith('charset=')) continue;
    charsets.push(parameter.slice('charset='.length).replace(/^"|"$/g, ''));
  }
  if (charsets.length > 1) return 'unsupported_encoding';
  for (const charset of charsets) {
    if (!SUPPORTED_CHARSETS.includes(charset)) return 'unsupported_encoding';
  }
  return null;
}

/** UTF-8 byte length of a string, without assuming a Node buffer is available. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * True when every surrogate in the string is part of a pair.
 *
 * Encoding text that is not well formed is lossy: `TextEncoder` replaces a lone surrogate with
 * U+FFFD, so the bytes would no longer be the ones the provider sent. Such text is refused
 * instead of being repaired into a different body.
 */
function isWellFormedText(text: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/**
 * Fatal UTF-8 decoding: malformed bytes are a typed refusal, never a replacement.
 *
 * `ignoreBOM` keeps a leading byte order mark in the decoded text instead of dropping it, so
 * the text still encodes back to exactly the bytes the signature covers. Dropping it would make
 * a body that starts with a BOM fail authentication for a reason that has nothing to do with
 * the caller.
 */
function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Validate a body that a caller already holds.
 *
 * The direct adapter entry points use this so a current size and encoding check happens before
 * anything is parsed, decoded into a document or written — including when the caller supplied
 * the text or the bytes itself rather than going through the HTTP reader below.
 */
export function checkCallbackBody(input: {
  readonly bytes?: Uint8Array | undefined;
  readonly text?: string | undefined;
  readonly headers?: CallbackHeaderBag | undefined;
  readonly maxBytes?: number | undefined;
}): CallbackBodyVerdict {
  const maxBytes = resolveCallbackBodyCap(input.maxBytes);

  // The encoding is decided from headers alone, before any byte is read or decoded.
  const encodingProblem = callbackEncodingProblem(input.headers);
  if (encodingProblem !== null) return { kind: 'rejected', failure: encodingProblem };

  if (input.bytes !== undefined) {
    // The cap is compared on the received bytes, before the decode, so an oversized body is
    // never decoded or turned into a document.
    if (input.bytes.length > maxBytes) {
      return { kind: 'rejected', failure: 'body_too_large', byteLength: input.bytes.length };
    }
    if (input.bytes.length === 0) return { kind: 'rejected', failure: 'missing_body', byteLength: 0 };
    const text = decodeUtf8(input.bytes);
    if (text === null) {
      return { kind: 'rejected', failure: 'malformed_text', byteLength: input.bytes.length };
    }
    return { kind: 'accepted', text, byteLength: input.bytes.length, bytes: input.bytes };
  }

  if (input.text === undefined) return { kind: 'rejected', failure: 'missing_body', byteLength: 0 };
  if (input.text.length === 0) return { kind: 'rejected', failure: 'missing_body', byteLength: 0 };
  // Well-formedness first: a lone surrogate would be encoded as U+FFFD, so the bytes this
  // returns would not be the bytes the caller holds.
  if (!isWellFormedText(input.text)) return { kind: 'rejected', failure: 'malformed_text' };
  const bytes = new TextEncoder().encode(input.text);
  if (bytes.length > maxBytes) {
    return { kind: 'rejected', failure: 'body_too_large', byteLength: bytes.length };
  }
  return { kind: 'accepted', text: input.text, byteLength: bytes.length, bytes };
}

/**
 * Read one callback body from a stream of chunks, under an inclusive byte cap.
 *
 * The cap is checked as each chunk arrives, so a chunked or growing body stops being buffered
 * at the first byte past the limit and is reported as `body_too_large` with the size seen so
 * far. Decoding happens once, after the whole body is inside the cap, and is fatal: a body
 * that is not UTF-8 is refused instead of being repaired into something the signature never
 * covered.
 *
 * `overflowDrainBytes` lets an HTTP caller keep consuming a body it has already refused. That
 * is not buffering: the excess is counted and dropped, and the budget bounds the work, so a
 * client that never stops sending cannot hold the request open.
 */
export async function readBoundedCallbackBody(input: {
  readonly chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly headers?: CallbackHeaderBag | undefined;
  readonly maxBytes?: number | undefined;
  readonly overflowDrainBytes?: number | undefined;
}): Promise<CallbackBodyVerdict> {
  const maxBytes = resolveCallbackBodyCap(input.maxBytes);
  const drainBytes = input.overflowDrainBytes ?? 0;
  if (!Number.isInteger(drainBytes) || drainBytes < 0) {
    throw new TypeError('the callback overflow drain must be a non-negative integer');
  }

  const encodingProblem = callbackEncodingProblem(input.headers);
  if (encodingProblem !== null) return { kind: 'rejected', failure: encodingProblem };

  const parts: Uint8Array[] = [];
  let total = 0;
  let refused: Extract<CallbackBodyVerdict, { kind: 'rejected' }> | null = null;
  let drained = 0;
  for await (const chunk of input.chunks) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (bytes.length === 0) continue;
    if (refused !== null) {
      // Already refused: count and drop, without keeping a byte of it.
      drained += bytes.length;
      if (drained >= drainBytes) break;
      continue;
    }
    total += bytes.length;
    // Inclusive cap: exactly the ceiling is accepted, one byte past it is not buffered.
    if (total > maxBytes) {
      refused = { kind: 'rejected', failure: 'body_too_large', byteLength: total };
      if (drained >= drainBytes) break;
      continue;
    }
    parts.push(bytes);
  }

  if (refused !== null) return refused;

  if (total === 0) return { kind: 'rejected', failure: 'missing_body', byteLength: 0 };

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  const text = decodeUtf8(bytes);
  if (text === null) return { kind: 'rejected', failure: 'malformed_text', byteLength: total };
  return { kind: 'accepted', text, byteLength: total, bytes };
}
