import { z } from 'zod';

import { constantTimeEqualHex, sha256HexBytes, signBytes } from './hmac.js';

/**
 * Authentication of the fixture merchant's reply callback.
 *
 * A callback is authenticated in layers, and each layer is independent:
 *
 * 1. transport — the fixture provider signs `<timestamp>.<raw bytes>` with `sha256=<hex>`,
 *    exactly the shape the baseline email authenticator uses, and the body is checked for
 *    size and freshness before the signature is computed. The signature is computed over
 *    the bytes that arrived, never over a decoded and re-encoded string, because decoding
 *    can strip or normalise a byte-order mark and change the prefix the signature covers;
 * 2. payload — the bytes must be strict UTF-8, and the decoded text a strict schema.
 *    Anything else is refused, and a validation error names the field, never its value or
 *    an unrecognised key the caller invented;
 * 3. tenant — the account the callback claims must be the configured account, and the
 *    tenant is that configured account, never a value the caller supplies;
 * 4. merchant principal — a second proof, with a separate secret, over the timestamp, the
 *    configured account and the payload digest. A provider signature proves delivery; only
 *    this proof names which merchant is answering.
 *
 * Rejections return before any store write, so a bad callback has no side effect. A
 * callback that authenticates but does not correlate with a live intent is quarantined by
 * the coordinator — recorded, unread and unactionable — rather than refused, so the
 * provider is not asked to retry a message that was delivered.
 */

export const MERCHANT_CALLBACK_PATH = '/coordination/merchant-callback';

export const CALLBACK_TIMESTAMP_HEADER = 'x-teekirol-timestamp';
export const CALLBACK_SIGNATURE_HEADER = 'x-teekirol-signature';
export const CALLBACK_MERCHANT_PROOF_HEADER = 'x-teekirol-merchant-proof';

export const DEFAULT_CALLBACK_MAX_BYTES = 16 * 1024;
export const DEFAULT_CALLBACK_TOLERANCE_SECONDS = 300;

export interface MerchantCallbackConfig {
  /** The configured mailbox/account the tenant is derived from. */
  readonly accountRef: string;
  /** Provider transport secret, used for the `sha256=<hex>` signature. */
  readonly relaySecret: string;
  /** The one sandbox-authenticated merchant principal allowed to answer. */
  readonly merchantPrincipalRef: string;
  /** Separate merchant secret, bound to the account and the payload. */
  readonly merchantSecret: string;
  readonly maxBytes: number;
  readonly toleranceSeconds: number;
}

/**
 * The narrow callback body.
 *
 * Every field is an opaque reference except the display text, which is never used to
 * decide identity. There is deliberately no case id, no routing field and no free-form
 * instruction: a callback cannot link an account or redirect contact.
 */
export const merchantCallbackPayloadSchema = z
  .object({
    eventId: z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/),
    accountRef: z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/),
    merchantPrincipalRef: z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/),
    /** The opaque handle from the reply address; the only correlation input. */
    replyHandle: z.string().regex(/^[A-Za-z0-9_-]{24,120}$/),
    threadRef: z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/),
    receivedAt: z.string().datetime({ offset: true }),
    /** Display only. A name here proves nothing and is never trusted. */
    fromDisplayName: z.string().min(1).max(200),
    body: z.string().min(1).max(4000),
  })
  .strict();

export type MerchantCallbackPayload = z.infer<typeof merchantCallbackPayloadSchema>;

export type MerchantCallbackResult =
  | {
      readonly kind: 'authenticated';
      readonly payload: MerchantCallbackPayload;
      /** sha256 of the exact bytes received; the provider payload is never stored. */
      readonly payloadDigest: string;
    }
  | {
      readonly kind: 'rejected';
      readonly status: 400 | 401 | 413;
      readonly code: string;
      readonly detail: string;
    };

export interface MerchantCallbackRequest {
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Bytes exactly as received. A parsed body is never used for verification. */
  readonly rawBody?: Uint8Array | string;
}

/** The string a provider signs: `<unix-seconds>.`, followed by the raw bytes. */
export function callbackSigningPayload(timestampSeconds: string, rawBody: string): string {
  return `${timestampSeconds}.${rawBody}`;
}

/** The string the merchant principal signs: account and payload digest, at `timestamp`. */
export function merchantProofPayload(
  timestampSeconds: string,
  accountRef: string,
  payloadDigest: string,
): string {
  return `${timestampSeconds}.${accountRef}.${payloadDigest}`;
}

/** The `sha256=<hex>` signature a fixture provider sends for `rawBody` at `timestampSeconds`. */
export function signCallbackBody(secret: string, timestampSeconds: string, rawBody: string): string {
  const bytes = new TextEncoder().encode(rawBody);
  return `sha256=${signBytes(secret, `${timestampSeconds}.`, bytes)}`;
}

/** The merchant principal proof for the same callback. */
export function signMerchantProof(
  secret: string,
  timestampSeconds: string,
  accountRef: string,
  payloadDigest: string,
): string {
  return `sha256=${signBytes(
    secret,
    `${timestampSeconds}.${accountRef}.${payloadDigest}`,
    new Uint8Array(),
  )}`;
}

const SIGNATURE_PATTERN = /^sha256=([a-f0-9]{64})$/;

/**
 * One header value, or `null` when it is absent or ambiguous.
 *
 * A header that arrives twice is ambiguous: two proxies, two signatures or a caller
 * appending its own value must not be resolved by picking the first one.
 */
