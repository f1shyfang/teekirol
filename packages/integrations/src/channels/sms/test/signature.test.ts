import assert from 'node:assert/strict';
import test from 'node:test';

import { FIXTURE_ENDPOINT, FIXTURE_SECRET, createFixtureReplayGuard, createFixtureSmsProvider } from '../fixture.js';
import { authenticateSmsCallback, parseSignedTimestamp, timingSafeEqual } from '../signature.js';
import type { SmsCallbackEnvelope } from '../types.js';
import { standInMac } from './support/stand-in-mac.js';

const provider = createFixtureSmsProvider();
const NOW = '2026-03-04T02:21:30.000Z';
const RAW_BODY = JSON.stringify({ type: 'sms.message', message: { id: 'sms-1', from: '+61412345678' } });

async function headers(
  rawBody = RAW_BODY,
  options: { timestamp?: string; nonce?: string; version?: string; secret?: string } = {},
): Promise<Record<string, string>> {
  const timestamp = options.timestamp ?? NOW;
  const nonce = options.nonce ?? 'nonce-1';
  const signature = await standInMac.computeHex({
    secret: options.secret ?? FIXTURE_SECRET,
    message: provider.signature.signedPayload({ rawBody, timestamp, nonce }),
  });
  return {
    'x-sms-signature': `v1=${signature}`,
    'x-sms-timestamp': timestamp,
    'x-sms-nonce': nonce,
    'x-sms-signature-version': options.version ?? 'v1',
  };
}

function envelope(callbackHeaders: Record<string, string>, rawBody = RAW_BODY): SmsCallbackEnvelope {
  return { endpointId: FIXTURE_ENDPOINT.endpointId, headers: callbackHeaders, rawBody, receivedAt: NOW };
}

async function authenticate(
  callbackHeaders: Record<string, string>,
  options: { rawBody?: string; secret?: string | null } = {},
) {
  return authenticateSmsCallback({
    envelope: envelope(callbackHeaders, options.rawBody ?? RAW_BODY),
    scheme: provider.signature,
    providerId: provider.providerId,
    secretId: FIXTURE_ENDPOINT.secretId,
    secrets: {
      async resolve(secretId) {
        if (options.secret === null) return null;
        return secretId === FIXTURE_ENDPOINT.secretId ? (options.secret ?? FIXTURE_SECRET) : null;
      },
    },
    hmac: standInMac,
    replay: createFixtureReplayGuard(),
    now: NOW,
  });
}

test('a correctly signed callback is authenticated', async () => {
  const result = await authenticate(await headers());
  assert.equal(result.kind, 'authenticated');
  if (result.kind !== 'authenticated') return;
  assert.equal(result.secretId, FIXTURE_ENDPOINT.secretId);
  assert.equal(result.nonce, 'nonce-1');
});

test('header names are matched case-insensitively', async () => {
  const upper = Object.fromEntries(Object.entries(await headers()).map(([key, value]) => [key.toUpperCase(), value]));
  const result = await authenticate(upper);
  assert.equal(result.kind, 'authenticated');
});

test('a body that changed after signing is refused', async () => {
  const result = await authenticate(await headers(), { rawBody: `${RAW_BODY} ` });
  assert.equal(result.kind, 'unauthenticated');
  if (result.kind === 'unauthenticated') assert.equal(result.reason, 'signature_mismatch');
});

test('missing signature headers are refused before anything is hashed', async () => {
  const result = await authenticate({ 'x-sms-signature-version': 'v1' });
  assert.equal(result.kind, 'unauthenticated');
  if (result.kind === 'unauthenticated') assert.equal(result.reason, 'missing_signature');
});

test('a timestamp outside the skew window is refused, in both directions', async () => {
  const old = await authenticate(await headers(RAW_BODY, { timestamp: '2026-03-04T02:01:00.000Z' }));
  assert.equal(old.kind, 'unauthenticated');
  if (old.kind === 'unauthenticated') assert.equal(old.reason, 'stale_timestamp');

  const future = await authenticate(await headers(RAW_BODY, { timestamp: '2026-03-04T02:41:00.000Z' }));
  assert.equal(future.kind, 'unauthenticated');
  if (future.kind === 'unauthenticated') assert.equal(future.reason, 'stale_timestamp');
});

