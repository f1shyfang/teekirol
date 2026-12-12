import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONVERSATION_MESSAGE_PAGE_DEFAULT,
  CONVERSATION_PROOF_CODE_MAX_UNITS,
  CONVERSATION_SEND_TEXT_MAX_UNITS,
  CONVERSATION_WIRE_CURSOR_MAX_CHARACTERS,
  decodeConversationBody,
  decodeQueryComponent,
  parseConversationBody,
  parseConversationNoQuery,
  parseConversationPageQuery,
  parseConversationWireBody,
} from '../http/body.js';
import {
  checkConversationIdentityEncoding,
  checkConversationJsonMediaType,
  extractConversationWireHeaders,
} from '../http/headers.js';

/**
 * The wire-shape checks, exercised as ordinary positive and validation cases.
 *
 * Every value here is synthetic: the identifiers are made-up UUIDv4 values and the text and codes
 * are literals. The cases pin the accepted shapes, the refusals the contract names, and the fact
 * that a refusal carries only a bounded reason and the declared field name.
 */

const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const M = '5a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d';
const H = '6b2c3d4e-5f60-4b7c-8d8e-9f0a1b2c3d4e';
const S = '7c3d4e5f-6a70-4c8d-9e9f-0a1b2c3d4e5f';

test('a well-formed UTF-8 body decodes exactly and an ill-formed one is refused', () => {
  const encoded = new TextEncoder().encode('{"clientMessageId":"x"}');
  const decoded = decodeConversationBody(encoded);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.ok === true ? decoded.text : '', '{"clientMessageId":"x"}');

  const empty = decodeConversationBody(new Uint8Array(0));
  assert.equal(empty.ok === true ? empty.text : null, '');

  const illFormed = decodeConversationBody(Uint8Array.from([0x7b, 0xff, 0x7d]));
  assert.deepEqual(illFormed, {
    ok: false,
    code: 'invalid_request',
    status: 400,
    reason: 'body_not_utf8',
    field: null,
  });
});

test('start and handoff accept only an empty JSON object', () => {
  for (const operation of ['start', 'handoff'] as const) {
    const accepted = parseConversationBody(operation, '{}');
    assert.equal(accepted.ok, true);
    assert.equal(accepted.ok === true ? accepted.body.shape : null, 'empty_object');

    const extra = parseConversationBody(operation, JSON.stringify({ mode: 'pilot' }));
    assert.equal(extra.ok, false);
    assert.equal(extra.ok === false ? extra.reason : null, 'body_unknown_field');
    assert.equal(extra.ok === false ? extra.field : 'x', null);

    const missing = parseConversationBody(operation, '');
    assert.equal(missing.ok === false ? missing.reason : null, 'body_missing');
  }
});

test('send accepts exactly its two declared fields and refuses the rest', () => {
  const accepted = parseConversationBody(
    'send',
    JSON.stringify({ clientMessageId: M, text: 'Hello, I need help.' }),
  );
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.ok === true ? accepted.body : null, {
    shape: 'send',
    clientMessageId: M,
    text: 'Hello, I need help.',
  });

  const cases: readonly { readonly text: string; readonly reason: string; readonly field: string | null }[] = [
    { text: JSON.stringify({ clientMessageId: M }), reason: 'body_missing_field', field: 'text' },
    { text: JSON.stringify({ text: 'hi' }), reason: 'body_missing_field', field: 'clientMessageId' },
    { text: JSON.stringify({ clientMessageId: M, text: 'hi', role: 'customer' }), reason: 'body_unknown_field', field: null },
    { text: JSON.stringify({ clientMessageId: M.toUpperCase(), text: 'hi' }), reason: 'field_not_uuid', field: 'clientMessageId' },
    { text: JSON.stringify({ clientMessageId: C, text: 12 }), reason: 'field_not_string', field: 'text' },
    { text: JSON.stringify({ clientMessageId: C, text: '   ' }), reason: 'field_blank', field: 'text' },
    { text: JSON.stringify([{ clientMessageId: C, text: 'hi' }]), reason: 'body_not_object', field: null },
    { text: 'null', reason: 'body_not_object', field: null },
    { text: '{"clientMessageId":', reason: 'body_invalid_json', field: null },
  ];
  for (const entry of cases) {
    const refused = parseConversationBody('send', entry.text);
    assert.equal(refused.ok, false, entry.text);
    assert.equal(refused.ok === false ? refused.reason : null, entry.reason, entry.text);
    assert.equal(refused.ok === false ? refused.field : 'x', entry.field, entry.text);
    assert.equal(refused.ok === false ? refused.status : null, 400, entry.text);
  }

  // The bound is measured before trimming, so a body at the limit is accepted and one past it is not.
  const atLimit = parseConversationBody(
    'send',
    JSON.stringify({ clientMessageId: C, text: 'x'.repeat(CONVERSATION_SEND_TEXT_MAX_UNITS) }),
  );
  assert.equal(atLimit.ok, true);
  const pastLimit = parseConversationBody(
    'send',
    JSON.stringify({ clientMessageId: C, text: 'x'.repeat(CONVERSATION_SEND_TEXT_MAX_UNITS + 1) }),
  );
  assert.equal(pastLimit.ok === false ? pastLimit.reason : null, 'field_too_long');
  assert.equal(pastLimit.ok === false ? pastLimit.field : null, 'text');
});