function readSingleHeader(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  name: string,
): string | null {
  const values = new Set<string>();
  for (const key of [name, name.toLowerCase()]) {
    const value = headers[key];
    if (value === undefined) continue;
    if (typeof value === 'string') {
      if (value !== '') values.add(value);
    } else {
      for (const entry of value) if (entry !== '') values.add(entry);
    }
  }
  if (values.size !== 1) return null;
  return [...values][0] ?? null;
}

function reject(status: 400 | 401 | 413, code: string, detail: string): MerchantCallbackResult {
  return { kind: 'rejected', status, code, detail };
}

/**
 * A validation message that names the field and nothing else.
 *
 * The raw issue text can carry a caller-supplied key or value — an unrecognised JSON key
 * appears verbatim in a zod message — so only the path is reported.
 */
function scrubbedIssues(issues: readonly { readonly path: readonly (string | number)[] }[]): string {
  const paths = new Set<string>();
  for (const issue of issues) {
    const path = issue.path.length === 0 ? '$' : `$.${issue.path.join('.')}`;
    paths.add(path);
  }
  return [...paths].sort().join(', ');
}

/**
 * Authenticate one callback over its raw bytes.
 *
 * `now` is passed in rather than read, so the freshness window is testable.
 */
export function verifyMerchantCallback(
  config: MerchantCallbackConfig,
  request: MerchantCallbackRequest,
  now: string,
): MerchantCallbackResult {
  const raw = request.rawBody;
  if (
    raw === undefined ||
    (typeof raw === 'string' && raw.length === 0) ||
    (raw instanceof Uint8Array && raw.length === 0)
  ) {
    return reject(400, 'payload_missing', 'the callback has no body to authenticate');
  }
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
  if (bytes.length > config.maxBytes) {
    return reject(413, 'payload_too_large', `the callback exceeds ${config.maxBytes} bytes`);
  }

  const headers = request.headers;
  if (headers === undefined) {
    return reject(401, 'headers_missing', 'the callback has no headers to authenticate');
  }
  const timestamp = readSingleHeader(headers, CALLBACK_TIMESTAMP_HEADER);
  if (timestamp === null || !/^[0-9]{1,12}$/.test(timestamp)) {
    return reject(
      401,
      'timestamp_invalid',
      `the callback needs one ${CALLBACK_TIMESTAMP_HEADER} header in unix seconds`,
    );
  }
  const nowSeconds = Math.floor(Date.parse(now) / 1000);
  if (!Number.isFinite(nowSeconds)) {
    return reject(401, 'timestamp_invalid', 'the server clock is not usable');
  }
  const skew = Math.abs(nowSeconds - Number(timestamp));
  if (skew > config.toleranceSeconds) {
    return reject(401, 'timestamp_stale', `the callback is outside the ${config.toleranceSeconds}s window`);
  }

  const signature = readSingleHeader(headers, CALLBACK_SIGNATURE_HEADER);
  const matched = signature === null ? null : SIGNATURE_PATTERN.exec(signature.toLowerCase());
  if (matched === null || matched[1] === undefined) {
    return reject(
      401,
      'signature_missing',
      `the callback needs one ${CALLBACK_SIGNATURE_HEADER} header as sha256=<hex>`,
    );
  }
  // Over the exact bytes, with only the timestamp prefix encoded separately.
  const expectedSignature = signBytes(config.relaySecret, `${timestamp}.`, bytes);
  if (!constantTimeEqualHex(expectedSignature, matched[1])) {
    return reject(401, 'signature_mismatch', 'the callback signature does not match the bytes received');
  }

  // Only now is the payload decoded: strict UTF-8, with a byte-order mark kept as a
  // character rather than silently removed.
  let rawBody: string;
  try {
    rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return reject(400, 'payload_not_utf8', 'the callback body is not valid UTF-8');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    return reject(400, 'payload_not_json', 'the callback body is not JSON');
  }
  const payload = merchantCallbackPayloadSchema.safeParse(parsed);
  if (!payload.success) {
    return reject(400, 'payload_invalid', `the callback body is invalid at: ${scrubbedIssues(payload.error.issues)}`);
  }

  // The tenant is the configured account. A body that names another one is not a different
  // tenant: it is a callback this deployment cannot accept.
  if (payload.data.accountRef !== config.accountRef) {
    return reject(401, 'unknown_account', 'the callback names an account this deployment does not serve');
  }

  const payloadDigest = `sha256:${sha256HexBytes(bytes)}`;
  const proof = readSingleHeader(headers, CALLBACK_MERCHANT_PROOF_HEADER);
  const matchedProof = proof === null ? null : SIGNATURE_PATTERN.exec(proof.toLowerCase());
  if (matchedProof === null || matchedProof[1] === undefined) {
    return reject(
      401,
      'merchant_proof_missing',
      `the callback needs one ${CALLBACK_MERCHANT_PROOF_HEADER} header as sha256=<hex>`,
    );
  }
  const expectedProof = signBytes(
    config.merchantSecret,
    `${timestamp}.${config.accountRef}.${payloadDigest}`,
    new Uint8Array(),
  );
  if (!constantTimeEqualHex(expectedProof, matchedProof[1])) {
    return reject(401, 'merchant_proof_mismatch', 'the merchant proof does not match this account and payload');
  }
  if (payload.data.merchantPrincipalRef !== config.merchantPrincipalRef) {
    // The proof authenticated the principal it names; this deployment expects another one,
    // so the message cannot be attributed to the directory entry it would resolve to.
    return reject(401, 'merchant_principal_unexpected', 'the authenticated principal is not the configured merchant');
  }

  return { kind: 'authenticated', payload: payload.data, payloadDigest };
}
