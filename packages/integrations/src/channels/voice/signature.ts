import type { CallbackSignatureInput, CallbackSignatureVerifier } from './types.js';

/**
 * Callback signature helpers.
 *
 * Signatures use HMAC-SHA256 over `<timestamp>\n<rawBody>`, encoded as lowercase hex
 * and sent as `v1=<hex>` in `x-voice-signature`, with the credential selected by
 * `x-voice-key-id` and unix seconds in `x-voice-timestamp`. Binding the timestamp into
 * the signed payload is what makes the freshness window meaningful: an old body cannot
 * be replayed with a new timestamp.
 *
 * Web Crypto is read from the global object rather than imported from a Node module,
 * so this package needs no Node type declarations of its own and the same code works
 * in any runtime that provides `globalThis.crypto.subtle`.
 */

interface WebCryptoSubtle {
  importKey(
    format: 'raw',
    keyData: Uint8Array,
    algorithm: { name: string; hash: string },
    extractable: boolean,
    usages: readonly string[],
  ): Promise<unknown>;
  sign(algorithm: string, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

interface WebCryptoLike {
  readonly subtle: WebCryptoSubtle;
}

interface TextEncoderLike {
  encode(input: string): Uint8Array;
}

function subtleCrypto(): WebCryptoSubtle {
  const crypto = (globalThis as unknown as { crypto?: WebCryptoLike }).crypto;
  if (!crypto || !crypto.subtle) {
    throw new Error('voice channel: Web Crypto is required to verify callback signatures');
  }
  return crypto.subtle;
}

function textEncoder(): TextEncoderLike {
  const Encoder = (globalThis as unknown as { TextEncoder?: new () => TextEncoderLike }).TextEncoder;
  if (!Encoder) {
    throw new Error('voice channel: TextEncoder is required to verify callback signatures');
  }
  return new Encoder();
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** Lowercase hex HMAC-SHA256 of `message` under `secret`. */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = textEncoder();
  const subtle = subtleCrypto();
  const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const signature = await subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(new Uint8Array(signature));
}

/**
 * Compares two hex digests without leaking where they differ.
 *
 * A length difference is compared by value only, because the length of a digest is not
 * secret; the byte comparison itself never exits early.
 */
export function constantTimeHexEquals(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return difference === 0;
}

/** The payload a signature covers. */
export function signedPayload(timestamp: number, rawBody: string): string {
  return `${timestamp}\n${rawBody}`;
}

/** The HMAC-SHA256 verifier used unless a provider supplies its own scheme. */
export class HmacSha256SignatureVerifier implements CallbackSignatureVerifier {
  async verify(input: CallbackSignatureInput): Promise<boolean> {
    const expected = await hmacSha256Hex(input.secret, signedPayload(input.timestamp, input.rawBody));
    return constantTimeHexEquals(expected, input.signature);
  }
}

/**
 * Produce the signature headers for a body.
 *
 * Used by the fixture transport to sign the callbacks it emits, and by the channel's
 * own tests. It is exported because a self-hosted provider simulator needs to sign
 * what it sends; production code receives signatures and never creates them.
 */
export async function signCallbackBody(input: {
  keyId: string;
  secret: string;
  timestamp: number;
  rawBody: string;
}): Promise<{ readonly keyId: string; readonly timestamp: number; readonly signature: string }> {
  const digest = await hmacSha256Hex(input.secret, signedPayload(input.timestamp, input.rawBody));
  return { keyId: input.keyId, timestamp: input.timestamp, signature: digest };
}

/** Header names the channel reads. Names are matched case-insensitively. */
export const SIGNATURE_HEADER = 'x-voice-signature';
export const KEY_ID_HEADER = 'x-voice-key-id';
export const TIMESTAMP_HEADER = 'x-voice-timestamp';

/** The `v1=<hex>` signature form. Any other algorithm is refused, never downgraded. */
const SIGNATURE_PATTERN = /^v1=([a-f0-9]{64})$/;

export type ParsedSignatureHeaders =
  | {
      readonly kind: 'ok';
      readonly keyId: string;
      readonly timestamp: number;
      readonly signature: string;
    }
  | { readonly kind: 'missing'; readonly detail: string }
  | { readonly kind: 'malformed_signature'; readonly detail: string }
  | { readonly kind: 'malformed_timestamp'; readonly detail: string };

export function headerValue(headers: Readonly<Record<string, string>>, name: string): string | null {
  const direct = headers[name];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** Reads the three signature headers. Presence and format only; nothing is trusted. */
export function parseSignatureHeaders(headers: Readonly<Record<string, string>>): ParsedSignatureHeaders {
  const signatureHeader = headerValue(headers, SIGNATURE_HEADER);
  const keyId = headerValue(headers, KEY_ID_HEADER);
  const timestampHeader = headerValue(headers, TIMESTAMP_HEADER);
  const missing = [
    signatureHeader === null ? SIGNATURE_HEADER : null,
    keyId === null ? KEY_ID_HEADER : null,
    timestampHeader === null ? TIMESTAMP_HEADER : null,
  ].filter((name): name is string => name !== null);
  if (missing.length > 0) {
    return { kind: 'missing', detail: `missing signature headers: ${missing.join(', ')}` };
  }

  const signatureMatch = SIGNATURE_PATTERN.exec(signatureHeader ?? '');
  if (!signatureMatch) {
    return { kind: 'malformed_signature', detail: 'the signature header is not v1=<sha256 hex>' };
  }

  if (!/^[0-9]{1,12}$/.test(timestampHeader ?? '')) {
    return { kind: 'malformed_timestamp', detail: 'the timestamp header is not unix seconds' };
  }

  return {
    kind: 'ok',
    keyId: keyId as string,
    timestamp: Number(timestampHeader),
    signature: signatureMatch[1],
  };
}
