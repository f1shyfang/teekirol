import { ConversationsInputError } from './errors.js';
import type { ConversationOperationId } from './types.js';

/** Maximum message text length in UTF-16 units, measured before trimming. */
export const MAX_MESSAGE_TEXT_UTF16_UNITS = 8000;
/** Maximum verification code length in UTF-16 units, measured before trimming. */
export const MAX_VERIFICATION_CODE_UTF16_UNITS = 200;
/** Server default page size for `listMessages`. */
export const DEFAULT_LIST_LIMIT = 50;
/** Largest page size `listMessages` accepts. */
export const MAX_LIST_LIMIT = 100;

/**
 * Hyphenated UUID of any version and either hex case. Server-generated message
 * IDs and request IDs carry no version or case constraint, and the client keeps
 * their exact characters.
 */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** Canonical lowercase UUID of any version; the bearer kid has no version. */
const UUID_LOWERCASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Canonical lowercase UUIDv4, required for C, K, M, H and S. */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Case-sensitive partner pseudonym, 16-96 characters. */
const SUBJECT = /^[A-Za-z0-9_-]{16,96}$/;
/**
 * Unpadded base64url of 32 random bytes is exactly 43 characters: 42 regular
 * alphabet characters, then a final character whose two low bits are unused, so
 * it is one of `[AEIMQUYcgkosw048]`.
 */
const SECRET = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const TOKEN_PREFIX = 'tkc_';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function fail(message: string): never {
  throw new ConversationsInputError(message);
}

/**
 * True when a string carries an isolated UTF-16 surrogate, i.e. a code unit with
 * no partner. In Unicode mode a valid surrogate pair is one ordinary code point,
 * so only an unpaired unit falls inside this range.
 */
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

/** True for a hyphenated UUID of any version in either hex case. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** True when `value` contains an isolated UTF-16 unit rather than a scalar. */
export function hasUnpairedSurrogate(value: string): boolean {
  return UNPAIRED_SURROGATE.test(value);
}

/** True for a canonical lowercase UUIDv4. */
export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4.test(value);
}

/**
 * Guard a method call so missing arguments fail locally and only the keys the
 * operation reads are accepted. `signal` is the sole key every method allows.
 */
export function argumentsOf<T extends object>(
  operation: ConversationOperationId,
  input: T,
  allowedKeys: readonly string[],
): T {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    fail(`The ${operation} arguments must be an object.`);
  }
  for (const key of Object.keys(input)) {
    if (!allowedKeys.includes(key)) {
      // The caller chose this key, so its text never reaches a diagnostic.
      fail(`The ${operation} arguments contain a key the operation does not accept.`);
    }
  }
  return input;
}

/** Accept only canonical lowercase UUIDv4 identifiers supplied by the caller. */
export function requireUuidV4(value: unknown, field: string): string {
  if (!isUuidV4(value)) {
    fail(`"${field}" must be a canonical lowercase UUIDv4.`);
  }
  return value;
}

/**
 * Bound text by UTF-16 units measured before trimming and require a nonblank
 * value. The caller's exact value is returned unchanged; the SDK never trims,
 * normalizes, redacts or re-encodes submitted text or proof.
 */
export function requireBoundedText(value: unknown, field: string, maxUnits: number): string {
  if (typeof value !== 'string') {
    fail(`"${field}" must be a string.`);
  }
  if (value.length > maxUnits) {
    fail(`"${field}" must be at most ${maxUnits} UTF-16 units before trimming.`);
  }
  if (value.trim().length === 0) {
    fail(`"${field}" must not be blank.`);
  }
  return value;
}

/** Accept the exact case-sensitive partner subject grammar. */
export function requireSubject(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || !SUBJECT.test(value)) {
    fail('"subject" must be 16-96 characters matching [A-Za-z0-9_-]+ with no whitespace.');
  }
  return value;
}

/**
 * Accept exactly one safe bearer token: `tkc_<kid>.<secret>`, where kid is a
 * canonical lowercase UUID and secret is the unpadded base64url encoding of 32
 * random bytes. Any other whitespace, padding or extra segment is rejected.
 */
export function requireBearerToken(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim()) {
    fail('"token" must be the string tkc_<kid>.<secret> with no whitespace.');
  }
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0].startsWith(TOKEN_PREFIX)) {
    fail('"token" must be tkc_<kid>.<secret> with exactly one dot.');
  }
  const kid = parts[0].slice(TOKEN_PREFIX.length);
  const secret = parts[1];
  if (!UUID_LOWERCASE.test(kid)) {
    fail('"token" kid must be a canonical lowercase UUID.');
  }
  if (!SECRET.test(secret)) {
    fail('"token" secret must be 43 unpadded base64url characters encoding 32 bytes.');
  }
  return value;
}

/**
 * Accept an origin with no path, query, fragment or user information. HTTPS is
 * required except on an explicit localhost loopback address.
 */
export function requireBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail('"baseUrl" must be a non-empty absolute URL.');
  }
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url === undefined) {
    fail('"baseUrl" must be an absolute URL origin.');
  }
  if (url.username !== '' || url.password !== '') {
    fail('"baseUrl" must not contain user information.');
  }
  // Compare the parsed href against its origin, because an empty `?` or `#` is
  // still a query or fragment even though `search` and `hash` report it empty.
  const afterOrigin = url.href.slice(url.origin.length);
  if (afterOrigin.includes('?') || afterOrigin.includes('#')) {
    fail('"baseUrl" must not contain a query or fragment.');
  }
  if (afterOrigin !== '' && afterOrigin !== '/') {
    fail('"baseUrl" must not contain a path.');
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    fail('"baseUrl" must use HTTPS, or HTTP on an explicit localhost loopback address.');
  }
  return url.origin;
}

/**
 * Accept the optional page query for `listMessages`. The cursor is an opaque
 * string published by the server, so the client imposes no length or character
 * restriction on it. It must be one non-empty Unicode scalar string, because a
 * lone UTF-16 unit has no UTF-8 encoding to send.
 */
export function requireListQuery(limit: unknown, cursor: unknown): { limit?: number; cursor?: string } {
  const query: { limit?: number; cursor?: string } = {};
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      fail(`"limit" must be an integer between 1 and ${MAX_LIST_LIMIT}.`);
    }
    query.limit = limit;
  }
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0) {
      fail('"cursor" must be the non-empty opaque string from a previous page.');
    }
    if (hasUnpairedSurrogate(cursor)) {
      fail('"cursor" must not contain an isolated UTF-16 unit.');
    }
    query.cursor = cursor;
  }
  return query;
}

/** Forward a caller signal, accepting only an actual AbortSignal. */
export function requireSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!(value instanceof AbortSignal)) {
    fail('"signal" must be an AbortSignal.');
  }
  return value;
}

/** Resolve the Fetch implementation, preferring an injected one. */
export function requireFetch(value: unknown): (input: string, init: RequestInit) => Promise<Response> {
  if (value !== undefined && typeof value !== 'function') {
    fail('"fetch" must be a Fetch function.');
  }
  const impl = value ?? (globalThis as { fetch?: unknown }).fetch;
  if (typeof impl !== 'function') {
    fail('No Fetch implementation is available; pass "fetch" in the client options.');
  }
  return impl as (input: string, init: RequestInit) => Promise<Response>;
}
