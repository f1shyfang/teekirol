import assert from 'node:assert/strict';
import test from 'node:test';

import { canonicalJson, parametersDigest, sha256Hex } from '../src/digest.js';
import { loadFixture } from './support/fixtures.js';

/**
 * The digest is the binding between a confirmation and the parameters a customer
 * agreed to, so the encoding is pinned here and against the Python runtime through the
 * generated fixtures.
 */

test('sha256 matches the published NIST vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    sha256Hex('The quick brown fox jumps over the lazy dog'),
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592',
  );
  assert.equal(
    sha256Hex('x'.repeat(1000)),
    '44f8354494a5ba03ba1792a8d3e9c534c47a9181980fde7a3f44b06ef2ae7c7f',
  );
});

test('canonical JSON sorts keys and drops insignificant whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: 'x' }), '{"a":"x","b":1}');
  assert.equal(canonicalJson({ outer: { b: [1, true], a: 'k' } }), '{"outer":{"a":"k","b":[1,true]}}');
  assert.equal(canonicalJson([]), '[]');
  assert.equal(canonicalJson({}), '{}');
});

test('parameters may not carry floats, nulls or non-ASCII keys', () => {
  assert.throws(() => canonicalJson({ amount: 1.5 }), /non-integer/);
  assert.throws(() => canonicalJson({ note: null }), /null/);
  assert.throws(() => canonicalJson({ 'clé': 1 }), /printable ASCII/);
});

test('the digest of the booking parameters matches the Python-generated fixture', () => {
  const proposal = loadFixture('valid/action-proposal.confirmed-booking.json') as {
    parameters: Record<string, unknown>;
    parametersDigest: string;
    confirmation: { parametersDigest: string };
  };
  assert.equal(parametersDigest(proposal.parameters), proposal.parametersDigest);
  assert.equal(proposal.confirmation.parametersDigest, proposal.parametersDigest);
  assert.match(proposal.parametersDigest, /^sha256:[a-f0-9]{64}$/);
});

test('changing one parameter changes the digest', () => {
  const before = { paymentId: 'p', amountMinor: 48000, currency: 'AUD' };
  const after = { ...before, amountMinor: 96000 };
  assert.notEqual(parametersDigest(before), parametersDigest(after));
});
