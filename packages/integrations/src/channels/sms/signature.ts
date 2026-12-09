import type { SmsHmac, SmsReplayGuard, SmsSigningSecretResolver } from './ports.js';
import type { SmsCallbackEnvelope, SmsRejectionReason, SmsSignatureScheme } from './types.js';

/**
 * Callback authentication.
 *
 * An SMS callback arrives from the provider's network, not from the customer, so the
 * adapter has to establish that the request really came from the provider before it reads
 * a single field. The checks are, in order:
 *
 * 1. the signature, timestamp and nonce headers are present;
 * 2. the signature version is one this deployment accepts;
 * 3. the signed timestamp is inside the scheme's skew window;
 * 4. the HMAC of the exact raw body matches, compared in constant time;
 * 5. the nonce has not been used before.
 *
 * The nonce is consumed only after the signature verifies, so an unauthenticated caller
 * cannot burn a nonce and make the provider's real delivery look replayed.
 */

export type SmsAuthenticationReason = Extract<
  SmsRejectionReason,
  'missing_signature' | 'unknown_secret' | 'signature_mismatch' | 'stale_timestamp' | 'unsupported_signature_version' | 'replayed_delivery'
>;

export type SmsAuthenticationResult =
  | {
      readonly kind: 'authenticated';
      readonly providerId: string;
      readonly secretId: string;
      readonly issuedAt: string;
      readonly nonce: string;
    }
  | { readonly kind: 'unauthenticated'; readonly reason: SmsAuthenticationReason; readonly detail: string };

export interface SmsAuthenticationInput {
  readonly envelope: SmsCallbackEnvelope;
  readonly scheme: SmsSignatureScheme;
  readonly providerId: string;
  readonly secretId: string;
  readonly secrets: SmsSigningSecretResolver;
  readonly hmac: SmsHmac;
  readonly replay: SmsReplayGuard;
  /** The adapter's clock at receipt, RFC 3339. */
  readonly now: string;
}

function headerValue(headers: SmsCallbackEnvelope['headers'], name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return value[0];
    return value;
  }
  return undefined;
}

/**
 * Splits an optional `<version>=` prefix from a provider signature value.
 *
 * Providers commonly send `v1=<digest>`; the prefix is a version claim, not part of the
 * digest, and a mismatch is refused instead of being ignored.
 */
export function splitSignaturePrefix(value: string): { readonly prefix?: string; readonly digest: string } {
  const separator = value.indexOf('=');
  if (separator <= 0) return { digest: value.trim() };
  return { prefix: value.slice(0, separator).trim(), digest: value.slice(separator + 1).trim() };
}

/**
 * Compare two secrets without an early exit, so a wrong signature cannot be recovered by
 * timing. Length is compared first only to keep the loop bounded.
 */
export function timingSafeEqual(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length === right.length ? 0 : 1;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

/**
 * Parses a signed timestamp: RFC 3339, or an integer epoch in seconds or milliseconds.
 * Returns `null` for anything unreadable, which the caller treats as a refusal.
 */
export function parseSignedTimestamp(value: string): number | null {
  const trimmed = value.trim();
  if (/^[0-9]{10}$/.test(trimmed)) return Number(trimmed) * 1000;
  if (/^[0-9]{13}$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export async function authenticateSmsCallback(input: SmsAuthenticationInput): Promise<SmsAuthenticationResult> {
  const { envelope, scheme } = input;
  const signatureHeader = headerValue(envelope.headers, scheme.headers.signature);
  const timestampHeader = headerValue(envelope.headers, scheme.headers.timestamp);
  const nonceHeader = headerValue(envelope.headers, scheme.headers.nonce);

  if (!signatureHeader || !timestampHeader || !nonceHeader) {
    return {
      kind: 'unauthenticated',
      reason: 'missing_signature',
      detail: `the callback is missing one of the ${scheme.headers.signature}, ${scheme.headers.timestamp} or ${scheme.headers.nonce} headers`,
    };
  }

  const { prefix, digest } = splitSignaturePrefix(signatureHeader);
  const versionHeader = scheme.headers.version ? headerValue(envelope.headers, scheme.headers.version) : undefined;
  const claimedVersion = versionHeader ?? prefix;
  if (scheme.requiredVersion && claimedVersion !== scheme.requiredVersion) {
    return {
      kind: 'unauthenticated',
      reason: 'unsupported_signature_version',
      detail: `signature version ${JSON.stringify(claimedVersion)} is not ${scheme.requiredVersion}`,
    };
  }

  const issuedAtMs = parseSignedTimestamp(timestampHeader);
  if (issuedAtMs === null) {
    return { kind: 'unauthenticated', reason: 'stale_timestamp', detail: 'the signed timestamp is unreadable' };
  }
  const skewMs = Math.abs(Date.parse(input.now) - issuedAtMs);
  if (skewMs > scheme.maxSkewSeconds * 1000) {
    return {
      kind: 'unauthenticated',
      reason: 'stale_timestamp',
      detail: `the callback is ${Math.round(skewMs / 1000)}s outside the ${scheme.maxSkewSeconds}s window`,
    };
  }

  const secret = await input.secrets.resolve(input.secretId);
  if (!secret) {
    return {
      kind: 'unauthenticated',
      reason: 'unknown_secret',
      detail: `no signing secret is configured for ${input.secretId}; the callback cannot be verified`,
    };
  }

  const expected = await input.hmac.computeHex({
    secret,
    message: scheme.signedPayload({ rawBody: envelope.rawBody, timestamp: timestampHeader, nonce: nonceHeader }),
  });
  const normalise = (value: string): string => (scheme.encoding === 'hex' ? value.toLowerCase() : value);
  if (!timingSafeEqual(normalise(expected), normalise(digest))) {
    return { kind: 'unauthenticated', reason: 'signature_mismatch', detail: 'the callback signature does not match the body' };
  }

  const replay = await input.replay.use({
    providerId: input.providerId,
    secretId: input.secretId,
    nonce: nonceHeader,
    issuedAt: new Date(issuedAtMs).toISOString(),
  });
  if (replay === 'replayed') {
    return {
      kind: 'unauthenticated',
      reason: 'replayed_delivery',
      detail: `the nonce ${JSON.stringify(nonceHeader)} was already used`,
    };
  }

  return {
    kind: 'authenticated',
    providerId: input.providerId,
    secretId: input.secretId,
    issuedAt: new Date(issuedAtMs).toISOString(),
    nonce: nonceHeader,
  };
}
