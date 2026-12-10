import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_CURSOR_PAGE,
  TRANSCRIPT_CURSOR_TTL_SECONDS,
  TRANSCRIPT_CURSOR_VERSION,
  TranscriptCursorCodec,
  isTranscriptCursorKey,
  type TranscriptCursorDecoding,
  type TranscriptCursorPosition,
  type TranscriptCursorRefusal,
} from '../cursor.js';

/**
 * The cursor contract: one opaque, authenticated, encrypted position and nothing more.
 *
 * These are unit tests over the module alone — no database, no store and no service — because the
 * cursor is the one value in the read path a client can hold and hand back later. Each test names one
 * property a caller depends on: the walk's own positions come back unchanged, a changed byte is
 * refused, the absolute lifetime is fixed, another owner's cursor is not this caller's, and the page
 * size a walk started with is the page size it continues with.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const ENDPOINT = 'web_chat_fixture';
const KEY = new Uint8Array(32).fill(7);

/** The authenticated owner tuple every encoding and binding of these tests is built from. */
const OWNER_TUPLE = {
  companyId: COMPANY,
  principalId: PRINCIPAL,
  ownerId: OWNER,
  endpoint: ENDPOINT,
} as const;

const START = new Date('2026-02-01T00:00:00.000Z');

function codec(at: Date = START): TranscriptCursorCodec {
  return new TranscriptCursorCodec({ key: KEY, now: () => at });
}

/** The accepted position, or a failed assertion naming the refusal. */
function accepted(decoded: TranscriptCursorDecoding): TranscriptCursorPosition {
  if (!decoded.ok) assert.fail(`the cursor was refused: ${decoded.reason}`);
  return decoded.position;
}

/** The refusal, or a failed assertion: an accepted cursor is a broken test, not a pass. */
function refused(decoded: TranscriptCursorDecoding): TranscriptCursorRefusal {
  if (decoded.ok) assert.fail('the cursor was accepted');
  return decoded.reason;
}

function encoding(): Parameters<TranscriptCursorCodec['encode']>[0] {
  return {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: 37,
    watermark: 237n,
    lastScanned: 37n,
  };
}

test('a cursor round-trips the walk position it was given, and nothing else', () => {
  const subject = codec();
  const token = subject.encode(encoding());
  const decoded = subject.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  const position = accepted(decoded);
  assert.equal(position.version, TRANSCRIPT_CURSOR_VERSION);
  assert.deepEqual(position.owner, OWNER_TUPLE);
  assert.equal(position.conversationId, CONVERSATION);
  assert.equal(position.pageSize, 37);
  assert.equal(position.watermark, 237n);
  assert.equal(position.lastScanned, 37n);
  assert.equal(position.issuedAt.toISOString(), START.toISOString());
  assert.equal(
    position.expiresAt.getTime() - position.issuedAt.getTime(),
    TRANSCRIPT_CURSOR_TTL_SECONDS * 1_000,
  );
  // The token is opaque: it carries no readable identifier of the walk it describes.
  assert.equal(token.includes(CONVERSATION), false);
  assert.equal(token.includes(COMPANY), false);
  assert.equal(token.includes(ENDPOINT), false);
});

test('two encodings of the same walk differ, because every IV is fresh', () => {
  const subject = codec();
  assert.notEqual(subject.encode(encoding()), subject.encode(encoding()));
});

