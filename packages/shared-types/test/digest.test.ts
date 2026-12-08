import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { canonicalJson, parametersDigest, sha256Hex } from '../src/digest.js';
import { loadFixture } from './support/fixtures.js';
import { pythonEncodings } from './support/python-encoding.js';

/**
 * The digest is the binding between a confirmation and the parameters a customer
 * agreed to, so the encoding is pinned here and against the Python runtime through the
 * generated fixtures. Every value that reaches `canonicalJson` must encode to one byte
 * sequence in both runtimes, or a confirmation would mean different things in the
 * service and in the agent.
 */

function platformSha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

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

test('sha256 agrees with the platform hash at every block boundary', () => {
  const inputs = ['', 'a', 'abc', '😀 booking', 'crème brûlée'];
  for (const length of [55, 56, 57, 63, 64, 65, 119, 120, 1000]) inputs.push('x'.repeat(length));
  for (const input of inputs) {
    assert.equal(sha256Hex(input), platformSha256(input), `sha256 of a ${input.length} character input`);
  }
});

test('canonical JSON sorts keys and drops insignificant whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: 'x' }), '{"a":"x","b":1}');
  assert.equal(canonicalJson({ outer: { b: [1, true], a: 'k' } }), '{"outer":{"a":"k","b":[1,true]}}');
  assert.equal(canonicalJson([]), '[]');
  assert.equal(canonicalJson({}), '{}');
});

test('keys sort by code unit, exactly as the Python runtime sorts them', () => {
  const value = { b: 1, A: 2, a: 3, _: 4, '~': 5, '0': 6, Z: 7 };
  const expected = '{"0":6,"A":2,"Z":7,"_":4,"a":3,"b":1,"~":5}';
  assert.equal(canonicalJson(value), expected);
  assert.equal(pythonEncodings([value])[0]?.canonical, expected);
});

test('parameters may not carry floats, nulls or non-ASCII keys', () => {
  assert.throws(() => canonicalJson({ amount: 1.5 }), /non-integer/);
  assert.throws(() => canonicalJson({ note: null }), /null/);
  assert.throws(() => canonicalJson({ 'clé': 1 }), /printable ASCII/);
});

test('a number must stay exact in both runtimes, not merely integer', () => {
  // `Number.isInteger` says yes to all of these, but the digest would change silently
  // on any runtime that models integers exactly (Python) or as doubles (JavaScript).
  assert.throws(() => canonicalJson({ amountMinor: 2 ** 53 }), /must stay within/);
  assert.throws(() => canonicalJson({ amountMinor: Number.MAX_SAFE_INTEGER + 1 }), /must stay within/);
  assert.throws(() => canonicalJson({ amountMinor: 1e21 }), /must stay within/);
  assert.throws(() => canonicalJson({ amountMinor: Number.NaN }), /non-integer/);
  assert.throws(() => canonicalJson({ amountMinor: Number.POSITIVE_INFINITY }), /non-integer/);
  assert.throws(() => canonicalJson({ amountMinor: Number.NEGATIVE_INFINITY }), /non-integer/);
  assert.equal(canonicalJson({ amountMinor: Number.MAX_SAFE_INTEGER }), '{"amountMinor":9007199254740991}');
  assert.equal(canonicalJson({ amountMinor: -Number.MAX_SAFE_INTEGER }), '{"amountMinor":-9007199254740991}');
  assert.equal(canonicalJson({ amountMinor: 0 }), '{"amountMinor":0}');
  assert.equal(canonicalJson({ amountMinor: -0 }), '{"amountMinor":0}');
});

test('a sparse array has no canonical encoding', () => {
  // Holes used to be joined into `[1,,3]`, which is not JSON and has no Python analogue.
  assert.throws(() => canonicalJson([1, , 3]), /sparse array/);
  assert.throws(() => canonicalJson(new Array(3)), /sparse array/);
  assert.throws(() => canonicalJson({ ids: [1, , 2] }), /sparse array/);
  assert.equal(canonicalJson([1, [2], 'x', true]), '[1,[2],"x",true]');
});

test('only plain objects are encoded, never a typed or class instance', () => {
  class Card {
    readonly last4 = '4242';
  }
  for (const value of [new Date(0), new Map([['a', 1]]), new Set([1]), new Card(), new Uint8Array(2)]) {
    assert.throws(() => canonicalJson({ value }), /not allowed in canonical parameters/);
  }
  assert.throws(() => canonicalJson({ value: () => 1 }), /not allowed in canonical parameters/);
  assert.throws(() => canonicalJson({ value: undefined }), /not allowed in canonical parameters/);
  const bare = Object.create(null) as Record<string, unknown>;
  bare.a = 1;
  assert.equal(canonicalJson(bare), '{"a":1}');
});

