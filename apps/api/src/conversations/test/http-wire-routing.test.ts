import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONVERSATION_OPERATION_IDS,
  conversationOperationRoute,
  conversationRequestPath,
  isConversationV1Path,
  matchConversationRoute,
  validateConversationPathIdentifiers,
  type ConversationOperationId,
  type ConversationOperationRoute,
} from '../http/routing.js';

/**
 * The route table is the one place that says which method-and-suffix pair is which operation.
 *
 * These cases pin the eight declared operations, the shapes the contract attaches to each, and the
 * fact that everything else — another method, another suffix, another base path — is classified as
 * unrouted rather than guessed at. The identifiers used here are synthetic UUIDv4 values.
 */

const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const M = '5a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d';
const H = '6b2c3d4e-5f60-4b7c-8d8e-9f0a1b2c3d4e';
const S = '7c3d4e5f-6a70-4c8d-9e9f-0a1b2c3d4e5f';

function operationRoute(method: string, url: string): ConversationOperationRoute {
  const match = matchConversationRoute(method, url);
  assert.equal(match.kind, 'operation', `${method} ${url} should be a declared operation`);
  return match as ConversationOperationRoute;
}

test('the eight declared operations classify with their method, scope and shape', () => {
  assert.equal(CONVERSATION_OPERATION_IDS.length, 8);
  const expected: readonly {
    readonly method: string;
    readonly url: string;
    readonly operation: ConversationOperationId;
    readonly scope: string;
    readonly bodyExpectation: string;
    readonly queryExpectation: string;
  }[] = [
    { method: 'POST', url: '/v1/conversations', operation: 'start', scope: 'start', bodyExpectation: 'object', queryExpectation: 'none' },
    { method: 'POST', url: `/v1/conversations/${C}/messages`, operation: 'send', scope: 'send', bodyExpectation: 'object', queryExpectation: 'none' },
    { method: 'POST', url: `/v1/conversations/${C}/messages/${M}/retry`, operation: 'send_retry', scope: 'retry', bodyExpectation: 'none', queryExpectation: 'none' },
    { method: 'GET', url: `/v1/conversations/${C}`, operation: 'read', scope: 'read', bodyExpectation: 'none', queryExpectation: 'none' },
    { method: 'GET', url: `/v1/conversations/${C}/messages`, operation: 'read_messages', scope: 'read', bodyExpectation: 'none', queryExpectation: 'page' },
    { method: 'POST', url: `/v1/conversations/${C}/verification`, operation: 'verify', scope: 'verify', bodyExpectation: 'object', queryExpectation: 'none' },
    { method: 'POST', url: `/v1/conversations/${C}/verification/${H}/submissions/${S}/retry`, operation: 'verify_retry', scope: 'verify', bodyExpectation: 'none', queryExpectation: 'none' },
    { method: 'POST', url: `/v1/conversations/${C}/handoff`, operation: 'handoff', scope: 'handoff', bodyExpectation: 'object', queryExpectation: 'none' },
  ];
  for (const entry of expected) {
    const route = operationRoute(entry.method, entry.url);
    assert.equal(route.operation, entry.operation, entry.url);
    assert.equal(route.method, entry.method);
    assert.equal(route.scopeOperation, entry.scope);
    assert.equal(route.bodyExpectation, entry.bodyExpectation);
    assert.equal(route.queryExpectation, entry.queryExpectation);
  }
});

test('the identifiers each route carries are captured raw and nothing else is', () => {
  const start = operationRoute('POST', '/v1/conversations');
  assert.deepEqual(start.identifiers, {
    conversationId: null,
    clientMessageId: null,
    challengeAlias: null,
    submissionId: null,
  });

  const retry = operationRoute('POST', `/v1/conversations/${C}/messages/${M}/retry`);
  assert.equal(retry.identifiers.conversationId, C);
  assert.equal(retry.identifiers.clientMessageId, M);
  assert.equal(retry.identifiers.challengeAlias, null);

  const verifyRetry = operationRoute(
    'POST',
    `/v1/conversations/${C}/verification/${H}/submissions/${S}/retry`,
  );
  assert.equal(verifyRetry.identifiers.challengeAlias, H);
  assert.equal(verifyRetry.identifiers.submissionId, S);
});

