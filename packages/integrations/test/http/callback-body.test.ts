import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CALLBACK_BODY_MAX_BYTES,
  checkCallbackBody,
  readBoundedCallbackBody,
  type CallbackBodyVerdict,
  type CallbackHeaderBag,
} from '../../src/http/callback-body.js';

/**
 * The bounded callback reader every deployed callback route shares.
 *
 * The cap is inclusive and is decided on the original bytes while they are read, the encoding is
 * decided before any decode, and malformed UTF-8 is a refusal. No case re-serialises a document:
 * the accepted verdict carries the exact text, which encodes back to the same bytes.
 */

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function chunks(...parts: readonly (string | Uint8Array)[]): Uint8Array[] {
  return parts.map((part) => (typeof part === 'string' ? new TextEncoder().encode(part) : part));
}

async function read(
  parts: readonly Uint8Array[],
  options: {
    readonly headers?: CallbackHeaderBag;
    readonly maxBytes?: number;
    readonly overflowDrainBytes?: number;
  } = {},
): Promise<CallbackBodyVerdict> {
  return readBoundedCallbackBody({
    chunks: parts,
    headers: options.headers ?? JSON_HEADERS,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.overflowDrainBytes === undefined ? {} : { overflowDrainBytes: options.overflowDrainBytes }),
  });
}

test('a body of exactly the inclusive cap is accepted', async () => {
  const body = 'x'.repeat(32);
  const verdict = await read(chunks(body), { maxBytes: 32 });
  assert.equal(verdict.kind, 'accepted');
  if (verdict.kind !== 'accepted') return;
  assert.equal(verdict.text, body);
  assert.equal(verdict.byteLength, 32);
  assert.equal(new TextDecoder().decode(verdict.bytes), body, 'the original bytes are preserved');
});

test('one byte past the cap is refused without being decoded', async () => {
  const verdict = await read(chunks('x'.repeat(33)), { maxBytes: 32 });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'body_too_large');
  assert.equal(verdict.byteLength, 33);
});

test('a chunked body that grows past the cap stops being buffered', async () => {
  const verdict = await read(chunks('a'.repeat(16), 'b'.repeat(16), 'c'.repeat(4)), { maxBytes: 32 });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'body_too_large');
  // The size seen when the cap was crossed, not the finished body.
  assert.equal(verdict.byteLength, 36);
});

test('the cap counts bytes, not characters', async () => {
  // Three characters, nine UTF-8 bytes: a character count would admit this under a byte cap.
  const verdict = await read(chunks('€€€'), { maxBytes: 8 });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'body_too_large');
  assert.equal(verdict.byteLength, 9);
});

test('the default cap is the published code ceiling', async () => {
  assert.equal(CALLBACK_BODY_MAX_BYTES, 262_144);
  const byte = new Uint8Array([0x78]);
  const stream = (async function* generate() {
    for (let index = 0; index < CALLBACK_BODY_MAX_BYTES + 1; index += 1) yield byte;
  })();
  const verdict = await readBoundedCallbackBody({ chunks: stream, headers: JSON_HEADERS });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'body_too_large');
});

test('a compressed body is refused before it is read', async () => {
  const verdict = await read(chunks('{}'), {
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
  });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'unsupported_encoding');
});

test('an unimplemented charset or media type is refused', async () => {
  for (const headers of [
    { 'content-type': 'application/json; charset=utf-16' },
    { 'content-type': 'application/x-www-form-urlencoded' },
    { 'content-type': 'text/plain; charset=iso-8859-1' },
  ]) {
    const verdict = await read(chunks('{}'), { headers });
    assert.equal(verdict.kind, 'rejected', JSON.stringify(headers));
    if (verdict.kind !== 'rejected') return;
    assert.equal(verdict.failure, 'unsupported_encoding');
  }
  // Identity encoding and an explicit utf-8 charset are the supported transport.
  const accepted = await read(chunks('{}'), {
    headers: { 'content-type': 'application/json; charset="utf-8"', 'content-encoding': 'identity' },
  });
  assert.equal(accepted.kind, 'accepted');
});

test('an empty body is a missing original, not an empty document', async () => {
  const verdict = await read([]);
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'missing_body');
});

test('malformed UTF-8 is refused rather than repaired', async () => {
  // A lone continuation byte: decodable only with replacement, which would no longer be the
  // bytes the provider signed.
  const verdict = await read([new Uint8Array([0x7b, 0x80, 0x7d])]);
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'malformed_text');
});