test('verification accepts exactly its three declared fields', () => {
  const accepted = parseConversationBody(
    'verify',
    JSON.stringify({ challengeId: H, submissionId: S, code: '4 2 7 1 9 0' }),
  );
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.ok === true ? accepted.body : null, {
    shape: 'verification',
    challengeId: H,
    submissionId: S,
    code: '4 2 7 1 9 0',
  });

  const wrongAlias = parseConversationBody(
    'verify',
    JSON.stringify({ challengeId: C, submissionId: M, code: '123456' }),
  );
  assert.equal(wrongAlias.ok === true ? wrongAlias.body.shape : null, 'verification');

  const notCanonical = parseConversationBody(
    'verify',
    JSON.stringify({ challengeId: H, submissionId: S.replace('-4', '-5'), code: '123456' }),
  );
  assert.equal(notCanonical.ok === false ? notCanonical.reason : null, 'field_not_uuid');
  assert.equal(notCanonical.ok === false ? notCanonical.field : null, 'submissionId');

  const tooLong = parseConversationBody(
    'verify',
    JSON.stringify({ challengeId: H, submissionId: S, code: '9'.repeat(CONVERSATION_PROOF_CODE_MAX_UNITS + 1) }),
  );
  assert.equal(tooLong.ok === false ? tooLong.reason : null, 'field_too_long');
  assert.equal(tooLong.ok === false ? tooLong.field : null, 'code');

  const blank = parseConversationBody(
    'verify',
    JSON.stringify({ challengeId: H, submissionId: S, code: '   ' }),
  );
  assert.equal(blank.ok === false ? blank.reason : null, 'field_blank');
});

test('the read and retry operations accept zero body bytes and refuse anything else', () => {
  for (const operation of ['read', 'read_messages', 'send_retry', 'verify_retry'] as const) {
    const accepted = parseConversationBody(operation, '');
    assert.equal(accepted.ok, true, operation);
    assert.equal(accepted.ok === true ? accepted.body.shape : null, 'none');

    const object = parseConversationBody(operation, '{}');
    assert.equal(object.ok === false ? object.reason : null, 'body_not_empty', operation);
    assert.equal(object.ok === false ? object.code : null, 'invalid_request', operation);
  }
});

test('a zero-byte operation decides on raw bytes, so a BOM is not an empty body', () => {
  const bom = Uint8Array.from([0xef, 0xbb, 0xbf]);
  for (const operation of ['read', 'read_messages', 'send_retry', 'verify_retry'] as const) {
    const accepted = parseConversationWireBody(operation, new Uint8Array(0));
    assert.equal(accepted.ok, true, operation);

    const withBom = parseConversationWireBody(operation, bom);
    assert.equal(withBom.ok === false ? withBom.reason : null, 'body_not_empty', operation);
    assert.equal(withBom.ok === false ? withBom.code : null, 'invalid_request', operation);
  }

  // A body that may carry an object is decoded, and the strict decoder drops a leading BOM, so the
  // same three bytes are an empty entity there — which the shape check refuses like any other.
  const objectRoute = parseConversationWireBody('start', bom);
  assert.equal(objectRoute.ok === false ? objectRoute.reason : null, 'body_missing');
});

test('an oversized message body is the size contract while an oversized code is not', () => {
  const oversizedText = parseConversationBody(
    'send',
    JSON.stringify({ clientMessageId: M, text: 'a'.repeat(CONVERSATION_SEND_TEXT_MAX_UNITS + 1) }),
  );
  assert.equal(oversizedText.ok === false ? oversizedText.code : null, 'payload_too_large');
  assert.equal(oversizedText.ok === false ? oversizedText.status : null, 413);
  assert.equal(oversizedText.ok === false ? oversizedText.field : 'x', 'text');

  const oversizedCode = parseConversationBody(
    'verify',
    JSON.stringify({
      challengeId: H,
      submissionId: S,
      code: 'a'.repeat(CONVERSATION_PROOF_CODE_MAX_UNITS + 1),
    }),
  );
  assert.equal(oversizedCode.ok === false ? oversizedCode.code : null, 'invalid_request');
  assert.equal(oversizedCode.ok === false ? oversizedCode.status : null, 400);
  assert.equal(oversizedCode.ok === false ? oversizedCode.field : 'x', 'code');
});

