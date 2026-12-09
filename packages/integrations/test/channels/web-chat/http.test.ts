import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CHAT_SESSION_HEADER } from '../../../src/channels/web-chat/session.js';
import {
  createHttpWebChatClient,
  sendMessageRequestSchema,
  WebChatApiError,
  webChatEndpoints,
  type FetchLike,
} from '../../../src/channels/web-chat/http.js';
import { deriveCustomerChatView } from '../../../src/channels/web-chat/view.js';
import { fixtures } from './fixtures.js';

const SESSION_ID = 'chatSession8f21a0bbccddeeff0011';
const VIEW = deriveCustomerChatView(fixtures.caseSnapshot, { now: '2026-03-04T02:25:00.000Z' });

interface Call {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

function fakeFetch(responses: readonly { status?: number; body: unknown }[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected call ${calls.length} to ${url}`);
    return {
      ok: (next.status ?? 200) < 400,
      status: next.status ?? 200,
      text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body)),
    };
  };
  return { fetch, calls };
}

test('the client sends the session header and parses a conversation response', async () => {
  const { fetch, calls } = fakeFetch([
    {
      body: {
        session: { sessionId: SESSION_ID, address: 'chat-session-chatsession8', createdAt: '2026-03-04T02:15:00.000Z' },
        view: VIEW,
        lockedCase: null,
        transcript: [
          {
            messageId: '22222222-0000-4000-8000-000000000001',
            role: 'customer',
            channel: 'web_chat',
            text: 'I need to move my booking to Friday.',
            at: '2026-03-04T02:15:00.000Z',
            resolution: null,
          },
        ],
      },
    },
  ]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001/', fetch });

  const response = await api.loadConversation({ sessionId: SESSION_ID });

  assert.equal(calls[0]?.url, `http://localhost:3001${webChatEndpoints.conversation}`);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.headers?.[CHAT_SESSION_HEADER], SESSION_ID);
  assert.equal(response.view?.action.state, 'confirmed');
  assert.equal(response.view?.action.fee?.text, 'AUD 15.00');
  assert.equal(response.transcript.length, 1);
  assert.equal(response.lockedCase, null);
});

test('a message submission carries the client message id used for deduplication', async () => {
  const { fetch, calls } = fakeFetch([
    { status: 202, body: { outcome: 'accepted', messageId: '22222222-0000-4000-8000-000000000001' } },
  ]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001', fetch });

  const response = await api.sendMessage({
    sessionId: SESSION_ID,
    clientMessageId: 'wc-2026-03-04-0001',
    text: 'I need to move my booking to Friday.',
  });

  assert.equal(response.outcome, 'accepted');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), {
    clientMessageId: 'wc-2026-03-04-0001',
    text: 'I need to move my booking to Friday.',
  });
  assert.equal(calls[0]?.headers?.['content-type'], 'application/json');
});

test('the request schema rejects an empty message before any call is made', async () => {
  const { fetch, calls } = fakeFetch([]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001', fetch });
  assert.throws(() =>
    api.sendMessage({ sessionId: SESSION_ID, clientMessageId: 'wc-2026-03-04-0001', text: '' }),
  );
  assert.equal(calls.length, 0);
  assert.equal(sendMessageRequestSchema.safeParse({ clientMessageId: 'x', text: 'hi' }).success, false);
});

test('an API error body becomes a typed error, not a parse failure', async () => {
  const { fetch } = fakeFetch([
    { status: 401, body: { code: 'unknown_session', detail: 'That conversation has expired. Start a new chat.' } },
  ]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001', fetch });

  await assert.rejects(api.loadConversation({ sessionId: SESSION_ID }), (error: unknown) => {
    assert.ok(error instanceof WebChatApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, 'unknown_session');
    return true;
  });
});

test('a response that drifts from the contract is rejected rather than rendered', async () => {
  const { fetch } = fakeFetch([
    { body: { session: { sessionId: SESSION_ID }, view: null, lockedCase: null, transcript: [] } },
  ]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001', fetch });

  await assert.rejects(api.startChatSession(), (error: unknown) => {
    assert.ok(error instanceof WebChatApiError);
    assert.equal(error.code, 'unexpected_response');
    assert.ok(error.issues.length > 0);
    return true;
  });
});

test('verification and confirmation calls post to their endpoints', async () => {
  const { fetch, calls } = fakeFetch([
    {
      body: {
        outcome: 'verified',
        detail: 'Verified for this booking.',
        verification: {
          verificationId: 'bbbbbbbb-0000-4000-8000-000000000001',
          status: 'succeeded',
          actions: ['booking.update'],
          resourceSuffix: '…4051',
          expiresAt: '2026-03-04T03:15:00.000Z',
          attemptsUsed: 1,
          attemptsLimit: 3,
          verified: true,
        },
        attemptsUsed: 1,
        attemptsLimit: 3,
        expiresAt: '2026-03-04T03:15:00.000Z',
      },
    },
    {
      body: {
        outcome: 'pending',
        detail: 'The change is submitted and waiting on the booking system.',
        operation: {
          operationId: 'ffffffff-0000-4000-8000-000000000001',
          status: 'in_flight',
          statusDetail: 'dispatched',
          requiresReconciliation: false,
        },
        blockedReason: null,
      },
    },
  ]);
  const api = createHttpWebChatClient({ baseUrl: 'http://localhost:3001', fetch });

  const verification = await api.submitVerification({
    sessionId: SESSION_ID,
    caseId: fixtures.caseSnapshot.case.caseId,
    action: 'booking.update',
    resourceId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051',
    code: '314159',
  });
  assert.equal(verification.outcome, 'verified');
  assert.equal(calls[0]?.url, `http://localhost:3001${webChatEndpoints.verification}`);

  const confirmation = await api.confirmAction({
    sessionId: SESSION_ID,
    caseId: fixtures.caseSnapshot.case.caseId,
    proposalId: 'cccccccc-0000-4000-8000-000000000001',
    parametersDigest: fixtures.caseSnapshot.proposal?.parametersDigest ?? '',
  });
  assert.equal(confirmation.outcome, 'pending');
  assert.equal(calls[1]?.url, `http://localhost:3001${webChatEndpoints.confirmation}`);
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), {
    caseId: fixtures.caseSnapshot.case.caseId,
    proposalId: 'cccccccc-0000-4000-8000-000000000001',
    parametersDigest: fixtures.caseSnapshot.proposal?.parametersDigest,
    acknowledgedEffects: true,
  });
});
