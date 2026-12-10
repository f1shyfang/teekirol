import { isCanonicalUuid } from './identifiers.js';

/**
 * The strict bearer-credential and subject parser.
 *
 * The surface accepts exactly one `Authorization: Bearer tkc_<kid>.<secret>` and one
 * `X-Teekirol-Subject`. Anything else is a credential failure, not a best-effort parse: a
 * second credential, a legacy/operator scheme, a padded or non-canonical secret, an upper-case
 * kid or an unknown character must all refuse rather than be normalised into something the
 * provisioning process did not issue.
 *
 * Both inputs are bounded before any regular expression runs, so a hostile header cannot make
 * the parser do unbounded work.
 */

/** Bounded pre-read: a maximal well-formed credential is 4 + 4 + 36 + 1 + 43 characters. */
export const MAX_AUTHORIZATION_CHARS = 256;

/** The subject bounds from the spec; also the bound the parser reads. */
export const MIN_SUBJECT_CHARS = 16;
export const MAX_SUBJECT_CHARS = 96;

const BEARER_PREFIX = 'tkc_';
const SECRET_CHARS = 43;
const SECRET_BYTES = 32;
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const SUBJECT_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface ConversationBearerCredential {
  /** The canonical lowercase UUID kid the credential names. */
  readonly kid: string;
  /** Exactly 32 decoded bytes. Never persisted, never logged, compared in constant time. */
  readonly secret: Uint8Array;
}

export type CredentialParseFailure =
  | 'malformed_authorization'
  | 'duplicate_authorization';

export type CredentialParseResult =
  | { readonly ok: true; readonly credential: ConversationBearerCredential }
  | { readonly ok: false; readonly reason: CredentialParseFailure };

export type SubjectParseResult =
  | { readonly ok: true; readonly subject: string }
  | { readonly ok: false; readonly reason: 'malformed_subject' };

/**
 * Decode the unpadded base64url form of exactly 32 bytes, or refuse.
 *
 * The decoder is written out rather than delegated to `Buffer.from(..., 'base64url')`, which
 * accepts padding, whitespace and non-canonical trailing bits. A secret that re-encodes to a
 * different string was not issued by the provisioner, so it is rejected instead of being
 * silently equivalent to one that was.
 */
export function decodeCredentialSecret(value: string): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== SECRET_CHARS) return null;
  const bytes = new Uint8Array(SECRET_BYTES);
  let accumulator = 0;
  let bits = 0;
  let written = 0;
  for (let index = 0; index < value.length; index += 1) {
    const digit = BASE64URL_ALPHABET.indexOf(value[index] as string);
    if (digit < 0) return null;
    // Only the low 24 bits can still matter once a byte has been emitted per 8 bits; masking
    // keeps the accumulator inside the 32-bit bitwise domain without losing pending bits.
    accumulator = ((accumulator << 6) | digit) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[written] = (accumulator >> bits) & 0xff;
      written += 1;
    }
  }
  // 43 characters carry 258 bits: two bits are spare and must be zero in a canonical encoding.
  if (written !== SECRET_BYTES) return null;
  if ((accumulator & ((1 << bits) - 1)) !== 0) return null;
  return bytes;
}

/**
 * Parse the one `Authorization` value this surface accepts.
 *
 * `duplicate_authorization` is distinct because HTTP stacks join repeated fields with commas;
 * the joined value is refused rather than read as one credential.
 */
export function parseBearerCredential(
  header: string | null | undefined,
): CredentialParseResult {
  if (typeof header !== 'string') return { ok: false, reason: 'malformed_authorization' };
  const value = header.trim();
  if (value.length === 0 || value.length > MAX_AUTHORIZATION_CHARS) {
    return { ok: false, reason: 'malformed_authorization' };
  }
  if (value.includes(',')) return { ok: false, reason: 'duplicate_authorization' };
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, reason: 'malformed_authorization' };

  const separator = value.indexOf(' ');
  if (separator <= 0) return { ok: false, reason: 'malformed_authorization' };
  const scheme = value.slice(0, separator);
  const token = value.slice(separator + 1);
  if (scheme.toLowerCase() !== 'bearer') return { ok: false, reason: 'malformed_authorization' };
  if (token.length === 0 || token !== token.trim() || token.includes(' ')) {
    return { ok: false, reason: 'malformed_authorization' };
  }
  return parseConversationToken(token);
}

/** Parse the `tkc_<kid>.<secret>` token itself. */
export function parseConversationToken(token: string): CredentialParseResult {
  if (!token.startsWith(BEARER_PREFIX)) return { ok: false, reason: 'malformed_authorization' };
  const body = token.slice(BEARER_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0) return { ok: false, reason: 'malformed_authorization' };
  const kid = body.slice(0, dot);
  const secret = body.slice(dot + 1);
  if (secret.includes('.')) return { ok: false, reason: 'malformed_authorization' };
  if (!isCanonicalUuid(kid)) return { ok: false, reason: 'malformed_authorization' };
  const decoded = decodeCredentialSecret(secret);
  if (decoded === null) return { ok: false, reason: 'malformed_authorization' };
  return { ok: true, credential: { kid, secret: decoded } };
}

/**
 * Parse the one subject header value.
 *
 * The subject is a partner-side random persistent alias: case-sensitive, 16–96 characters of
 * `[A-Za-z0-9_-]`. It is the only customer identity the surface accepts, and it is never a
 * phone number, email address or booking reference by contract; the partner derives it from its
 * own authenticated session.
 */
export function parseSubjectHeader(header: string | null | undefined): SubjectParseResult {
  if (typeof header !== 'string') return { ok: false, reason: 'malformed_subject' };
  const value = header.trim();
  if (value.length < MIN_SUBJECT_CHARS || value.length > MAX_SUBJECT_CHARS) {
    return { ok: false, reason: 'malformed_subject' };
  }
  if (!SUBJECT_PATTERN.test(value)) return { ok: false, reason: 'malformed_subject' };
  return { ok: true, subject: value };
}