test('a query string, a fragment and one trailing slash do not change the operation', () => {
  const withQuery = operationRoute('GET', `/v1/conversations/${C}/messages?limit=25&cursor=abc`);
  assert.equal(withQuery.operation, 'read_messages');
  const trailing = operationRoute('POST', `/v1/conversations/${C}/handoff/`);
  assert.equal(trailing.operation, 'handoff');
  assert.equal(conversationRequestPath(`/v1/conversations/${C}/messages?limit=1#fragment`), `/v1/conversations/${C}/messages`);
});

test('another method, another suffix or another base path is unrouted, not guessed', () => {
  const unrouted: readonly (readonly [string, string])[] = [
    ['DELETE', `/v1/conversations/${C}`],
    ['PUT', '/v1/conversations'],
    ['GET', '/v1/conversations'],
    ['POST', `/v1/conversations/${C}`],
    ['POST', `/v1/conversations/${C}/messages/${M}`],
    ['POST', `/v1/conversations/${C}/messages/${M}/retry/extra`],
    ['GET', '/v1/conversationss'],
    ['POST', '/v1/other/conversations'],
    ['POST', '/coordination/merchant-callback'],
    ['POST', `/v1//conversations/${C}/handoff`],
    ['POST', 'v1/conversations'],
  ];
  for (const [method, url] of unrouted) {
    assert.equal(matchConversationRoute(method, url).kind, 'unrouted', `${method} ${url}`);
  }
});

test('the byte adapter recognises the v1 base path and no other route', () => {
  assert.equal(isConversationV1Path('/v1/conversations'), true);
  assert.equal(isConversationV1Path(`/v1/conversations/${C}/messages?limit=5`), true);
  assert.equal(isConversationV1Path('/V1/Conversations'), true);
  assert.equal(isConversationV1Path('/coordination/merchant-callback'), false);
  assert.equal(isConversationV1Path('/health'), false);
  assert.equal(isConversationV1Path('/v1/conversation'), false);
  assert.equal(isConversationV1Path(undefined), false);
});

test('a canonical UUIDv4 path is accepted and a malformed one is a 400 with a bounded reason', () => {
  assert.equal(validateConversationPathIdentifiers(operationRoute('POST', '/v1/conversations')), null);
  assert.equal(
    validateConversationPathIdentifiers(operationRoute('GET', `/v1/conversations/${C}/messages`)),
    null,
  );

  const uppercase = operationRoute('GET', `/v1/conversations/${C.toUpperCase()}/messages`);
  assert.deepEqual(validateConversationPathIdentifiers(uppercase), {
    ok: false,
    code: 'invalid_request',
    status: 400,
    reason: 'malformed_conversation_id',
  });

  const notV4 = operationRoute('GET', '/v1/conversations/3f0c1a2b-4d5e-1f60-8a71-9b2c3d4e5f60');
  assert.equal(validateConversationPathIdentifiers(notV4)?.reason, 'malformed_conversation_id');

  const encoded = operationRoute('POST', `/v1/conversations/${C}/messages/%35a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d/retry`);
  assert.equal(validateConversationPathIdentifiers(encoded)?.reason, 'malformed_client_message_id');

  // Percent-escaped segments are never decoded, so a traversal spelling cannot become an id.
  const traversal = operationRoute('POST', '/v1/conversations/..%2F..%2F/messages');
  assert.equal(validateConversationPathIdentifiers(traversal)?.reason, 'malformed_conversation_id');
});

test('the operation metadata is available without a path', () => {
  const handoff = conversationOperationRoute('handoff');
  assert.equal(handoff.method, 'POST');
  assert.equal(handoff.bodyExpectation, 'object');
  const page = conversationOperationRoute('read_messages');
  assert.equal(page.queryExpectation, 'page');
});