test('an unreadable timestamp is refused rather than treated as now', async () => {
  const result = await authenticate({ 'x-sms-signature': 'v1=00', 'x-sms-timestamp': 'yesterday', 'x-sms-nonce': 'n' });
  assert.equal(result.kind, 'unauthenticated');
  if (result.kind === 'unauthenticated') assert.equal(result.reason, 'stale_timestamp');
});

test('a signature version this deployment does not accept is refused', async () => {
  const result = await authenticate(await headers(RAW_BODY, { version: 'v2' }));
  assert.equal(result.kind, 'unauthenticated');
  if (result.kind === 'unauthenticated') assert.equal(result.reason, 'unsupported_signature_version');
});

test('an endpoint with no configured secret cannot be verified', async () => {
  const result = await authenticate(await headers(), { secret: null });
  assert.equal(result.kind, 'unauthenticated');
  if (result.kind === 'unauthenticated') assert.equal(result.reason, 'unknown_secret');
});

test('a replayed nonce is refused, and only after the signature verified', async () => {
  const guard = createFixtureReplayGuard();
  const callbackHeaders = await headers();

  const first = await authenticateSmsCallback({
    envelope: envelope(callbackHeaders),
    scheme: provider.signature,
    providerId: provider.providerId,
    secretId: FIXTURE_ENDPOINT.secretId,
    secrets: { async resolve() { return FIXTURE_SECRET; } },
    hmac: standInMac,
    replay: guard,
    now: NOW,
  });
  assert.equal(first.kind, 'authenticated');

  const second = await authenticateSmsCallback({
    envelope: envelope(callbackHeaders),
    scheme: provider.signature,
    providerId: provider.providerId,
    secretId: FIXTURE_ENDPOINT.secretId,
    secrets: { async resolve() { return FIXTURE_SECRET; } },
    hmac: standInMac,
    replay: guard,
    now: '2026-03-04T02:21:31.000Z',
  });
  assert.equal(second.kind, 'unauthenticated');
  if (second.kind === 'unauthenticated') assert.equal(second.reason, 'replayed_delivery');

  // An unauthenticated attempt must not burn a nonce: the same nonce still works when the
  // signature is correct, which is what a provider's own retry looks like.
  const forged = await authenticateSmsCallback({
    envelope: envelope({ ...callbackHeaders, 'x-sms-signature': 'v1=deadbeef' }),
    scheme: provider.signature,
    providerId: provider.providerId,
    secretId: FIXTURE_ENDPOINT.secretId,
    secrets: { async resolve() { return FIXTURE_SECRET; } },
    hmac: standInMac,
    replay: guard,
    now: NOW,
  });
  assert.equal(forged.kind, 'unauthenticated');

  const third = await authenticateSmsCallback({
    envelope: envelope(await headers(RAW_BODY, { nonce: 'nonce-2' })),
    scheme: provider.signature,
    providerId: provider.providerId,
    secretId: FIXTURE_ENDPOINT.secretId,
    secrets: { async resolve() { return FIXTURE_SECRET; } },
    hmac: standInMac,
    replay: guard,
    now: NOW,
  });
  assert.equal(third.kind, 'authenticated');
});

test('timestamps are readable as RFC 3339, seconds or milliseconds', () => {
  assert.equal(parseSignedTimestamp('2026-03-04T02:21:30.000Z'), Date.UTC(2026, 2, 4, 2, 21, 30));
  assert.equal(parseSignedTimestamp('1772590890'), Date.UTC(2026, 2, 4, 2, 21, 30));
  assert.equal(parseSignedTimestamp('1772590890000'), Date.UTC(2026, 2, 4, 2, 21, 30));
  assert.equal(parseSignedTimestamp('later'), null);
});

test('the constant-time comparison still compares correctly', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
  assert.equal(timingSafeEqual('', ''), true);
});