test('a non-BMP character is hashed as its UTF-8 bytes, not as surrogate halves', () => {
  assert.equal(canonicalJson({ greeting: '😀' }), '{"greeting":"😀"}');
  // The pinned value is what tools/contracts.py produces for the same document.
  assert.equal(
    parametersDigest({ greeting: '😀' }),
    'sha256:7b804897f3e717a00727662e8e93b47077b02c976f4a9fe7d38a5a65b74b7e52',
  );
  const python = pythonEncodings([{ greeting: '😀' }]);
  assert.equal(python[0]?.canonical, canonicalJson({ greeting: '😀' }));
  assert.equal(python[0]?.digest, parametersDigest({ greeting: '😀' }));
});

test('an unpaired surrogate is rejected instead of hashed twice', () => {
  // A lone surrogate has no UTF-8 encoding, so Python raises where a lenient encoder
  // would substitute U+FFFD. Both runtimes must refuse it rather than hash something.
  for (const value of ['\ud800', '\udc00', 'a\ud800b', '\udc00\ud800']) {
    assert.throws(() => canonicalJson(value), /unpaired surrogate/);
    assert.throws(() => sha256Hex(value), /unpaired surrogate/);
  }
  assert.match(pythonEncodings(['\ud800'])[0]?.error ?? '', /unpaired surrogate/);
  assert.equal(canonicalJson('\ud83d\ude00'), '"😀"');
});

test('combining and precomposed characters stay distinct, as Python sees them', () => {
  // Canonical JSON does not normalise: NFC and NFD spellings of one visible word are
  // different parameters, and the two runtimes must agree that they are.
  const decomposed = { note: 'e\u0301' };
  const precomposed = { note: '\u00e9' };
  assert.notEqual(parametersDigest(decomposed), parametersDigest(precomposed));
  const python = pythonEncodings([decomposed, precomposed]);
  assert.equal(python[0]?.canonical, canonicalJson(decomposed));
  assert.equal(python[0]?.digest, parametersDigest(decomposed));
  assert.equal(python[1]?.digest, parametersDigest(precomposed));
});

test('every canonical encoding matches the Python runtime value by value', () => {
  const values = [
    {},
    [],
    { b: 2, a: 1 },
    { outer: { z: [1, true, 'k'], a: 'x' } },
    { amountMinor: 0, currency: 'AUD' },
    { amountMinor: Number.MAX_SAFE_INTEGER },
    { amountMinor: -Number.MAX_SAFE_INTEGER },
    { '~key': { _other: 1 } },
    { text: 'crème brûlée 😀' },
    { flags: [true, false] },
    loadFixture('valid/action-proposal.confirmed-booking.json').parameters,
  ];
  const python = pythonEncodings(values);
  values.forEach((value, index) => {
    assert.equal(python[index]?.error, undefined, `python rejected case ${index}: ${python[index]?.error ?? ''}`);
    assert.equal(python[index]?.canonical, canonicalJson(value), `canonical bytes of case ${index}`);
    assert.equal(python[index]?.digest, parametersDigest(value), `digest of case ${index}`);
  });
});

test('a value rejected here is rejected by the Python runtime too', () => {
  const rejected = [1.5, 2 ** 53, '\ud800', { 'clé': 1 }];
  const python = pythonEncodings(rejected);
  rejected.forEach((_value, index) => {
    assert.notEqual(python[index]?.error, undefined, `python accepted case ${index}`);
  });
  assert.throws(() => canonicalJson(1.5), /non-integer/);
  assert.throws(() => canonicalJson(2 ** 53), /must stay within/);
  assert.throws(() => canonicalJson('\ud800'), /unpaired surrogate/);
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

test('every fixture parameter set digests the same in both runtimes', () => {
  const paths = [
    'valid/action-proposal.confirmed-booking.json',
    'valid/case-snapshot.booking-confirmed.json',
    'valid/case-snapshot.refund-awaiting-approval.json',
    'valid/case-snapshot.unknown-outcome-handoff.json',
  ];
  const proposals = paths.map((path) => {
    const document = loadFixture(path);
    return (path.startsWith('valid/action-proposal') ? document : (document.proposal as Record<string, unknown>)) as {
      parameters: Record<string, unknown>;
      parametersDigest: string;
    };
  });
  const python = pythonEncodings(proposals.map((proposal) => proposal.parameters));
  proposals.forEach((proposal, index) => {
    assert.equal(parametersDigest(proposal.parameters), proposal.parametersDigest, `${paths[index]} recorded digest`);
    assert.equal(python[index]?.digest, proposal.parametersDigest, `${paths[index]} python digest`);
  });
});

test('changing one parameter changes the digest', () => {
  const before = { paymentId: 'p', amountMinor: 48000, currency: 'AUD' };
  const after = { ...before, amountMinor: 96000 };
  assert.notEqual(parametersDigest(before), parametersDigest(after));
});
