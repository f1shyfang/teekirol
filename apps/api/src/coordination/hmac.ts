import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Digest helpers for the fixture merchant boundary.
 *
 * The web chat session id and the callback secrets never leave the server: the session is
 * reduced to a one-way binding, and the two callback proofs are compared in constant time.
 * The signing shape matches the baseline email authenticator — `sha256=<hex>` over
 * `<unix-seconds>.<raw body>` — so the fixture provider and any future provider
 * authenticator agree on what a signature covers.
 *
 * The callback signature is computed over the bytes that arrived, not over a decoded
 * string: decoding can normalise a byte-order mark or a stray encoding and change the
 * prefix the signature covers. `hmacSha256HexBytes` is the primitive the boundary uses;
 * the string variant exists for the local signing helpers that build a fixture request.
 */

/** HMAC-SHA256 over UTF-8, as lowercase hex. */
export function hmacSha256Hex(secret: string, input: string): string {
  return createHmac('sha256', secret).update(input, 'utf8').digest('hex');
}

/** HMAC-SHA256 over the exact bytes, as lowercase hex. */
export function hmacSha256HexBytes(secret: string, ...parts: readonly Uint8Array[]): string {
  const hmac = createHmac('sha256', secret);
  for (const part of parts) hmac.update(Buffer.from(part));
  return hmac.digest('hex');
}

/** A string joined to the bytes that follow it, without a copy of the whole payload. */
export function signBytes(secret: string, prefix: string, body: Uint8Array): string {
  return hmacSha256HexBytes(secret, new TextEncoder().encode(prefix), body);
}

/** sha256 over arbitrary bytes, as lowercase hex. */
export function sha256HexBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

/** Compares two hex strings without an early exit. */
export function constantTimeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length || left.length === 0) return false;
  if (!/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

/**
 * A one-way binding for a browser chat session.
 *
 * Consent is stored against this value instead of the session id: the record can show which
 * conversation granted a grant, cannot be replayed as a bearer credential, and cannot be
 * turned back into the cookie value. `sb:` keeps it inside the shared reference shape.
 */
export function sessionBindingFor(sessionId: string): string {
  return `sb:${createHash('sha256').update(`teekirol.session-binding.v1:${sessionId}`, 'utf8').digest('hex')}`;
}
