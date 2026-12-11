import assert from 'node:assert/strict';
import { test } from 'node:test';

import { conversationFailure } from '../outcomes.js';
import {
  CONVERSATION_BEARER_CHALLENGE,
  conversationFailureAnswer,
  conversationSuccessAnswer,
  conversationTemporaryAnswer,
} from '../http/wire-answer.js';
import { CONVERSATION_CACHE_CONTROL_HEADER, CONVERSATION_REQUEST_ID_HEADER } from '../http/wire-errors.js';

/**
 * The ordinary typed mapping of the wire layer.
 *
 * These cases are the plain, successful and controlled-failure shapes: an accepted start, receipt,
 * State, page, verdict and handoff, and the headers the contract fixes for a 401, a 404, a 429 and a
 * 503. Every value is synthetic — made-up UUIDs, a fixed clock's instants and literal text — and every
 * assertion is on the public projection only: the exact fields, the exact status and the exact headers.
 *
 * What is deliberately not here: anything adversarial, any parser boundary and any ordered precedence
 * between two refusals. Those belong to the transport and mount gates that come with a later phase.
 */

const REQUEST_ID = '0f8c9a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const M = '5a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d';
const H = '6b2c3d4e-5f60-4b7c-8d8e-9f0a1b2c3d4e';
const S = '7c3d4e5f-6a70-4c8d-9e9f-0a1b2c3d4e5f';
const MESSAGE = '9d4e5f60-7a80-4d9e-8f0a-1b2c3d4e5f60';
const CREATED_AT = '2026-12-17T09:05:00.000Z';

/** The seven fields of a State, and nothing else. */
const STATE_KEYS = [
  'access',
  'challenge',
  'conversationId',
  'createdAt',
  'handoff',
  'retrySubmissionId',
  'verificationState',
];

test('a start receipt is 201 with a Location, two fields and the fixed transport headers', () => {
  const answer = conversationSuccessAnswer(
    {
      operation: 'start',
      started: {
        ok: true,
        status: 201,
        disposition: 'created',
        conversationId: C,
        createdAt: CREATED_AT,
        location: `/v1/conversations/${C}`,
      },
    },
    REQUEST_ID,
  );

  assert.equal(answer.status, 201);
  assert.equal(answer.headers.location, `/v1/conversations/${C}`);
  assert.equal(answer.headers[CONVERSATION_REQUEST_ID_HEADER], REQUEST_ID);
  assert.equal(answer.headers[CONVERSATION_CACHE_CONTROL_HEADER], 'no-store');
  assert.equal(answer.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(answer.headers['retry-after'], undefined);
  assert.equal(answer.headers['www-authenticate'], undefined);
  assert.deepEqual(JSON.parse(answer.body), { conversationId: C, createdAt: CREATED_AT });
});

test('a receipt is 202 with exactly the five receipt fields', () => {
  const answer = conversationSuccessAnswer(
    {
      operation: 'send',
      accepted: {
        ok: true,
        status: 202,
        receipt: {
          conversationId: C,
          clientMessageId: M,
          messageId: MESSAGE,
          acceptedAt: CREATED_AT,
          status: 'accepted',
        },
      },
    },
    REQUEST_ID,
  );

  assert.equal(answer.status, 202);
  assert.equal(answer.headers.location, undefined);
  assert.deepEqual(JSON.parse(answer.body), {
    conversationId: C,
    clientMessageId: M,
    messageId: MESSAGE,
    acceptedAt: CREATED_AT,
    status: 'accepted',
  });
});

test('a State keeps its seven fields and projects no challenge or handoff record', () => {
  const answer = conversationSuccessAnswer(
    {
      operation: 'read',
      state: {
        ok: true,
        kind: 'state',
        status: 200,
        state: {
          conversationId: C,
          createdAt: CREATED_AT,
          access: 'verified',
          verificationState: 'answerable',
          challenge: { challengeId: H, expiresAt: CREATED_AT },
          retrySubmissionId: S,
          handoff: { status: 'requested' },
        },
      },
    },
    REQUEST_ID,
  );

  assert.equal(answer.status, 200);
  const body = JSON.parse(answer.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), STATE_KEYS);
  assert.deepEqual(body.challenge, { challengeId: H, expiresAt: CREATED_AT });
  assert.deepEqual(body.handoff, { status: 'requested' });
  assert.equal(body.retrySubmissionId, S);

  // A pre-case State reports the absence of every hint as the same fields, not as missing ones.
  const preCase = conversationSuccessAnswer(
    {
      operation: 'read',
      state: {
        ok: true,
        kind: 'state',
        status: 200,
        state: {
          conversationId: C,
          createdAt: CREATED_AT,
          access: 'empty',
          verificationState: 'none',
          challenge: null,
          retrySubmissionId: null,
          handoff: null,
        },
      },
    },
    REQUEST_ID,
  );
  const preCaseBody = JSON.parse(preCase.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(preCaseBody).sort(), STATE_KEYS);
  assert.equal(preCaseBody.challenge, null);
  assert.equal(preCaseBody.handoff, null);
});

