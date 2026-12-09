import assert from 'node:assert/strict';
import test from 'node:test';

import { callbackRequest } from './support/harness.js';
import { hmacSha256, sha256Hex, toHex, utf8Encode } from '../sha256.js';
import { signCallbackBody, verifyCallbackSignature, verifySubscriptionHandshake } from '../signature.js';

/**
 * The digest is implemented in-package, so it is pinned to published vectors before the
 * signature checks that depend on it are trusted.
 */

function repeated(count: number, value: number): Uint8Array {
  return new Uint8Array(count).fill(value);
}

function ascending(start: number, count: number): Uint8Array {
  return Uint8Array.from({ length: count }, (_unused, index) => start + index);
}

test('SHA-256 matches the FIPS 180-4 vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
  assert.equal(
    sha256Hex('The quick brown fox jumps over the lazy dog'),
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592',
  );
});

test('HMAC-SHA-256 matches the RFC 4231 vectors', () => {
  assert.equal(
    toHex(hmacSha256(repeated(20, 0x0b), utf8Encode('Hi There'))),
    'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
  );
  assert.equal(
    toHex(hmacSha256(utf8Encode('Jefe'), utf8Encode('what do ya want for nothing?'))),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );
  assert.equal(
    toHex(hmacSha256(repeated(20, 0xaa), repeated(50, 0xdd))),
    '773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe',
  );
  assert.equal(
    toHex(hmacSha256(ascending(1, 25), repeated(50, 0xcd))),
    '82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b',
  );
  // A key longer than the block size is hashed first.
  assert.equal(
    toHex(hmacSha256(repeated(131, 0xaa), utf8Encode('Test Using Larger Than Block-Size Key - Hash Key First'))),
    '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54',
  );
});

test('utf8 encoding covers multi-byte characters and surrogate pairs', () => {
  assert.deepEqual(Array.from(utf8Encode('é')), [0xc3, 0xa9]);
  assert.deepEqual(Array.from(utf8Encode('\u{1f600}')), [0xf0, 0x9f, 0x98, 0x80]);
});

test('a callback signed with the app secret is authenticated', () => {
  const rawBody = JSON.stringify({ object: 'whatsapp_business_account' });
  const verdict = verifyCallbackSignature({
    rawBody,
    signatureHeader: signCallbackBody(rawBody, 'fixture-app-secret'),
    appSecret: 'fixture-app-secret',
  });
  assert.equal(verdict.authenticated, true);
});

test('an uppercase hexadecimal signature is accepted', () => {
  const rawBody = '{"a":1}';
  const signature = signCallbackBody(rawBody, 'secret').toUpperCase().replace('SHA256=', 'sha256=');
  assert.equal(
    verifyCallbackSignature({ rawBody, signatureHeader: signature, appSecret: 'secret' }).authenticated,
    true,
  );
});

test('a tampered body is rejected as a signature mismatch', () => {
  const rawBody = JSON.stringify({ text: 'move my booking to Friday' });
  const signatureHeader = signCallbackBody(rawBody, 'fixture-app-secret');
  const verdict = verifyCallbackSignature({
    rawBody: rawBody.replace('Friday', 'Saturday'),
    signatureHeader,
    appSecret: 'fixture-app-secret',
  });
  assert.equal(verdict.authenticated, false);
  assert.equal(verdict.authenticated === false && verdict.reason, 'signature_mismatch');
});

test('a callback without a signature header is rejected', () => {
  const verdict = verifyCallbackSignature({ rawBody: '{}', signatureHeader: undefined, appSecret: 'secret' });
  assert.equal(verdict.authenticated === false && verdict.reason, 'missing_signature');
});

test('a signature that is not sha256 hex is rejected', () => {
  const verdict = verifyCallbackSignature({ rawBody: '{}', signatureHeader: 'sha1=abcdef', appSecret: 'secret' });
  assert.equal(verdict.authenticated === false && verdict.reason, 'malformed_signature');
});

test('an unconfigured app secret fails closed', () => {
  const rawBody = '{}';
  const verdict = verifyCallbackSignature({
    rawBody,
    signatureHeader: signCallbackBody(rawBody, 'anything'),
    appSecret: undefined,
  });
  assert.equal(verdict.authenticated === false && verdict.reason, 'missing_secret');
});

test('the subscription handshake returns the challenge for the right token', () => {
  const request = callbackRequest(
    {},
    {
      method: 'GET',
      rawBody: '',
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'fixture-verify-token', 'hub.challenge': '1158201444' },
    },
  );
  const result = verifySubscriptionHandshake({ request, expectedVerifyToken: 'fixture-verify-token' });
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.challenge, '1158201444');
});

test('the subscription handshake refuses a wrong token, mode or missing challenge', () => {
  const wrongToken = verifySubscriptionHandshake({
    request: callbackRequest(
      {},
      {
        method: 'GET',
        rawBody: '',
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'other', 'hub.challenge': '1' },
      },
    ),
    expectedVerifyToken: 'fixture-verify-token',
  });
  assert.equal(wrongToken.ok === false && wrongToken.reason, 'verify_token_mismatch');

  const wrongMode = verifySubscriptionHandshake({
    request: callbackRequest(
      {},
      {
        method: 'GET',
        rawBody: '',
        query: { 'hub.mode': 'unsubscribe', 'hub.verify_token': 'fixture-verify-token', 'hub.challenge': '1' },
      },
    ),
    expectedVerifyToken: 'fixture-verify-token',
  });
  assert.equal(wrongMode.ok === false && wrongMode.reason, 'unsupported_mode');

  const noToken = verifySubscriptionHandshake({
    request: callbackRequest({}, { method: 'GET', rawBody: '' }),
    expectedVerifyToken: undefined,
  });
  assert.equal(noToken.ok === false && noToken.reason, 'no_verify_token');
});
