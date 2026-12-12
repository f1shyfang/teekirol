import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

import { isCanonicalUuid, isCanonicalUuidV4 } from './identifiers.js';

/**
 * The opaque cursor of one page walk.
 *
 * A cursor is a *position*, and nothing else. It names the walk's owner tuple, the conversation the
 * walk belongs to, the page size the walk was started with, the committed visibility high water that
 * first page captured and the last position that page handed out. It carries no credential, no
 * subject, no case, no rating, no role, no proof and no authority of any kind: every page is
 * re-authorized from the locked rows at read time, so possessing a cursor can never widen what its
 * bearer may read, and a cursor handed to the wrong caller is refused rather than honoured.
 *
 * It is authenticated *and* encrypted with AES-256-GCM under an independent 32-byte programmatic key:
 *
 *  * a random 96-bit IV per encoding, so two identical pages never produce the same string;
 *  * the version byte and the module's own domain string are passed as additional authenticated data,
 *    so a cursor of another version, or of another purpose, cannot be replayed here even with the
 *    key;
 *  * the whole token is bounded before it is decrypted — length, alphabet, decoded size, version and
 *    payload shape — so a hostile string is refused without touching the key schedule;
 *  * the authentication tag is the only thing that decides whether the payload is real, and it is
 *    compared in constant time, so a tampered token is refused, never repaired;
 *  * an absolute expiry is inside the authenticated payload, checked against the injected clock, so
 *    the walk dies at 15 minutes from the first page however the client behaves;
 *  * the key is 32 bytes of its own programmatic material and is never derived from a credential, a
 *    subject HMAC, a guard fingerprint or a fixture handle.
 */

/** The one wire version this module writes and reads. */
export const TRANSCRIPT_CURSOR_VERSION = 2;

/** The absolute lifetime of one cursor, from the encoding of its first page: fifteen minutes. */
export const TRANSCRIPT_CURSOR_TTL_SECONDS = 15 * 60;

/** The exact key length AES-256-GCM takes. */
export const TRANSCRIPT_CURSOR_KEY_BYTES = 32;

/** A token longer than this cannot be one of ours, so it is refused before any decoding. */
const MAX_TOKEN_CHARACTERS = 1_024;

/** The largest committed visibility position a cursor may name: a bigint never reaches this. */
const MAX_SEQUENCE = 9_007_199_254_740_991;

/** The alphabet of the wire form: base64url without padding, as Node writes it. */
const TOKEN_ALPHABET = /^[A-Za-z0-9_-]+$/;

/** The endpoint shape a composition is configured with, so a token cannot carry another one. */
const ENDPOINT_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The domain its own key material is used in; also the additional authenticated data. */
const CURSOR_DOMAIN = 'teekirol.conversations/transcript-cursor';

/**
 * The authenticated owner tuple a cursor is bound to: the tenant, the credential principal, the
 * subject owner that principal resolved to and the endpoint the composition serves.
 *
 * The tuple is copied from the authenticated request and the locked rows, never from the cursor's own
 * claim about itself: a read compares the two and refuses a mismatch, so a cursor of another tenant,
 * another principal, another owner or another endpoint is not a candidate at all. The owner is
 * required for the same reason the principal is: one principal can resolve several subject owners
 * through its aliases, and a walk started by one of them is not the other's. The endpoint is part of
 * the tuple because a principal is bound immutably to exactly one endpoint, so a token minted by a
 * sibling surface of the same deployment cannot be continued here.
 *
 * The presented subject is deliberately *not* part of the tuple — it is proved again, under the row
 * locks, for every page. The identifiers are the trusted *canonical* shapes provisioning actually
 * writes: the company, principal and owner are any canonical UUID, because the schema pins no version
 * to them, while the conversation stays a canonical v4 like every public identifier.
 */
export interface TranscriptCursorOwner {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly endpoint: string;
}

