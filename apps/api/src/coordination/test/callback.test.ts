import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import {
  CALLBACK_MERCHANT_PROOF_HEADER,
  CALLBACK_SIGNATURE_HEADER,
  CALLBACK_TIMESTAMP_HEADER,
  signCallbackBody,
  signMerchantProof,
  verifyMerchantCallback,
  type MerchantCallbackConfig,
} from '../callback.js';
import { sha256HexBytes } from '../hmac.js';

/**
 * The merchant callback boundary.
 *
 * Every case here is about what a caller can control: the bytes, the headers, the account
 * and the principal. A case that only re-uses the module's own signing helper would prove
 * self-consistency, so the digests below are computed from the documented strings.
 */

const CONFIG: MerchantCallbackConfig = {
  accountRef: 'fixture.account.merchant-mailbox',
  relaySecret: 'relay-secret-for-the-boundary-tests',
  merchantPrincipalRef: 'fixture.principal.harbour-lane',
  merchantSecret: 'merchant-secret-for-the-boundary-tests',
  maxBytes: 4096,
  toleranceSeconds: 300,
};

const NOW = '2026-05-01T10:00:00.000Z';
const AT = Math.floor(Date.parse(NOW) / 1000);
const TIMESTAMP = String(AT);

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    eventId: 'evt.boundary.1',
    accountRef: CONFIG.accountRef,
    merchantPrincipalRef: CONFIG.merchantPrincipalRef,
    replyHandle: 'a'.repeat(48),
    threadRef: 'thread.boundary.1',
    receivedAt: NOW,
    fromDisplayName: 'Harbour Lane Studio',
    body: 'Yes',
    ...overrides,
  });
}

function headers(body: string, overrides: Record<string, string | readonly string[]> = {}): Record<string, string> {
  const digest = `sha256:${sha256HexBytes(new TextEncoder().encode(body))}`;
  return {
    [CALLBACK_TIMESTAMP_HEADER]: TIMESTAMP,
    [CALLBACK_SIGNATURE_HEADER]: signCallbackBody(CONFIG.relaySecret, TIMESTAMP, body),
    [CALLBACK_MERCHANT_PROOF_HEADER]: signMerchantProof(
      CONFIG.merchantSecret,
      TIMESTAMP,
      CONFIG.accountRef,
      digest,
    ),
    ...overrides,
  };
}

test('a correctly signed callback authenticates over the bytes it was signed for', () => {
  const body = payload({ fromDisplayName: 'Café — Harbour Lane' });
  const result = verifyMerchantCallback(CONFIG, { headers: headers(body), rawBody: body }, NOW);
  assert.equal(result.kind, 'authenticated');
  if (result.kind !== 'authenticated') return;
  assert.equal(result.payload.fromDisplayName, 'Café — Harbour Lane');
  assert.equal(result.payloadDigest, `sha256:${sha256HexBytes(new TextEncoder().encode(body))}`);
});

test('the signature covers the bytes, so a changed body is refused', () => {
  const body = payload();
  const signed = headers(body);
  const tampered = body.replace('"Yes"', '"Yes please call me"');
  const result = verifyMerchantCallback(CONFIG, { headers: signed, rawBody: tampered }, NOW);
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'signature_mismatch');
});

test('bytes that are not UTF-8 are refused after the signature matches, not decoded', () => {
  const prefix = new TextEncoder().encode(payload().slice(0, 40));
  const bytes = new Uint8Array([...prefix, 0xff, 0xfe, ...new TextEncoder().encode(payload().slice(40))]);
  const signedBytes = createHmac('sha256', CONFIG.relaySecret)
    .update(Buffer.from(`${TIMESTAMP}.`, 'utf8'))
    .update(Buffer.from(bytes))
    .digest('hex');
  const digest = `sha256:${sha256HexBytes(bytes)}`;
  const result = verifyMerchantCallback(
    CONFIG,
    {
      headers: {
        [CALLBACK_TIMESTAMP_HEADER]: TIMESTAMP,
        [CALLBACK_SIGNATURE_HEADER]: `sha256=${signedBytes}`,
        [CALLBACK_MERCHANT_PROOF_HEADER]: signMerchantProof(
          CONFIG.merchantSecret,
          TIMESTAMP,
          CONFIG.accountRef,
          digest,
        ),
      },
      rawBody: bytes,
    },
    NOW,
  );
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'payload_not_utf8');
});

