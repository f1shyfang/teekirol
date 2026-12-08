import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LoaderFunctionArgs, ActionFunctionArgs } from '@remix-run/node';
import {
  WebChatApiError,
  webChatEndpoints,
  type ChatSessionResponse,
  type ConfirmationResponse,
  type SendMessageResponse,
  type VerificationResponse,
  type WebChatApi,
} from '@teekirol/integrations';

import { chatAction, chatLoader, type ChatRouteData } from '../../app/lib/web-chat/route.server.js';

const SESSION_ID = 'chatSession8f21a0bbccddeeff0011';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';

interface Calls {
  started: number;
  loaded: string[];
  sent: { sessionId: string; clientMessageId: string; text: string }[];
  verified: { caseId: string; action: string; code: string; resourceId?: string }[];
  confirmed: { caseId: string; proposalId: string; parametersDigest: string }[];
}

function conversation(overrides: Partial<ChatSessionResponse> = {}): ChatSessionResponse {
  return {
    session: { sessionId: SESSION_ID, address: 'chat-session-chatsession8', createdAt: '2026-03-04T02:15:00.000Z' },
    view: null,
    lockedCase: null,
    transcript: [],
    ...overrides,
  };
}

function fakeApi(script: {
  load?: (sessionId: string) => ChatSessionResponse | Error;
  send?: SendMessageResponse | Error;
  verify?: VerificationResponse | Error;
  confirm?: ConfirmationResponse | Error;
} = {}) {
  const calls: Calls = { started: 0, loaded: [], sent: [], verified: [], confirmed: [] };
  const api: WebChatApi = {
    async startChatSession() {
      calls.started += 1;
      return conversation();
    },
    async loadConversation({ sessionId }) {
      calls.loaded.push(sessionId);
      const result = script.load?.(sessionId) ?? conversation();
      if (result instanceof Error) throw result;
      return result;
    },
    async sendMessage({ sessionId, clientMessageId, text }) {
      calls.sent.push({ sessionId, clientMessageId, text });
      if (script.send instanceof Error) throw script.send;
      return script.send ?? { outcome: 'accepted', messageId: '22222222-0000-4000-8000-000000000001' };
    },
    async submitVerification({ caseId, action, code, resourceId }) {
      calls.verified.push({ caseId, action, code, ...(resourceId ? { resourceId } : {}) });
      if (script.verify instanceof Error) throw script.verify;
      return (
        script.verify ?? {
          outcome: 'verified',
          detail: 'Verified for this booking.',
          verification: null,
          attemptsUsed: 1,
          attemptsLimit: 3,
          expiresAt: '2026-03-04T03:15:00.000Z',
        }
      );
    },
    async confirmAction({ caseId, proposalId, parametersDigest }) {
      calls.confirmed.push({ caseId, proposalId, parametersDigest });
      if (script.confirm instanceof Error) throw script.confirm;
      return (
        script.confirm ?? { outcome: 'confirmed', detail: 'Confirmed.', operation: null, blockedReason: null }
      );
    },
  };
  return { api, calls };
}

function get(url: string, cookie?: string): Request {
  return new Request(url, cookie ? { headers: { cookie } } : undefined);
}

function post(url: string, fields: Record<string, string>, cookie?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (cookie) headers['cookie'] = cookie;
  return new Request(url, { method: 'POST', headers, body: new URLSearchParams(fields) });
}

const loaderArgs = (request: Request, api: WebChatApi): LoaderFunctionArgs => ({
  request,
  params: {},
  context: { webChatApi: api },
});

const actionArgs = (request: Request, api: WebChatApi): ActionFunctionArgs => ({
  request,
  params: {},
  context: { webChatApi: api },
});

test('a first visit starts a session and sets an HttpOnly cookie', async () => {
  const { api, calls } = fakeApi();
  const response = await chatLoader(loaderArgs(get('http://localhost/concierge/chat'), api));

  assert.equal(response.status, 200);
  const cookie = response.headers.get('Set-Cookie') ?? '';
  assert.match(cookie, /teekirol_chat=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Secure/, 'the local request is plain HTTP');

  const data = (await response.json()) as ChatRouteData;
  assert.equal(data.sessionId, SESSION_ID);
  assert.equal(calls.started, 1);
  assert.equal(calls.loaded.length, 0);
  assert.match(data.clientMessageId, /^[0-9a-f-]{36}$/);
});

test('a returning browser resumes its conversation and keeps the same session', async () => {
  const { api, calls } = fakeApi({
    load: () =>
      conversation({
        lockedCase: {
          caseId: CASE_ID,
          workflow: 'update_booking',
          scope: { resourceType: 'booking', resourceSuffix: '…4051', actions: ['booking.update'] },
          detail: 'This request is already in progress. Confirm it is you to continue.',
        },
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
      }),
  });

  const response = await chatLoader(
    loaderArgs(get('http://localhost/concierge/chat', `teekirol_chat=${SESSION_ID}`), api),
  );
  const data = (await response.json()) as ChatRouteData;

  assert.deepEqual(calls.loaded, [SESSION_ID]);
  assert.equal(data.lockedCase?.caseId, CASE_ID);
  assert.equal(data.transcript.length, 1);
  assert.match(
    response.headers.get('Set-Cookie') ?? '',
    new RegExp(`teekirol_chat=${SESSION_ID}`),
    'the same session is renewed, not replaced',
  );
});

