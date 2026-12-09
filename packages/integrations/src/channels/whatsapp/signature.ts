import { constantTimeEquals, hmacSha256, toHex, utf8Encode } from './sha256.js';
import { readQueryValue, type RawCallbackRequest } from './http.js';

/**
 * Callback authentication for the WhatsApp Cloud API transport.
 *
 * The provider signs each webhook body with the app secret:
 * `X-Hub-Signature-256: sha256=<hex hmac of the raw body>`. A callback that does not
 * carry a matching signature is not a customer message, so it is rejected before any
 * delivery record, case event or reply is created.
 */

export const WHATSAPP_SIGNATURE_HEADER = 'x-hub-signature-256';

const SIGNATURE_PREFIX = 'sha256=';

export type SignatureFailureReason =
  | 'missing_secret'
  | 'missing_signature'
  | 'malformed_signature'
  | 'signature_mismatch';

export type WebhookAuthentication =
  | { readonly authenticated: true }
  | { readonly authenticated: false; readonly reason: SignatureFailureReason; readonly detail: string };

export interface SignatureVerificationInput {
  /** The body exactly as received. */
  readonly rawBody: string;
  readonly signatureHeader: string | undefined;
  /** The app secret; when it is absent the adapter fails closed. */
  readonly appSecret: string | undefined;
}

/** Produce the header value the provider would send for this body. */
export function signCallbackBody(rawBody: string, appSecret: string): string {
  return `${SIGNATURE_PREFIX}${toHex(hmacSha256(utf8Encode(appSecret), utf8Encode(rawBody)))}`;
}

/** Verify a callback signature over the raw body. */
export function verifyCallbackSignature(input: SignatureVerificationInput): WebhookAuthentication {
  if (input.appSecret === undefined || input.appSecret === '') {
    return {
      authenticated: false,
      reason: 'missing_secret',
      detail: 'no app secret is configured, so no callback can be authenticated',
    };
  }
  const header = input.signatureHeader?.trim();
  if (header === undefined || header === '') {
    return { authenticated: false, reason: 'missing_signature', detail: 'the callback carried no signature header' };
  }
  const prefix = header.slice(0, SIGNATURE_PREFIX.length).toLowerCase();
  const provided = header.slice(SIGNATURE_PREFIX.length);
  if (prefix !== SIGNATURE_PREFIX || !/^[a-f0-9]{64}$/i.test(provided)) {
    return {
      authenticated: false,
      reason: 'malformed_signature',
      detail: 'the signature header must be sha256=<64 hex characters>',
    };
  }
  const expected = toHex(hmacSha256(utf8Encode(input.appSecret), utf8Encode(input.rawBody)));
  if (!constantTimeEquals(expected, provided.toLowerCase())) {
    return {
      authenticated: false,
      reason: 'signature_mismatch',
      detail: 'the signature does not match the raw body under the configured app secret',
    };
  }
  return { authenticated: true };
}

export type SubscriptionHandshake =
  | { readonly ok: true; readonly challenge: string }
  | {
      readonly ok: false;
      readonly reason: 'unsupported_mode' | 'missing_challenge' | 'verify_token_mismatch' | 'no_verify_token';
      readonly detail: string;
    };

/**
 * The `GET` subscription handshake the provider performs once per endpoint.
 *
 * This is not a customer event: a successful handshake returns the challenge only and
 * writes nothing. A mismatch must answer 403 so the subscription is not created.
 */
export function verifySubscriptionHandshake(input: {
  readonly request: RawCallbackRequest;
  readonly expectedVerifyToken: string | undefined;
}): SubscriptionHandshake {
  if (input.expectedVerifyToken === undefined || input.expectedVerifyToken === '') {
    return { ok: false, reason: 'no_verify_token', detail: 'no verify token is configured for this endpoint' };
  }
  const mode = readQueryValue(input.request.query, 'hub.mode');
  if (mode !== 'subscribe') {
    return { ok: false, reason: 'unsupported_mode', detail: `hub.mode must be subscribe, received ${String(mode)}` };
  }
  const token = readQueryValue(input.request.query, 'hub.verify_token');
  if (token !== input.expectedVerifyToken) {
    return { ok: false, reason: 'verify_token_mismatch', detail: 'hub.verify_token does not match the configured token' };
  }
  const challenge = readQueryValue(input.request.query, 'hub.challenge');
  if (challenge === undefined || challenge === '') {
    return { ok: false, reason: 'missing_challenge', detail: 'the handshake carried no hub.challenge' };
  }
  return { ok: true, challenge };
}