test('the merchant proof is bound to the configured account, not the one in the body', () => {
  const body = payload();
  const signed = headers(body);
  const digest = `sha256:${sha256HexBytes(new TextEncoder().encode(body))}`;
  const wrongAccount = {
    ...signed,
    [CALLBACK_MERCHANT_PROOF_HEADER]: signMerchantProof(
      CONFIG.merchantSecret,
      TIMESTAMP,
      'fixture.account.somebody-else',
      digest,
    ),
  };
  const result = verifyMerchantCallback(CONFIG, { headers: wrongAccount, rawBody: body }, NOW);
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'merchant_proof_mismatch');
});

test('a callback for another account or principal is refused', () => {
  const body = payload({ accountRef: 'fixture.account.other' });
  const result = verifyMerchantCallback(CONFIG, { headers: headers(body), rawBody: body }, NOW);
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'unknown_account');

  const principal = payload({ merchantPrincipalRef: 'fixture.principal.other' });
  const second = verifyMerchantCallback(CONFIG, { headers: headers(principal), rawBody: principal }, NOW);
  assert.equal(second.kind, 'rejected');
  if (second.kind === 'rejected') assert.equal(second.code, 'merchant_principal_unexpected');
});

test('a stale timestamp is refused before the signature is trusted', () => {
  const body = payload();
  const stale = String(AT - 600);
  const digest = `sha256:${sha256HexBytes(new TextEncoder().encode(body))}`;
  const result = verifyMerchantCallback(
    CONFIG,
    {
      headers: {
        [CALLBACK_TIMESTAMP_HEADER]: stale,
        [CALLBACK_SIGNATURE_HEADER]: signCallbackBody(CONFIG.relaySecret, stale, body),
        [CALLBACK_MERCHANT_PROOF_HEADER]: signMerchantProof(
          CONFIG.merchantSecret,
          stale,
          CONFIG.accountRef,
          digest,
        ),
      },
      rawBody: body,
    },
    NOW,
  );
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'timestamp_stale');
});

test('an oversized body is refused before any hashing', () => {
  const body = payload({ body: `yes ${'x'.repeat(5000)}` });
  const result = verifyMerchantCallback(CONFIG, { headers: headers(body), rawBody: body }, NOW);
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.status, 413);
});

test('a schema violation names the field and never echoes the value or key', () => {
  const body = payload({ caseId: 'aaaaaaaa-0000-4000-8000-000000000001' });
  const result = verifyMerchantCallback(CONFIG, { headers: headers(body), rawBody: body }, NOW);
  assert.equal(result.kind, 'rejected');
  if (result.kind !== 'rejected') return;
  assert.equal(result.code, 'payload_invalid');
  assert.ok(!result.detail.includes('caseId'), `detail echoed a key: ${result.detail}`);
  assert.ok(!result.detail.includes('aaaaaaaa'), `detail echoed a value: ${result.detail}`);

  const malformed = payload({ replyHandle: 'short' });
  const second = verifyMerchantCallback(CONFIG, { headers: headers(malformed), rawBody: malformed }, NOW);
  assert.equal(second.kind, 'rejected');
  if (second.kind === 'rejected') {
    assert.ok(!second.detail.includes('short'), `detail echoed a value: ${second.detail}`);
  }
});

test('two different signature headers are ambiguous and refused', () => {
  const body = payload();
  const signed = headers(body);
  const result = verifyMerchantCallback(
    CONFIG,
    {
      headers: {
        ...signed,
        [CALLBACK_SIGNATURE_HEADER]: [
          signed[CALLBACK_SIGNATURE_HEADER] as string,
          signCallbackBody(CONFIG.relaySecret, TIMESTAMP, `${body} `),
        ],
      },
      rawBody: body,
    },
    NOW,
  );
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.code, 'signature_missing');
});

test('a missing body or header is a refusal, never a default', () => {
  const empty = verifyMerchantCallback(CONFIG, { headers: headers(payload()), rawBody: '' }, NOW);
  assert.equal(empty.kind, 'rejected');
  if (empty.kind === 'rejected') assert.equal(empty.code, 'payload_missing');

  const body = payload();
  const noHeaders = verifyMerchantCallback(CONFIG, { rawBody: body }, NOW);
  assert.equal(noHeaders.kind, 'rejected');
  if (noHeaders.kind === 'rejected') assert.equal(noHeaders.code, 'headers_missing');
});