test('an expired session starts a fresh conversation instead of looping', async () => {
  const { api, calls } = fakeApi({
    load: () => new WebChatApiError(401, 'unknown_session', 'That conversation has expired.'),
  });
  const response = await chatLoader(
    loaderArgs(get('http://localhost/concierge/chat', `teekirol_chat=${SESSION_ID}`), api),
  );
  const data = (await response.json()) as ChatRouteData;

  assert.equal(calls.started, 1);
  assert.equal(data.sessionId, SESSION_ID);
  assert.match(response.headers.get('Set-Cookie') ?? '', /teekirol_chat=/);
});

test('a message is submitted with the id the form rendered, so a retry is deduplicated', async () => {
  const { api, calls } = fakeApi();
  const result = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        { intent: 'send', text: 'I need to move my booking to Friday.', clientMessageId: 'wc-2026-03-04-0001' },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(result.status, 302);
  assert.equal(result.headers.get('Location'), '/concierge/chat');
  assert.deepEqual(calls.sent, [
    { sessionId: SESSION_ID, clientMessageId: 'wc-2026-03-04-0001', text: 'I need to move my booking to Friday.' },
  ]);
});

test('an empty message keeps what the customer typed and names the field', async () => {
  const { api, calls } = fakeApi();
  const response = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { intent: 'send', text: '   ' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );

  assert.equal(response.status, 400);
  const data = (await response.json()) as ChatRouteData;
  assert.equal(data.errors.text, 'Enter a message');
  assert.equal(data.text, '   ');
  assert.equal(calls.sent.length, 0, 'nothing reaches the API');
});

test('a failed verification shows the remaining attempts without repeating the code', async () => {
  const { api, calls } = fakeApi({
    verify: {
      outcome: 'failed',
      detail: 'That code did not match. 2 attempts left.',
      verification: null,
      attemptsUsed: 1,
      attemptsLimit: 3,
      expiresAt: '2026-03-04T03:15:00.000Z',
    },
  });
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        { intent: 'verify', caseId: CASE_ID, action: 'booking.update', code: '000000' },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(response.status, 400);
  const data = (await response.json()) as ChatRouteData;
  assert.equal(data.notice?.message, 'That code did not match. 2 attempts left.');
  assert.equal(data.notice?.tone, 'error');

  const body = JSON.stringify(data);
  assert.equal(body.includes('000000'), false, 'the submitted code is never rendered back');
  assert.equal(calls.verified.length, 1);
  assert.equal(calls.verified[0]?.caseId, CASE_ID);
  assert.equal(calls.verified[0]?.resourceId, undefined, 'the API resolves the scoped resource');
});

test('confirming needs the acknowledgement before anything is submitted', async () => {
  const { api, calls } = fakeApi();
  const fields = {
    intent: 'confirm',
    caseId: CASE_ID,
    proposalId: 'cccccccc-0000-4000-8000-000000000001',
    parametersDigest: `sha256:${'a'.repeat(64)}`,
  };

  const refused = await chatAction(
    actionArgs(post('http://localhost/concierge/chat', fields, `teekirol_chat=${SESSION_ID}`), api),
  );
  assert.equal(refused.status, 400);
  const refusedData = (await refused.json()) as ChatRouteData;
  assert.match(refusedData.errors.acknowledge ?? '', /accept the effects/);
  assert.equal(calls.confirmed.length, 0);

  const accepted = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { ...fields, acknowledge: 'on' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );
  assert.equal(accepted.status, 302);
  assert.deepEqual(calls.confirmed, [
    { caseId: CASE_ID, proposalId: fields.proposalId, parametersDigest: fields.parametersDigest },
  ]);
});

test('changed parameters come back as a warning with the new details', async () => {
  const { api } = fakeApi({
    confirm: {
      outcome: 'parameters_changed',
      detail: 'The details changed since you looked. Check the new details and confirm again.',
      operation: null,
      blockedReason: { code: 'parameters_changed', detail: 'The confirmed parameters are out of date.' },
    },
  });
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        {
          intent: 'confirm',
          caseId: CASE_ID,
          proposalId: 'cccccccc-0000-4000-8000-000000000001',
          parametersDigest: `sha256:${'b'.repeat(64)}`,
          acknowledge: 'on',
        },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(response.status, 409);
  const data = (await response.json()) as ChatRouteData;
  assert.equal(data.notice?.tone, 'warning');
  assert.match(data.notice?.message ?? '', /details changed/);
});

test('an expired session during a submission clears the cookie instead of erroring', async () => {
  const { api } = fakeApi({ send: new WebChatApiError(401, 'unknown_session', 'expired') });
  const response = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { intent: 'send', text: 'hello' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/concierge/chat');
  assert.match(response.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
});

test('an API outage is reported with a retry action, not a broken page', async () => {
  const { api } = fakeApi({ send: new WebChatApiError(503, 'request_failed', 'The API returned 503.') });
  const response = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { intent: 'send', text: 'hello' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );

  assert.equal(response.status, 502);
  const data = (await response.json()) as ChatRouteData;
  assert.match(data.loadError ?? '', /Try again/);
});

test('the route paths the tests use are the ones the client calls', () => {
  assert.equal(webChatEndpoints.conversation, '/channels/web-chat/conversation');
  assert.equal(webChatEndpoints.messages, '/channels/web-chat/messages');
});