test('a body a direct caller already holds is checked with the same rules', () => {
  const accepted = checkCallbackBody({ text: '{"a":"€"}', headers: JSON_HEADERS, maxBytes: 11 });
  assert.equal(accepted.kind, 'accepted');
  if (accepted.kind !== 'accepted') return;
  assert.equal(accepted.byteLength, 11);
  assert.equal(new TextDecoder().decode(accepted.bytes), '{"a":"€"}');

  const tooLarge = checkCallbackBody({ text: '{"a":"€"}', headers: JSON_HEADERS, maxBytes: 10 });
  assert.equal(tooLarge.kind === 'rejected' ? tooLarge.failure : '', 'body_too_large');

  const encoded = checkCallbackBody({
    bytes: new Uint8Array([0x7b, 0x7d]),
    headers: { 'content-type': 'application/json' },
    maxBytes: 2,
  });
  assert.equal(encoded.kind, 'accepted');
  if (encoded.kind !== 'accepted') return;
  assert.equal(encoded.text, '{}');
});

test('a cap above the platform envelope is clamped to it', async () => {
  // No public option can widen what a callback reader accepts.
  const overCeiling = await read(chunks('x'.repeat(CALLBACK_BODY_MAX_BYTES + 1)), {
    maxBytes: CALLBACK_BODY_MAX_BYTES * 4,
  });
  assert.equal(overCeiling.kind, 'rejected');
  if (overCeiling.kind !== 'rejected') return;
  assert.equal(overCeiling.failure, 'body_too_large');

  const atCeiling = await read(chunks('x'.repeat(CALLBACK_BODY_MAX_BYTES)), {
    maxBytes: CALLBACK_BODY_MAX_BYTES * 4,
  });
  assert.equal(atCeiling.kind, 'accepted');

  // A narrower endpoint limit still wins.
  const tighter = await read(chunks('x'.repeat(5)), { maxBytes: 4 });
  assert.equal(tighter.kind === 'rejected' ? tighter.failure : '', 'body_too_large');
});

test('an overflow drain drops the excess without holding the handler open', async () => {
  let pulled = 0;
  const byte = new Uint8Array([0x78]);
  const stream = (async function* generate() {
    for (let index = 0; index < 32; index += 1) {
      pulled += 1;
      yield byte;
    }
  })();

  const verdict = await readBoundedCallbackBody({
    chunks: stream,
    headers: JSON_HEADERS,
    maxBytes: 8,
    overflowDrainBytes: 10,
  });

  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'body_too_large');
  // The size is the one seen when the cap was crossed, not the drained total.
  assert.equal(verdict.byteLength, 9);
  // Eight buffered, one crossing, ten drained and then the read stops.
  assert.equal(pulled, 19);
});

test('a leading byte order mark is preserved for the signature check', async () => {
  const body = '\uFEFF{"a":1}';
  const verdict = await read(chunks(body));
  assert.equal(verdict.kind, 'accepted');
  if (verdict.kind !== 'accepted') return;
  // Stripping the BOM would decode to different text than the bytes the signature covers.
  assert.equal(verdict.text, body);
  assert.deepEqual([...verdict.bytes], [...new TextEncoder().encode(body)]);
  assert.equal(verdict.byteLength, 10);
});

test('direct text that is not well formed is refused instead of encoded', () => {
  // A lone surrogate would be encoded as U+FFFD, so the bytes would no longer be the caller's.
  const verdict = checkCallbackBody({ text: '{"a":"\uD800"}', headers: JSON_HEADERS });
  assert.equal(verdict.kind, 'rejected');
  if (verdict.kind !== 'rejected') return;
  assert.equal(verdict.failure, 'malformed_text');

  // A surrogate pair is one character and encodes exactly as received.
  const paired = checkCallbackBody({ text: '{"a":"\u{1F600}"}', headers: JSON_HEADERS });
  assert.equal(paired.kind, 'accepted');
  if (paired.kind !== 'accepted') return;
  assert.equal(new TextDecoder().decode(paired.bytes), '{"a":"\u{1F600}"}');
});

test('the transport has to name exactly one encoding and charset', async () => {
  const ambiguous: readonly CallbackHeaderBag[] = [
    { 'content-type': ['application/json', 'text/plain'] },
    { 'content-type': 'application/json; charset=utf-8; charset=utf-16' },
    { 'content-encoding': ['identity', 'identity'] },
  ];
  for (const headers of ambiguous) {
    const verdict = await read(chunks('{}'), { headers });
    assert.equal(verdict.kind, 'rejected', JSON.stringify(headers));
    if (verdict.kind !== 'rejected') return;
    assert.equal(verdict.failure, 'unsupported_encoding');
  }
  // One media type with one supported charset is the negotiated transport.
  const accepted = await read(chunks('{}'), {
    headers: { 'content-type': ['application/json; charset=utf-8'] },
  });
  assert.equal(accepted.kind, 'accepted');
});