/** The page size a walk was started with: one continuation inherits it. */
export const MIN_CURSOR_PAGE = 1;
export const MAX_CURSOR_PAGE = 100;

/** One decoded position. It is a fact about a page walk, and it grants nothing. */
export interface TranscriptCursorPosition {
  readonly version: typeof TRANSCRIPT_CURSOR_VERSION;
  readonly owner: TranscriptCursorOwner;
  readonly conversationId: string;
  /** The page size the walk was started with; a continuation without a size inherits it. */
  readonly pageSize: number;
  /** The committed visibility order the first page captured. No member above it is ever returned. */
  readonly watermark: bigint;
  /** The last committed position the previous page handed out; the next page reads strictly after. */
  readonly lastScanned: bigint;
  /** The instant the walk started, and the absolute instant it ends. */
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

/** Everything one encoding needs; the version, the tuple and the instants are added here. */
export interface TranscriptCursorEncoding {
  readonly owner: TranscriptCursorOwner;
  readonly conversationId: string;
  readonly pageSize: number;
  readonly watermark: bigint;
  readonly lastScanned: bigint;
}

/** Why a token was refused. Every one of them is a `400 invalid_cursor` at the wire. */
export type TranscriptCursorRefusal =
  | 'malformed'
  | 'unsupported_version'
  | 'expired'
  | 'owner_mismatch'
  | 'conversation_mismatch'
  | 'page_size_mismatch';

/** The typed answer of one decode: either the position, or the bounded reason it was refused. */
export type TranscriptCursorDecoding =
  | { readonly ok: true; readonly position: TranscriptCursorPosition }
  | { readonly ok: false; readonly reason: TranscriptCursorRefusal };

/** What a read must present for a cursor to belong to it. */
export interface TranscriptCursorBinding {
  readonly owner: TranscriptCursorOwner;
  readonly conversationId: string;
  /** The caller's explicit page size, or null to inherit the walk's own. */
  readonly pageSize: number | null;
}

export interface TranscriptCursorCodecOptions {
  /** The independent 32-byte programmatic key. Another length is refused here. */
  readonly key: Uint8Array;
  /** The injected server clock: expiry is judged against it, never against a caller's. */
  readonly now?: () => Date;
}

/** Whether this material is a cursor key: exactly 32 bytes of its own. */
export function isTranscriptCursorKey(key: unknown): key is Uint8Array {
  return key instanceof Uint8Array && key.length === TRANSCRIPT_CURSOR_KEY_BYTES;
}

/** Whether a caller's explicit size is one a walk may be started with. */
export function isCursorPageSize(pageSize: number): boolean {
  return Number.isInteger(pageSize) && pageSize >= MIN_CURSOR_PAGE && pageSize <= MAX_CURSOR_PAGE;
}

function isSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SEQUENCE;
}

/**
 * The authenticated payload, in one small fixed shape.
 *
 * A short array rather than an object: the encoding is the only thing that ever reads it, the field
 * order is the version's own, and there is no key a producing or consuming bug could disagree about.
 */
type CursorPayload = readonly [
  typeof TRANSCRIPT_CURSOR_VERSION,
  string,
  string,
  string,
  string,
  string,
  number,
  number,
  number,
  number,
  number,
];

export class TranscriptCursorCodec {
  private readonly key: Buffer;
  private readonly now: () => Date;