test('one changed character of a token is refused, never repaired', () => {
  const subject = codec();
  const token = subject.encode(encoding());
  const flipped = `${token.slice(0, 12)}${token[12] === 'A' ? 'B' : 'A'}${token.slice(13)}`;
  const decoded = subject.decode(flipped, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(refused(decoded), 'malformed');
});

test('a token of another key, another owner or another conversation is not this read', () => {
  const foreign = new TranscriptCursorCodec({ key: new Uint8Array(32).fill(9), now: () => START });
  const ours = codec();
  const token = ours.encode(encoding());

  const wrongKey = ours.decode(foreign.encode(encoding()), {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(wrongKey.ok, false);

  // Another principal, another subject owner and another endpoint are each a foreign cursor: the
  // tuple is compared as a whole, not by the one field a caller happens to keep.
  const wrongPrincipal = ours.decode(token, {
    owner: { ...OWNER_TUPLE, principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(refused(wrongPrincipal), 'owner_mismatch');

  const wrongOwner = ours.decode(token, {
    owner: { ...OWNER_TUPLE, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(refused(wrongOwner), 'owner_mismatch');

  const wrongEndpoint = ours.decode(token, {
    owner: { ...OWNER_TUPLE, endpoint: 'sms_otp_fixture' },
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(refused(wrongEndpoint), 'owner_mismatch');

  const wrongConversation = ours.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: '44444444-4444-4444-8444-444444444444',
    pageSize: null,
  });
  assert.equal(refused(wrongConversation), 'conversation_mismatch');
});

test('a continuation inherits the walk page size, and an explicit different size is refused', () => {
  const subject = codec();
  const token = subject.encode(encoding());

  const inherited = subject.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(accepted(inherited).pageSize, 37);

  const crossed = subject.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: 38,
  });
  assert.equal(refused(crossed), 'page_size_mismatch');
});

test('the lifetime is absolute: the same token expires and a continuation keeps its own start', () => {
  let at = START;
  const subject = new TranscriptCursorCodec({ key: KEY, now: () => at });
  const token = subject.encode(encoding());

  at = new Date(START.getTime() + TRANSCRIPT_CURSOR_TTL_SECONDS * 1_000 - 1);
  const stillLive = subject.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(stillLive.ok, true);

  at = new Date(START.getTime() + TRANSCRIPT_CURSOR_TTL_SECONDS * 1_000);
  const expired = subject.decode(token, {
    owner: OWNER_TUPLE,
    conversationId: CONVERSATION,
    pageSize: null,
  });
  assert.equal(refused(expired), 'expired');

  // A continuation encoded later from the same walk start inherits that start's deadline, so it is
  // live exactly while the walk it belongs to is.
  at = new Date(START.getTime() + 60_000);
  const continuedToken = subject.encodeAt({ ...encoding(), lastScanned: 74n }, START);
  const continuedPosition = accepted(
    subject.decode(continuedToken, {
      owner: OWNER_TUPLE,
      conversationId: CONVERSATION,
      pageSize: null,
    }),
  );
  assert.equal(continuedPosition.issuedAt.toISOString(), START.toISOString());
  assert.equal(continuedPosition.lastScanned, 74n);
});

test('a hostile string is refused before it is decrypted', () => {
  const subject = codec();
  const longToken = 'A'.repeat(4_096);
  for (const token of [longToken, '', 'not base64url!!', 'AAAA', 'AAAA=', 'A']) {
    const decoded = subject.decode(token, {
      owner: OWNER_TUPLE,
      conversationId: CONVERSATION,
      pageSize: null,
    });
    assert.equal(refused(decoded), 'malformed');
  }
});

test('a cursor of another version is refused as a version, not as a bad key', () => {
  const subject = codec();
  const token = subject.encode(encoding());
  const bytes = Buffer.from(token, 'base64url');
  bytes[0] = TRANSCRIPT_CURSOR_VERSION + 1;
  const decoded = subject.decodeAuthenticated(bytes.toString('base64url'));
  assert.equal(refused(decoded), 'unsupported_version');
});

test('an encoding refuses a walk it could not describe', () => {
  const subject = codec();
  assert.throws(() => subject.encode({ ...encoding(), pageSize: 0 }));
  assert.throws(() => subject.encode({ ...encoding(), pageSize: MAX_CURSOR_PAGE + 1 }));
  assert.throws(() =>
    subject.encode({
      ...encoding(),
      conversationId: 'not-a-conversation',
    }),
  );
  assert.throws(() => subject.encode({ ...encoding(), lastScanned: -1n }));
  // The owner tuple is required in full: a missing owner or endpoint is not a walk this codec writes.
  assert.throws(() =>
    subject.encode({
      ...encoding(),
      owner: { ...OWNER_TUPLE, ownerId: 'not-an-owner' },
    }),
  );
  assert.throws(() =>
    subject.encode({
      ...encoding(),
      owner: { ...OWNER_TUPLE, endpoint: 'not an endpoint' },
    }),
  );
});

test('the trusted company, principal and owner shapes are accepted while C stays a canonical v4', () => {
  const subject = codec();
  // Provisioning writes canonical UUIDs whose version nibble is not pinned, so a walk of such a tenant
  // is a real walk; the conversation stays the public v4 identifier.
  const provisioned = {
    companyId: '0190a5c1-7f3a-7c4d-9b2e-6f1d0c8a4b21',
    principalId: '0190a5c1-7f3b-7d55-a1f4-2c9e8b7a6d10',
    ownerId: '0190a5c1-7f3c-7e66-8c33-5b2a9d0e1f42',
    endpoint: ENDPOINT,
  } as const;
  const token = subject.encode({ ...encoding(), owner: provisioned });
  assert.deepEqual(
    accepted(
      subject.decode(token, { owner: provisioned, conversationId: CONVERSATION, pageSize: null }),
    ).owner,
    provisioned,
  );
  // A conversation that is not a canonical v4 is not one this codec writes.
  assert.throws(() =>
    subject.encode({ ...encoding(), conversationId: '0190a5c1-7f3a-7c4d-9b2e-6f1d0c8a4b21' }),
  );
});

test('the key is exactly 32 independent bytes and nothing else is accepted', () => {
  assert.equal(isTranscriptCursorKey(KEY), true);
  assert.equal(isTranscriptCursorKey(new Uint8Array(16)), false);
  assert.equal(isTranscriptCursorKey(new Uint8Array(64)), false);
  assert.equal(isTranscriptCursorKey('a'.repeat(32)), false);
  assert.throws(() => new TranscriptCursorCodec({ key: new Uint8Array(16) }));
});