test('only the transcript read carries a query, and a bare ? carries none', () => {
  assert.equal(parseConversationNoQuery(`/v1/conversations/${C}`), null);
  assert.equal(parseConversationNoQuery(`/v1/conversations/${C}?`), null);
  const refused = parseConversationNoQuery(`/v1/conversations/${C}?limit=5`);
  assert.equal(refused === null ? null : refused.reason, 'query_unknown_parameter');
  assert.equal(refused === null ? null : refused.status, 400);
});

test('the paging query leaves an omitted limit unset and inherits it from the cursor', () => {
  // An omitted limit stays omitted: the read service applies its default to a first page and a
  // continuation inherits the size its cursor carries, so the wire layer must not decide either.
  const omitted = parseConversationPageQuery(`/v1/conversations/${C}/messages`);
  assert.deepEqual(omitted.ok === true ? omitted.query : null, { limit: null, cursor: null });
  const emptyQuery = parseConversationPageQuery(`/v1/conversations/${C}/messages?`);
  assert.deepEqual(emptyQuery.ok === true ? emptyQuery.query : null, { limit: null, cursor: null });

  const both = parseConversationPageQuery(`/v1/conversations/${C}/messages?limit=7&cursor=ab_c-12`);
  assert.deepEqual(both.ok === true ? both.query : null, { limit: 7, cursor: 'ab_c-12' });

  const cursorOnly = parseConversationPageQuery(`/v1/conversations/${C}/messages?cursor=abc`);
  assert.deepEqual(cursorOnly.ok === true ? cursorOnly.query : null, { limit: null, cursor: 'abc' });

  // A standard percent-encoded name is the name it decodes to, and a decoded duplicate is a repeat.
  const encoded = parseConversationPageQuery(`/v1/conversations/${C}/messages?%6Cimit=7`);
  assert.deepEqual(encoded.ok === true ? encoded.query : null, { limit: 7, cursor: null });
  const encodedRepeat = parseConversationPageQuery(`/v1/conversations/${C}/messages?limit=7&%6Cimit=8`);
  assert.equal(encodedRepeat.ok === false ? encodedRepeat.reason : null, 'query_repeated_parameter');

  // `CONVERSATION_MESSAGE_PAGE_DEFAULT` documents the service's default; the wire layer applies none.
  assert.equal(CONVERSATION_MESSAGE_PAGE_DEFAULT, 50);

  const refusals: readonly {
    readonly url: string;
    readonly reason: string;
    readonly code: string;
    readonly field: string | null;
  }[] = [
    { url: '?role=customer', reason: 'query_unknown_parameter', code: 'invalid_request', field: null },
    { url: '?limit=5&limit=6', reason: 'query_repeated_parameter', code: 'invalid_request', field: null },
    { url: '?limit', reason: 'query_malformed', code: 'invalid_request', field: null },
    { url: '?limit=5&', reason: 'query_malformed', code: 'invalid_request', field: null },
    { url: '?limit=50%20', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?limit=%30', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?limit=5%zz', reason: 'query_malformed', code: 'invalid_request', field: null },
    { url: '?limit=5%', reason: 'query_malformed', code: 'invalid_request', field: null },
    { url: '?%7Broken=5', reason: 'query_unknown_parameter', code: 'invalid_request', field: null },
    { url: '?LIMIT=5', reason: 'query_unknown_parameter', code: 'invalid_request', field: null },
    { url: '?limit=0', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?limit=101', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?limit=007', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?limit=2.5', reason: 'query_limit_malformed', code: 'invalid_request', field: 'limit' },
    { url: '?cursor=', reason: 'query_cursor_malformed', code: 'invalid_cursor', field: 'cursor' },
    { url: '?cursor=ab+cd', reason: 'query_cursor_malformed', code: 'invalid_cursor', field: 'cursor' },
    {
      url: `?cursor=${'a'.repeat(CONVERSATION_WIRE_CURSOR_MAX_CHARACTERS + 1)}`,
      reason: 'query_cursor_malformed',
      code: 'invalid_cursor',
      field: 'cursor',
    },
  ];
  for (const entry of refusals) {
    const refused = parseConversationPageQuery(`/v1/conversations/${C}/messages${entry.url}`);
    assert.equal(refused.ok, false, entry.url);
    assert.equal(refused.ok === false ? refused.reason : null, entry.reason, entry.url);
    assert.equal(refused.ok === false ? refused.code : null, entry.code, entry.url);
    assert.equal(refused.ok === false ? refused.field : 'x', entry.field, entry.url);
    assert.equal(refused.ok === false ? refused.status : null, 400, entry.url);
  }
});

test('one query component is decoded exactly once, and only a percent escape is translated', () => {
  // The four pairs a caller can write against one component, each with the one value it must decode
  // to: `+` is a literal plus and never a form-encoded space, `%2B` is that same plus once encoded,
  // `%20` is the space, and `%252B` is a doubled escape that decodes to `a%2Bb` and stops there.
  assert.equal(decodeQueryComponent('a+b'), 'a+b');
  assert.equal(decodeQueryComponent('a%2Bb'), 'a+b');
  assert.equal(decodeQueryComponent('a%20b'), 'a b');
  assert.equal(decodeQueryComponent('a%252Bb'), 'a%2Bb');

  // The full query's cursor gate is unchanged by that: every one of those decoded components is
  // outside the cursor alphabet, so it is refused as a malformed cursor rather than accepted as a
  // token a guess might call valid.
  for (const component of ['a+b', 'a%2Bb', 'a%20b', 'a%252Bb']) {
    const refused = parseConversationPageQuery(`/v1/conversations/${C}/messages?cursor=${component}`);
    assert.equal(refused.ok, false, component);
    assert.equal(refused.ok === false ? refused.code : null, 'invalid_cursor', component);
    assert.equal(refused.ok === false ? refused.reason : null, 'query_cursor_malformed', component);
    assert.equal(refused.ok === false ? refused.field : 'x', 'cursor', component);
  }
});

test('the watched headers are read without collapsing a repeated one', () => {
  const headers = extractConversationWireHeaders([
    'Authorization', 'Bearer tkc_one.two',
    'Authorization', 'Bearer tkc_one.two',
    'X-Teekirol-Subject', 'fixture-subject-0001',
    'Content-Type', 'application/json',
    'Content-Length', '2',
    'X-Request-Id', 'caller-supplied',
  ]);
  assert.equal(headers.authorization, null);
  assert.deepEqual(headers.repeated, ['authorization']);
  assert.equal(headers.subject, 'fixture-subject-0001');
  assert.equal(headers.contentType, 'application/json');
  assert.equal(headers.declaredLength, 2);

  const single = extractConversationWireHeaders(['Authorization', 'Bearer tkc_one.two']);
  assert.equal(single.authorization, 'Bearer tkc_one.two');
  assert.equal(single.declaredLength, null);
  assert.deepEqual(single.repeated, []);

  // A declared length sent twice is reported, never read as a number.
  const unparsed = extractConversationWireHeaders(['Content-Length', '2', 'Content-Length', '2']);
  assert.equal(unparsed.declaredLength, null);
  assert.deepEqual(unparsed.repeated, ['content-length']);

  const notDecimal = extractConversationWireHeaders(['Content-Length', '2,2']);
  assert.equal(notDecimal.declaredLength, null);
  assert.deepEqual(notDecimal.repeated, []);
});

test('the media type and coding decisions are 415 refusals when they disagree', () => {
  assert.equal(checkConversationJsonMediaType('application/json'), null);
  assert.equal(checkConversationJsonMediaType('Application/JSON; charset=UTF-8'), null);
  for (const value of [null, 'text/plain', 'application/json;charset=utf-16', 'application/json;boundary=x', 'application/json;charset']) {
    const refused = checkConversationJsonMediaType(value);
    assert.equal(refused?.code, 'unsupported_media_type', String(value));
    assert.equal(refused?.status, 415, String(value));
    assert.equal(refused?.reason, 'media_type_unsupported', String(value));
  }

  assert.equal(checkConversationIdentityEncoding(null), null);
  assert.equal(checkConversationIdentityEncoding('identity'), null);
  assert.equal(checkConversationIdentityEncoding('IDENTITY'), null);
  for (const value of ['gzip', 'br', 'deflate']) {
    const refused = checkConversationIdentityEncoding(value);
    assert.equal(refused?.code, 'unsupported_media_type', value);
    assert.equal(refused?.status, 415, value);
    assert.equal(refused?.reason, 'content_encoding_unsupported', value);
  }
});

test('no refusal carries a submitted value, only its bounded reason and declared field', () => {
  const submitted = 'do-not-echo-this-text';
  const refused = parseConversationBody(
    'send',
    JSON.stringify({ clientMessageId: C, text: submitted, unexpected: submitted }),
  );
  assert.equal(refused.ok, false);
  const rendered = JSON.stringify(refused);
  assert.equal(rendered.includes(submitted), false);
});
