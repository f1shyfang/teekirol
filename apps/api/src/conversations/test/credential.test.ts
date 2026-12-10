import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_AUTHORIZATION_CHARS,
  decodeCredentialSecret,
  parseBearerCredential,
  parseSubjectHeader,
} from '../credential.js';
import { conversationPrivateIdentifiers } from '../identifiers.js';
import { KID_A, SUBJECT_A, bearerToken, secretBytes, secretText } from './support.js';

test('a canonical bearer token parses to its kid and exactly 32 secret bytes', () => {
  const parsed = parseBearerCredential(bearerToken(KID_A, 'fixture-kid-secret'));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.credential.kid, KID_A);
  // The parser returns a `Uint8Array`; the fixture helper returns a `Buffer`. Under strict deep
  // equality those are different constructors even when every byte matches, so both sides are
  // read as arrays of numeric bytes: byte-for-byte and length-exact, without touching the parser.
  const expected = secretBytes('fixture-kid-secret');
  assert.deepEqual(Array.from(parsed.credential.secret), Array.from(expected));
  assert.equal(parsed.credential.secret.length, 32);
  assert.equal(parsed.credential.secret.length, expected.length);
});

test('the bearer scheme is accepted case-insensitively and nothing else is', () => {
  const token = `tkc_${KID_A}.${secretText('fixture-kid-secret')}`;
  assert.equal(parseBearerCredential(`bearer ${token}`).ok, true);
  assert.deepEqual(parseBearerCredential(`Basic ${token}`), {
    ok: false,
    reason: 'malformed_authorization',
  });
  assert.deepEqual(parseBearerCredential(token), {
    ok: false,
    reason: 'malformed_authorization',
  });
  assert.deepEqual(parseBearerCredential('Bearer'), {
    ok: false,
    reason: 'malformed_authorization',
  });
  assert.deepEqual(parseBearerCredential(''), { ok: false, reason: 'malformed_authorization' });
  assert.deepEqual(parseBearerCredential(null), { ok: false, reason: 'malformed_authorization' });
});

test('a repeated credential header is refused as ambiguous', () => {
  const first = bearerToken(KID_A, 'fixture-kid-secret');
  assert.deepEqual(parseBearerCredential(`${first}, ${first}`), {
    ok: false,
    reason: 'duplicate_authorization',
  });
});

test('an oversized header is refused before it is parsed', () => {
  const header = `Bearer tkc_${KID_A}.${'A'.repeat(MAX_AUTHORIZATION_CHARS)}`;
  assert.deepEqual(parseBearerCredential(header), {
    ok: false,
    reason: 'malformed_authorization',
  });
});

test('the kid must be a canonical lowercase UUID and any version is accepted', () => {
  const upper = bearerToken(KID_A.toUpperCase(), 'fixture-kid-secret');
  assert.equal(parseBearerCredential(upper).ok, false);
  const braced = bearerToken(`{${KID_A}}`, 'fixture-kid-secret');
  assert.equal(parseBearerCredential(braced).ok, false);
  // The schema pins no version to a kid, so a non-v4 canonical UUID is a valid kid.
  const v1Kid = 'cccccccc-cccc-1ccc-8ccc-cccccccccccc';
  assert.equal(parseBearerCredential(bearerToken(v1Kid, 'fixture-kid-secret')).ok, true);
});

test('the secret is exactly canonical unpadded base64url of 32 bytes', () => {
  const secret = secretText('fixture-kid-secret');
  assert.equal(decodeCredentialSecret(secret)?.length, 32);
  assert.equal(decodeCredentialSecret(`${secret}=`), null, 'padding is not canonical');
  assert.equal(decodeCredentialSecret(secret.slice(0, 42)), null, 'a short secret is not 32 bytes');
  assert.equal(decodeCredentialSecret(`${secret}A`), null, 'a long secret is not 32 bytes');
  // 43 characters carry 258 bits: the two spare bits of the last symbol must be zero.
  assert.equal(decodeCredentialSecret(`${secret.slice(0, 42)}B`), null);
  assert.equal(decodeCredentialSecret(`${secret.slice(0, 42)}+`), null);
  assert.equal(decodeCredentialSecret(''), null);
});

test('a token with a second separator or interior space is refused', () => {
  const secret = secretText('fixture-kid-secret');
  assert.equal(parseBearerCredential(`Bearer tkc_${KID_A}.${secret}.x`).ok, false);
  assert.equal(parseBearerCredential(`Bearer tkc_${KID_A} .${secret}`).ok, false);
  assert.equal(parseBearerCredential(`Bearer tkc_${KID_A}${secret}`).ok, false);
});

test('the subject is a case-sensitive 16-96 character [A-Za-z0-9_-] alias', () => {
  assert.equal(parseSubjectHeader(SUBJECT_A).ok, true);
  const sixteen = 'A'.repeat(16);
  assert.equal(parseSubjectHeader(sixteen).ok, true);
  assert.equal(parseSubjectHeader('A'.repeat(96)).ok, true);
  for (const invalid of [
    'A'.repeat(15),
    'A'.repeat(97),
    '',
    null,
    'fixture subject alpha',
    'fixture.subject.alpha',
    'fixture+subject+alpha',
    'customer@example.test',
    `+61412345678`,
  ]) {
    assert.deepEqual(parseSubjectHeader(invalid), { ok: false, reason: 'malformed_subject' });
  }
});

test('private identifiers are namespaced, independent and never derived from C', () => {
  const conversationId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const first = conversationPrivateIdentifiers(conversationId);
  const second = conversationPrivateIdentifiers(conversationId);

  assert.match(first.sessionId, /^conversations-session_[0-9a-f-]{36}$/u);
  assert.match(first.address, /^conversations-address_[0-9a-f-]{36}$/u);
  assert.notEqual(first.sessionId, `conversations-session_${conversationId}`);
  assert.notEqual(first.address, `conversations-address_${conversationId}`);
  assert.notEqual(first.sessionId.slice('conversations-session_'.length), conversationId);
  assert.notEqual(first.address.slice('conversations-address_'.length), conversationId);
  assert.notEqual(first.sessionId.slice('conversations-session_'.length), first.address.slice('conversations-address_'.length));
  assert.notEqual(first.sessionId, second.sessionId);
  assert.notEqual(first.address, second.address);
});
