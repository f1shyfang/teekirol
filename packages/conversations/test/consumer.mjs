/**
 * External runtime consumer sample for `@teekirol/conversations`.
 *
 * This file stands in for a partner backend: it imports only the public package
 * name, injects an ordinary mock Fetch, and runs the eight documented
 * operations plus one caller-managed recovery, with no server and no network.
 *
 * Run it from a fresh project that installed the packed tarball:
 *
 *   npm install --offline --no-audit --no-fund /path/to/teekirol-conversations-0.1.0.tgz
 *   node consumer.mjs
 *
 * All identifiers, text and codes are synthetic. Standard output reports only
 * request and operation counts.
 */
import assert from 'node:assert/strict';

import {
  ConversationsClient,
  ConversationsError,
  ConversationsNetworkError,
} from '@teekirol/conversations';

const BASE_URL = 'https://partner.example';
const ORIGIN = 'https://partner.example';
const CONVERSATION_ID = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';
const START_KEY = '5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47';
const CLIENT_MESSAGE_ID = '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8';
const CHALLENGE_ID = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SUBMISSION_ID = '9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a';
const MESSAGE_ID = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const REQUEST_ID = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';
const CURSOR = 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const EXPIRES_AT = '2025-01-15T09:35:00.000Z';
const SUBJECT = 'partner-alias_9f3c2a';
const TOKEN = `tkc_${CONVERSATION_ID}.${'A'.repeat(43)}`;

const RECEIPT = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  messageId: MESSAGE_ID,
  acceptedAt: ACCEPTED_AT,
  status: 'accepted',
};

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID, ...headers },
  });
}

function failure(status, code, headers = {}) {
  return json(status, { error: { code, requestId: REQUEST_ID } }, headers);
}

/** Route key: an operation is identified by method and path, not by query. */
function routeKey(url, init) {
  return `${init.method} ${new URL(url).pathname}`;
}

/**
 * Ordinary mock Fetch: each route answers from a small queue of responders and
 * every call is recorded so the sample can check what left the client.
 */
function createMockTransport(script) {
  const calls = [];
  const queues = new Map(Object.entries(script).map(([key, responders]) => [key, [...responders]]));
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const key = routeKey(url, init);
    const queue = queues.get(key);
    assert.ok(queue !== undefined && queue.length > 0, `unexpected request: ${key}`);
    return queue.shift()(init);
  };
  return { calls, fetch };
}

const transport = createMockTransport({
  'POST /v1/conversations': [() => json(201, { conversationId: CONVERSATION_ID, createdAt: CREATED_AT })],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages`]: [
    () => failure(503, 'temporarily_unavailable', { 'retry-after': '5' }),
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages/${CLIENT_MESSAGE_ID}/retry`]: [() => json(202, RECEIPT)],
  [`GET /v1/conversations/${CONVERSATION_ID}`]: [
    () =>
      json(200, {
        conversationId: CONVERSATION_ID,
        createdAt: CREATED_AT,
        access: 'empty',
        verificationState: 'answerable',
        challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
        retrySubmissionId: null,
        handoff: null,
      }),
  ],
  [`GET /v1/conversations/${CONVERSATION_ID}/messages`]: [
    () =>
      json(200, {
        messages: [{ messageId: MESSAGE_ID, role: 'customer', createdAt: ACCEPTED_AT, text: 'Synthetic sample text.' }],
        nextCursor: CURSOR,
      }),
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/verification`]: [() => json(200, { outcome: 'verified' })],
  [`POST /v1/conversations/${CONVERSATION_ID}/verification/${CHALLENGE_ID}/submissions/${SUBMISSION_ID}/retry`]: [
    () => json(200, { outcome: 'verified' }),
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/handoff`]: [() => json(200, { status: 'requested' })],
});

const client = new ConversationsClient({
  baseUrl: BASE_URL,
  token: TOKEN,
  subject: SUBJECT,
  fetch: transport.fetch,
});

// 1. Start once with the caller's retained idempotency key.
const started = await client.startConversation({ idempotencyKey: START_KEY });
assert.equal(started.conversationId, CONVERSATION_ID);
assert.equal(started.createdAt, CREATED_AT);

// 2. Submit one message. All identifiers stay local, so the caller can recover.
const text = 'Synthetic sample text.';
try {
  await client.sendMessage({ conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, text });
  assert.fail('the mocked first send is expected to be ambiguous');
} catch (error) {
  assert.ok(error instanceof ConversationsError);
  assert.equal(error.status, 503);
  assert.equal(error.code, 'temporarily_unavailable');
  assert.equal(error.retryAfterSeconds, 5);
  assert.equal(error.commitUnknown, true);
  assert.equal(error.requestId, REQUEST_ID);
}

// 3. Recover an ambiguous send only through the empty retry endpoint.
const receipt = await client.retryMessage({ conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID });
assert.equal(receipt.messageId, MESSAGE_ID);
assert.equal(receipt.status, 'accepted');

// 4. Read the caller's own state; H and S are only what the state discloses.
const state = await client.getConversation({ conversationId: CONVERSATION_ID });
assert.equal(state.access, 'empty');
assert.equal(state.verificationState, 'answerable');
assert.equal(state.challenge?.challengeId, CHALLENGE_ID);

// 5. Page through currently authorized messages.
const page = await client.listMessages({ conversationId: CONVERSATION_ID, limit: 25, cursor: CURSOR });
assert.equal(page.messages.length, 1);
assert.equal(page.nextCursor, CURSOR);

// 6. Submit proof for the existing challenge, then 7. retry it bodylessly.
const verdict = await client.submitVerification({
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
  code: '482913',
});
assert.equal(verdict.outcome, 'verified');
const retried = await client.retryVerification({
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
});
assert.equal(retried.outcome, 'verified');

// 8. Explicitly request an adviser.
const handoff = await client.requestHandoff({ conversationId: CONVERSATION_ID });
assert.equal(handoff.status, 'requested');
assert.equal(client.subject, SUBJECT);

// The wire stayed inside the contract: one origin, one request per attempt and
// zero body bytes on every GET and retry.
assert.equal(transport.calls.length, 8);
for (const call of transport.calls) {
  assert.equal(new URL(call.url).origin, ORIGIN);
  assert.equal(call.init.redirect, 'error');
  assert.equal(call.init.credentials, 'omit');
  if (call.init.method === 'GET' || call.url.endsWith('/retry')) {
    assert.equal(call.init.body, undefined);
    assert.equal(Object.hasOwn(call.init.headers, 'content-type'), false);
  }
}

// A transport that fails before a response is distinguishable from a server
// verdict, and the client never repeats the body on its own.
const unreachable = new ConversationsClient({
  baseUrl: BASE_URL,
  token: TOKEN,
  subject: SUBJECT,
  fetch: async () => {
    throw new TypeError('synthetic connection failure');
  },
});
await assert.rejects(unreachable.startConversation({ idempotencyKey: START_KEY }), (error) => {
  assert.ok(error instanceof ConversationsNetworkError);
  assert.equal(error.status, 0);
  assert.equal(error.code, 'network_error');
  assert.equal(error.commitUnknown, true);
  return true;
});

console.log(`consumer.mjs ok: 8 operations, ${transport.calls.length} authenticated calls, 1 recovery`);
