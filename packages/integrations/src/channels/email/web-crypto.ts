/**
 * Small crypto helpers built on Web Crypto.
 *
 * `packages/integrations` declares no devDependencies (shared manifests are owned
 * centrally), so `@types/node` is not resolvable here. Web Crypto is a runtime global in
 * Node 22+, and the two globals used are declared narrowly and module-locally: this
 * avoids ambient module declarations that would collide with `@types/node` if it is
 * added later.
 */

interface SubtleCryptoLike {
  importKey(
    format: 'raw',
    keyData: Uint8Array,
    algorithm: { name: string; hash: string },
    extractable: boolean,
    keyUsages: string[],
  ): Promise<unknown>;
  sign(algorithm: { name: string }, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  digest(algorithm: { name: string }, data: Uint8Array): Promise<ArrayBuffer>;
}

declare const crypto: { readonly subtle: SubtleCryptoLike };
declare const TextEncoder: new () => { encode(input?: string): Uint8Array };

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** Length of the UTF-8 encoding of `input`, in bytes. */
export function utf8ByteLength(input: string): number {
  return new TextEncoder().encode(input).length;
}

/** sha256 of the UTF-8 encoding of `input`, as lowercase hex. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest({ name: 'SHA-256' }, new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

/** HMAC-SHA256 of the UTF-8 encoding of `input`, as lowercase hex. */
export async function hmacSha256Hex(secret: string, input: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign({ name: 'HMAC' }, key, new TextEncoder().encode(input));
  return toHex(new Uint8Array(signature));
}

/**
 * Compares two hex strings without an early exit, so a caller cannot learn the expected
 * signature byte by byte from response timing.
 */
export function constantTimeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
