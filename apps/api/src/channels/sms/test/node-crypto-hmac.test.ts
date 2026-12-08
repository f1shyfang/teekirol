import assert from 'node:assert/strict';
import test from 'node:test';

import { nodeCryptoHmac } from '../node-crypto-hmac.js';

/**
 * Pins the runtime MAC to published HMAC-SHA256 vectors.
 *
 * The channel package tests authentication *rules* with a stand-in; this is the evidence
 * that the primitive those rules call in a deployment is real HMAC-SHA256, keyed by the
 * endpoint's signing secret over the exact callback bytes.
 */
test('the runtime MAC reproduces the RFC 4231 HMAC-SHA256 vectors', async () => {
  const cases = [
    {
      name: 'test case 1: 20-byte key of 0x0b, ASCII data',
      secret: '\u000b'.repeat(20),
      message: 'Hi There',
      expected: 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    },
    {
      name: 'test case 2: "Jefe" and a question',
      secret: 'Jefe',
      message: 'what do ya want for nothing?',
      expected: '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    },
  ];

  for (const testCase of cases) {
    assert.equal(
      await nodeCryptoHmac.computeHex({ secret: testCase.secret, message: testCase.message }),
      testCase.expected,
      testCase.name,
    );
  }
});

test('a key longer than the SHA-256 block is hashed first, as HMAC requires', async () => {
  // Cross-checked against Python's hmac module for the same UTF-8 key and message.
  assert.equal(
    await nodeCryptoHmac.computeHex({
      secret: 'k'.repeat(200),
      message: 'Test Using Larger Than Block-Size Key - Hash Key First',
    }),
    '55b1419c353d340f1437ea7bd2e2bf3a58084a1f39132059783d68a2961aea8a',
  );
});

test('the signature covers the exact bytes, so reformatting the body invalidates it', async () => {
  const rawBody = '{"type":"sms.message","message":{"id":"sms-1"}}';
  const signed = await nodeCryptoHmac.computeHex({ secret: 'shhh', message: rawBody });
  assert.equal(signed, 'b0d3081f956df00698824f75ea3db496395386bb38846b6bf0f66fbd5ec35727');

  const reformatted = await nodeCryptoHmac.computeHex({
    secret: 'shhh',
    message: JSON.stringify(JSON.parse(rawBody), null, 2),
  });
  assert.notEqual(signed, reformatted);
});