test('a page keeps exactly messages and nextCursor, each message with four fields', () => {
  const answer = conversationSuccessAnswer(
    {
      operation: 'read_messages',
      page: {
        ok: true,
        kind: 'page',
        status: 200,
        page: {
          messages: [{ messageId: MESSAGE, role: 'customer', createdAt: CREATED_AT, text: 'Hello.' }],
          nextCursor: null,
        },
      },
    },
    REQUEST_ID,
  );

  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), {
    messages: [{ messageId: MESSAGE, role: 'customer', createdAt: CREATED_AT, text: 'Hello.' }],
    nextCursor: null,
  });
  const body = JSON.parse(answer.body) as { messages: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(body.messages[0]).sort(), ['createdAt', 'messageId', 'role', 'text']);
});

test('a verdict and a handoff each answer one field', () => {
  const verdict = conversationSuccessAnswer(
    {
      operation: 'verify',
      verdict: {
        ok: true,
        kind: 'verdict',
        status: 200,
        conversationId: C,
        challengeAlias: H,
        submissionId: S,
        outcome: 'mismatched',
      },
    },
    REQUEST_ID,
  );
  assert.equal(verdict.status, 200);
  assert.deepEqual(JSON.parse(verdict.body), { outcome: 'mismatched' });

  const handoff = conversationSuccessAnswer(
    { operation: 'handoff', handoff: { ok: true, kind: 'handoff', status: 200, handoff: { status: 'requested' } } },
    REQUEST_ID,
  );
  assert.equal(handoff.status, 200);
  assert.deepEqual(JSON.parse(handoff.body), { status: 'requested' });
});

test('a 401 carries the bare Bearer challenge and the shared envelope', () => {
  const answer = conversationFailureAnswer(
    conversationFailure('invalid_credential', 'secret_mismatch'),
    REQUEST_ID,
  );

  assert.equal(answer.status, 401);
  assert.equal(answer.headers['www-authenticate'], CONVERSATION_BEARER_CHALLENGE);
  assert.equal(answer.headers['retry-after'], undefined);
  assert.deepEqual(JSON.parse(answer.body), {
    error: { code: 'invalid_credential', requestId: REQUEST_ID },
  });
  assert.equal(answer.headers[CONVERSATION_REQUEST_ID_HEADER], REQUEST_ID);
});

test('a 429 and a 503 carry integer Retry-After seconds and nothing else', () => {
  const limited = conversationFailureAnswer(
    conversationFailure('rate_limited', 'rate_limited', { retryAfterSeconds: 37 }),
    REQUEST_ID,
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '37');
  assert.equal(limited.headers['www-authenticate'], undefined);

  const temporary = conversationFailureAnswer(
    conversationFailure('temporarily_unavailable', 'persistence_unavailable', { retryAfterSeconds: 1 }),
    REQUEST_ID,
  );
  assert.equal(temporary.status, 503);
  assert.equal(temporary.headers['retry-after'], '1');

  // The bounded 503 this layer answers an unexpected dependency failure with is the same shape.
  const fallback = conversationTemporaryAnswer(REQUEST_ID);
  assert.equal(fallback.status, 503);
  assert.equal(fallback.headers['retry-after'], '1');
  assert.deepEqual(JSON.parse(fallback.body), {
    error: { code: 'temporarily_unavailable', requestId: REQUEST_ID },
  });
});

test('a 404 and a 403 carry neither a challenge nor a wait', () => {
  for (const code of ['not_found', 'verification_required'] as const) {
    const answer = conversationFailureAnswer(
      conversationFailure(code, 'conversation_not_found'),
      REQUEST_ID,
    );
    assert.equal(answer.status, code === 'not_found' ? 404 : 403, code);
    assert.equal(answer.headers['www-authenticate'], undefined, code);
    assert.equal(answer.headers['retry-after'], undefined, code);
    assert.equal(JSON.parse(answer.body).error.code, code);
  }
});
