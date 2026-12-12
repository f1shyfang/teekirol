import {
  conversationWireRefusal,
  type ConversationWireRefusal,
} from './wire-errors.js';

/**
 * The header extraction the later credential, route-scope, subject and path stages read.
 *
 * Nothing here authenticates anything and nothing decides a status: this module turns the raw
 * header list into the bounded reading the ordered checks need, and offers the two media decisions
 * the contract places after ownership. It is deliberately pure over the raw header list rather than
 * over the framework's request object, so a repeated header cannot be silently collapsed by the
 * runtime before the check that refuses it runs.
 *
 * Two rules keep the reading honest:
 *
 * - a name sent more than once is reported as repeated and its value is `null`, so no stage can
 *   accept a credential or a media type the caller sent twice by quietly taking one of them;
 * - a value is returned exactly as received, trimmed of nothing and decoded of nothing, so the
 *   strict parsers in `credential.ts` see the bytes the caller wrote.
 */

/** The header names the v1 checks read, in the contract's spelling. */
export type ConversationWireHeaderName =
  | 'authorization'
  | 'subject'
  | 'idempotency-key'
  | 'content-type'
  | 'content-encoding'
  | 'content-length';

export const CONVERSATION_WIRE_HEADER_NAMES: Readonly<Record<ConversationWireHeaderName, string>> = {
  authorization: 'Authorization',
  subject: 'X-Teekirol-Subject',
  'idempotency-key': 'Idempotency-Key',
  'content-type': 'Content-Type',
  'content-encoding': 'Content-Encoding',
  'content-length': 'Content-Length',
};

const HEADER_NAMES: readonly ConversationWireHeaderName[] = [
  'authorization',
  'subject',
  'idempotency-key',
  'content-type',
  'content-encoding',
  'content-length',
];

/**
 * The wire spelling, lowercased, to the name the checks use.
 *
 * A `Map` rather than an object literal: a header called `constructor` or `toString` is a name the
 * runtime may send, and a lookup on a plain object would find an inherited property instead of
 * nothing. Only the six watched names are keys, so every other header stays unknown and is ignored.
 */
const HEADER_LOOKUP: ReadonlyMap<string, ConversationWireHeaderName> = new Map(
  HEADER_NAMES.map((name) => [CONVERSATION_WIRE_HEADER_NAMES[name].toLowerCase(), name]),
);

/** Every value each watched header was sent with, in arrival order. */
export type ConversationWireHeaderValues = Readonly<Record<ConversationWireHeaderName, readonly string[]>>;

/** Group the flat `name, value, name, value…` list the runtime hands over. */
export function readConversationWireHeaderValues(
  rawHeaders: readonly string[],
): ConversationWireHeaderValues {
  const gathered: Record<ConversationWireHeaderName, string[]> = {
    authorization: [],
    subject: [],
    'idempotency-key': [],
    'content-type': [],
    'content-encoding': [],
    'content-length': [],
  };
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = HEADER_LOOKUP.get(rawHeaders[index].toLowerCase());
    if (name === undefined) continue;
    gathered[name].push(rawHeaders[index + 1]);
  }
  return gathered;
}

/** What one watched header turned out to be. */
export type ConversationHeaderReading =
  | { readonly kind: 'absent' }
  | { readonly kind: 'one'; readonly value: string }
  | { readonly kind: 'repeated' };

export function readConversationHeader(
  values: ConversationWireHeaderValues,
  name: ConversationWireHeaderName,
): ConversationHeaderReading {
  const found = values[name];
  if (found.length === 0) return { kind: 'absent' };
  if (found.length > 1) return { kind: 'repeated' };
  return { kind: 'one', value: found[0] };
}

/**
 * The whole watched header set, as the ordered checks consume it.
 *
 * `repeated` names the headers sent more than once, so the later stage can map each to its own
 * refusal — a repeated credential is a 401, a repeated media type is a 415 — instead of inheriting
 * one status for all of them. The declared length is parsed only when it is a plain decimal, and it
 * is read here for the byte bound, never trusted as the size of the body.
 */
export interface ConversationWireHeaders {
  readonly authorization: string | null;
  readonly subject: string | null;
  readonly idempotencyKey: string | null;
  readonly contentType: string | null;
  readonly contentEncoding: string | null;
  readonly declaredLength: number | null;
  readonly repeated: readonly ConversationWireHeaderName[];
}

export function extractConversationWireHeaders(rawHeaders: readonly string[]): ConversationWireHeaders {
  const values = readConversationWireHeaderValues(rawHeaders);
  const repeated: ConversationWireHeaderName[] = [];
  const single = (name: ConversationWireHeaderName): string | null => {
    const reading = readConversationHeader(values, name);
    if (reading.kind === 'repeated') {
      repeated.push(name);
      return null;
    }
    return reading.kind === 'one' ? reading.value : null;
  };

  const authorization = single('authorization');
  const subject = single('subject');
  const idempotencyKey = single('idempotency-key');
  const contentType = single('content-type');
  const contentEncoding = single('content-encoding');
  const declared = single('content-length');

  return {
    authorization,
    subject,
    idempotencyKey,
    contentType,
    contentEncoding,
    declaredLength: declared !== null && /^[0-9]{1,15}$/.test(declared) ? Number(declared) : null,
    repeated,
  };
}

/**
 * `application/json`, with at most the UTF-8 charset parameter.
 *
 * The contract requires the media type on a JSON body route, so an absent or different one is a 415
 * rather than an attempt to guess. The one parameter accepted is the one that agrees with the
 * contract's own encoding; a charset that disagrees would describe bytes this surface never reads.
 */
export function checkConversationJsonMediaType(
  contentType: string | null,
): ConversationWireRefusal | null {
  if (contentType === null) {
    return conversationWireRefusal('unsupported_media_type', 'media_type_unsupported');
  }
  const [type, ...parameters] = contentType.split(';');
  if (type.trim().toLowerCase() !== 'application/json') {
    return conversationWireRefusal('unsupported_media_type', 'media_type_unsupported');
  }
  for (const parameter of parameters) {
    const separator = parameter.indexOf('=');
    if (separator === -1) {
      return conversationWireRefusal('unsupported_media_type', 'media_type_unsupported');
    }
    const name = parameter.slice(0, separator).trim().toLowerCase();
    const value = parameter.slice(separator + 1).trim().toLowerCase();
    if (name !== 'charset' || value !== 'utf-8') {
      return conversationWireRefusal('unsupported_media_type', 'media_type_unsupported');
    }
  }
  return null;
}

/**
 * A body that was not content-encoded, as the contract requires.
 *
 * This is the decision, not the reading: the pre-parser adapter records the coding and never
 * inflates, so a compressed body is refused here, by the stage that has already established
 * ownership, instead of being decoded ahead of its checks.
 */
export function checkConversationIdentityEncoding(
  contentEncoding: string | null,
): ConversationWireRefusal | null {
  if (contentEncoding === null) return null;
  const normalized = contentEncoding.trim().toLowerCase();
  if (normalized === '' || normalized === 'identity') return null;
  return conversationWireRefusal('unsupported_media_type', 'content_encoding_unsupported');
}