  constructor(options: TranscriptCursorCodecOptions) {
    if (!isTranscriptCursorKey(options.key)) {
      throw new TypeError(
        `a transcript cursor key must be exactly ${TRANSCRIPT_CURSOR_KEY_BYTES} independent bytes`,
      );
    }
    // A copy: the caller's buffer is never retained read-write by this codec.
    this.key = Buffer.from(options.key);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * The opaque token of one position.
   *
   * The walk's start is the moment of this call, and its end is exactly the fixed lifetime later, so
   * every page of one walk — including a continuation encoded from a decoded position — carries the
   * same absolute expiry rather than a sliding one.
   */
  encode(encoding: TranscriptCursorEncoding): string {
    const issuedAt = this.now();
    return this.encodeAt(encoding, issuedAt);
  }

  /** The same encoding at a named start: a continuation re-encodes the walk's own original start. */
  encodeAt(encoding: TranscriptCursorEncoding, issuedAt: Date): string {
    if (!isCanonicalUuidV4(encoding.conversationId)) {
      throw new TypeError('a cursor names a canonical conversation');
    }
    if (
      !isCanonicalUuid(encoding.owner.companyId) ||
      !isCanonicalUuid(encoding.owner.principalId) ||
      !isCanonicalUuid(encoding.owner.ownerId)
    ) {
      throw new TypeError('a cursor names a canonical owner tuple');
    }
    if (!ENDPOINT_PATTERN.test(encoding.owner.endpoint)) {
      throw new TypeError('a cursor names the endpoint its owner is bound to');
    }
    if (!isCursorPageSize(encoding.pageSize)) {
      throw new TypeError('a cursor carries a page size within its bound');
    }
    if (!Number.isSafeInteger(Number(encoding.watermark)) || encoding.watermark < 0n) {
      throw new TypeError('a cursor carries a committed watermark');
    }
    if (!Number.isSafeInteger(Number(encoding.lastScanned)) || encoding.lastScanned < 0n) {
      throw new TypeError('a cursor carries a last scanned position');
    }

    const payload: CursorPayload = [
      TRANSCRIPT_CURSOR_VERSION,
      encoding.owner.companyId,
      encoding.owner.principalId,
      encoding.owner.ownerId,
      encoding.owner.endpoint,
      encoding.conversationId,
      encoding.pageSize,
      Number(encoding.watermark),
      Number(encoding.lastScanned),
      issuedAt.getTime(),
      issuedAt.getTime() + TRANSCRIPT_CURSOR_TTL_SECONDS * 1_000,
    ];

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(this.additionalData());
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([TRANSCRIPT_CURSOR_VERSION]), iv, ciphertext, tag]).toString(
      'base64url',
    );
  }

  /**
   * One token, decoded for one exact read.
   *
   * The token is bounded, authenticated and then compared with the read it is presented to: the
   * owner tuple and the conversation have to be the ones the locked rows just proved, and an explicit
   * page size that differs from the walk's own is refused rather than honoured. Nothing here decides
   * authority — the caller has already done that, and does it again for every page.
   */
  decode(token: string, binding: TranscriptCursorBinding): TranscriptCursorDecoding {
    const decoded = this.decodeAuthenticated(token);
    if (decoded.ok === false) return decoded;

    const position = decoded.position;
    if (
      position.owner.companyId !== binding.owner.companyId ||
      position.owner.principalId !== binding.owner.principalId ||
      position.owner.ownerId !== binding.owner.ownerId ||
      position.owner.endpoint !== binding.owner.endpoint
    ) {
      return { ok: false, reason: 'owner_mismatch' };
    }
    // Compared as bytes so the difference between two identifiers is never a prefix oracle.
    if (!equalText(position.conversationId, binding.conversationId)) {
      return { ok: false, reason: 'conversation_mismatch' };
    }
    if (binding.pageSize !== null && binding.pageSize !== position.pageSize) {
      return { ok: false, reason: 'page_size_mismatch' };
    }
    return { ok: true, position };
  }

  /** The authenticated position of one token, before any comparison with a read. */
  decodeAuthenticated(token: string): TranscriptCursorDecoding {
    if (typeof token !== 'string') return { ok: false, reason: 'malformed' };
    // Bounded before anything is decoded: a hostile string never reaches the cipher.
    if (token.length === 0 || token.length > MAX_TOKEN_CHARACTERS) return { ok: false, reason: 'malformed' };
    if (!TOKEN_ALPHABET.test(token)) return { ok: false, reason: 'malformed' };

    const wire = Buffer.from(token, 'base64url');
    // The wire form is re-encoded and compared, so two spellings of one payload cannot both parse and
    // a truncated or padded string is refused instead of being silently reinterpreted.
    if (wire.toString('base64url') !== token) return { ok: false, reason: 'malformed' };
    if (wire.length < 1 + IV_BYTES + TAG_BYTES + 1) return { ok: false, reason: 'malformed' };

    const version = wire[0];
    if (version !== TRANSCRIPT_CURSOR_VERSION) return { ok: false, reason: 'unsupported_version' };

    const iv = wire.subarray(1, 1 + IV_BYTES);
    const tag = wire.subarray(wire.length - TAG_BYTES);
    const ciphertext = wire.subarray(1 + IV_BYTES, wire.length - TAG_BYTES);

    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(this.additionalData());
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // A wrong key, a flipped bit, a foreign tag: one answer, and no distinction between them.
      return { ok: false, reason: 'malformed' };
    }

    const position = this.parse(plaintext);
    if (position === null) return { ok: false, reason: 'malformed' };

    // The absolute expiry, judged on the injected clock. A walk that started in the future is not one
    // this process issued, and is refused on the same terms as an expired one.
    const at = this.now().getTime();
    if (!Number.isFinite(at)) return { ok: false, reason: 'malformed' };
    if (at >= position.expiresAt.getTime()) return { ok: false, reason: 'expired' };
    if (at < position.issuedAt.getTime()) return { ok: false, reason: 'malformed' };
    return { ok: true, position };
  }

  private additionalData(): Buffer {
    return Buffer.from(`${CURSOR_DOMAIN}:v${TRANSCRIPT_CURSOR_VERSION}`, 'utf8');
  }

  /** The strict shape of one payload: every field, its type and its bound, or nothing. */
  private parse(plaintext: Buffer): TranscriptCursorPosition | null {
    let value: unknown;
    try {
      value = JSON.parse(plaintext.toString('utf8'));
    } catch {
      return null;
    }
    if (!Array.isArray(value) || value.length !== 11) return null;
    const [
      version,
      companyId,
      principalId,
      ownerId,
      endpoint,
      conversationId,
      pageSize,
      watermark,
      lastScanned,
      issuedAt,
      expiresAt,
    ] = value as unknown[];
    if (version !== TRANSCRIPT_CURSOR_VERSION) return null;
    // The conversation is the public identifier and stays a canonical v4; the company, principal and
    // owner are the trusted identifiers provisioning writes, which carry no pinned version.
    if (typeof conversationId !== 'string' || !isCanonicalUuidV4(conversationId)) return null;
    if (typeof companyId !== 'string' || !isCanonicalUuid(companyId)) return null;
    if (typeof principalId !== 'string' || !isCanonicalUuid(principalId)) return null;
    if (typeof ownerId !== 'string' || !isCanonicalUuid(ownerId)) return null;
    if (typeof endpoint !== 'string' || !ENDPOINT_PATTERN.test(endpoint)) return null;
    if (typeof pageSize !== 'number' || !isCursorPageSize(pageSize)) return null;
    if (!isSequence(watermark) || !isSequence(lastScanned)) return null;
    if (lastScanned > watermark) return null;
    if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt)) return null;
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null;
    // The lifetime is absolute and fixed: a payload whose own two instants disagree about it did not
    // come from this codec, whatever key authenticated it.
    if (expiresAt - issuedAt !== TRANSCRIPT_CURSOR_TTL_SECONDS * 1_000) return null;
    return {
      version: TRANSCRIPT_CURSOR_VERSION,
      owner: { companyId, principalId, ownerId, endpoint },
      conversationId,
      pageSize,
      watermark: BigInt(watermark),
      lastScanned: BigInt(lastScanned),
      issuedAt: new Date(issuedAt),
      expiresAt: new Date(expiresAt),
    };
  }
}

/** Constant-time comparison of two identifiers of equal length. */
function equalText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
