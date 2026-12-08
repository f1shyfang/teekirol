import { constantTimeEqualHex, hmacSha256Hex } from './web-crypto.js';
import type { CallbackAuthentication, EmailCallbackAuthenticator, EmailCallbackRequest } from './ports.js';
import { readHeader } from './headers.js';

/**
 * Fixture authenticator for provider callbacks.
 *
 * No inbound email provider is selected for the pilot, so this implements a scheme any of
 * the usual candidates offer: an HMAC-SHA256 signature over the callback timestamp and the
 * exact raw body. It exists to let the adapter, the route and the tests run against a
 * provider port. A real provider is wired by implementing `EmailCallbackAuthenticator`
 * (or configuring this one with that provider's header names) and requires provider-backed
 * evidence at the launch gate.
 *
 * Rules enforced here:
 * - a missing or malformed timestamp is rejected before the signature is computed;
 * - a timestamp outside the replay window is rejected, so a captured callback cannot be
 *   replayed as a second inbound message;
 * - the signature is compared in constant time over the raw bytes, never a parsed body.
 */

export interface HmacAuthenticatorOptions {
  /** Identifier recorded on the delivery, e.g. the provider name. */
  readonly signerId: string;
  /** Shared secret. Supplied by configuration; never logged or recorded. */
  readonly secret: string;
  /** Header carrying the unix-seconds timestamp. Default `x-teekirol-timestamp`. */
  readonly timestampHeader?: string;
  /** Header carrying `sha256=<hex>`. Default `x-teekirol-signature`. */
  readonly signatureHeader?: string;
  /** Accepted clock skew in seconds. Default 300. */
  readonly toleranceSeconds?: number;
}

export const DEFAULT_TIMESTAMP_HEADER = 'x-teekirol-timestamp';
export const DEFAULT_SIGNATURE_HEADER = 'x-teekirol-signature';
export const DEFAULT_TOLERANCE_SECONDS = 300;

const SIGNATURE_PATTERN = /^sha256=([a-f0-9]{64})$/;

/** The string a provider signs: `<unix-seconds>.<raw body>`. */
export function signingPayload(timestampSeconds: string, rawBody: string): string {
  return `${timestampSeconds}.${rawBody}`;
}

/** Produces the `sha256=<hex>` header value a fixture provider sends. */
export async function signCallback(secret: string, timestampSeconds: string, rawBody: string): Promise<string> {
  const signature = await hmacSha256Hex(secret, signingPayload(timestampSeconds, rawBody));
  return `sha256=${signature}`;
}

export class HmacCallbackAuthenticator implements EmailCallbackAuthenticator {
  private readonly options: Required<HmacAuthenticatorOptions>;

  constructor(options: HmacAuthenticatorOptions) {
    this.options = {
      timestampHeader: DEFAULT_TIMESTAMP_HEADER,
      signatureHeader: DEFAULT_SIGNATURE_HEADER,
      toleranceSeconds: DEFAULT_TOLERANCE_SECONDS,
      ...options,
    };
  }

  async authenticate(request: EmailCallbackRequest, now: string): Promise<CallbackAuthentication> {
    const rawTimestamp = readHeader(request, this.options.timestampHeader);
    if (rawTimestamp === undefined) {
      return reject('timestamp_missing', `callback has no ${this.options.timestampHeader} header`);
    }
    if (!/^[0-9]{1,12}$/.test(rawTimestamp)) {
      return reject('timestamp_invalid', 'callback timestamp is not unix seconds');
    }

    const nowSeconds = Math.floor(Date.parse(now) / 1000);
    if (!Number.isFinite(nowSeconds)) {
      return reject('timestamp_invalid', `cannot evaluate the callback timestamp against ${JSON.stringify(now)}`);
    }
    const skewSeconds = Math.abs(nowSeconds - Number(rawTimestamp));
    if (skewSeconds > this.options.toleranceSeconds) {
      return reject(
        'timestamp_stale',
        `callback is ${skewSeconds}s outside the ${this.options.toleranceSeconds}s replay window`,
      );
    }

    const rawSignature = readHeader(request, this.options.signatureHeader);
    if (rawSignature === undefined) {
      return reject('signature_missing', `callback has no ${this.options.signatureHeader} header`);
    }
    const matched = SIGNATURE_PATTERN.exec(rawSignature.toLowerCase());
    if (matched === null || matched[1] === undefined) {
      return reject('signature_mismatch', 'callback signature is not sha256=<hex>');
    }

    const expected = await hmacSha256Hex(this.options.secret, signingPayload(rawTimestamp, request.rawBody));
    if (!constantTimeEqualHex(expected, matched[1])) {
      return reject('signature_mismatch', 'callback signature does not match the signed body');
    }

    return { kind: 'authenticated', signerId: this.options.signerId, verifiedAt: now };
  }
}

function reject(code: Extract<CallbackAuthentication, { kind: 'rejected' }>['code'], detail: string): CallbackAuthentication {
  return { kind: 'rejected', code, detail };
}
