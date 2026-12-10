import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LoaderFunctionArgs, ActionFunctionArgs } from '@remix-run/node';
import {
  WebChatApiError,
  customerChatViewSchema,
  isChatSessionId,
  webChatEndpoints,
  type ChatSessionResponse,
  type ConfirmationResponse,
  type CustomerChatView,
  type SendMessageResponse,
  type VerificationResponse,
  type VerificationRequest,
  type WebChatApi,
} from '@teekirol/integrations';

import { resolveChatPage } from '../../app/lib/web-chat/page.js';
import { chatAction, chatLoader, type ChatRouteData } from '../../app/lib/web-chat/route.server.js';

const SESSION_ID = 'chatSession8f21a0bbccddeeff0011';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const LOCKED_CASE = {
  caseId: CASE_ID,
  workflow: 'update_booking',
  scope: { resourceType: 'booking', resourceSuffix: '…4051', actions: ['booking.update'] },
  detail: 'This request is already in progress. Confirm it is you to continue.',
} satisfies NonNullable<ChatSessionResponse['lockedCase']>;

/** The opaque reference the rendered verification form names its own submission by. */
const SUBMISSION_ID = 'wc-submission-2026-03-04-0001';
/** The API's own fixed refusal when its proof repository or identity check is down. */
const CHAT_UNAVAILABLE = new WebChatApiError(
  503,
  'chat_unavailable',
  'Chat is unavailable right now. Try again shortly.',
);
const VERIFIED: VerificationResponse = {
  outcome: 'verified',
  detail: 'Verified for this booking.',
  verification: null,
  attemptsUsed: 1,
  attemptsLimit: 3,
  expiresAt: '2026-03-04T03:15:00.000Z',
};

interface Calls {
  started: number;
  loaded: string[];
  sent: { sessionId: string; clientMessageId: string; text: string }[];
  retried: { sessionId: string; clientMessageId: string }[];
  verified: VerificationRequest[];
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
  start?: ChatSessionResponse | Error;
  load?: (sessionId: string) => ChatSessionResponse | Error;
  send?: SendMessageResponse | Error;
  retry?: SendMessageResponse | Error;
  verify?: VerificationResponse | Error;
  confirm?: ConfirmationResponse | Error;
} = {}) {
  const calls: Calls = { started: 0, loaded: [], sent: [], retried: [], verified: [], confirmed: [] };
  const api: WebChatApi = {
    async startChatSession() {
      calls.started += 1;
      if (script.start instanceof Error) throw script.start;
      return script.start ?? conversation();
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
    async retryMessage({ sessionId, clientMessageId }) {
      calls.retried.push({ sessionId, clientMessageId });
      if (script.retry instanceof Error) throw script.retry;
      return script.retry ?? { outcome: 'duplicate', messageId: '22222222-0000-4000-8000-000000000002' };
    },
    async submitVerification({ sessionId: _sessionId, ...request }) {
      calls.verified.push(request);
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

/**
 * The retry a verification outage offers the page, read through a local shape.
 *
 * The scope and the opaque submission are the values the rendered form would resend, so the
 * route publishes them beside the page rather than reloading a conversation that may be
 * unavailable for the same reason. Reading the field structurally keeps these tests about the
 * values the route answers with, not about the declaration it uses.
 */
interface RetryVerification {
  readonly caseId: string;
  readonly action: string;
  readonly submissionId: string;
  readonly requestNewCode: boolean;
}

function retryVerification(data: ChatRouteData): RetryVerification | undefined {
  return (data as ChatRouteData & { readonly retryVerification?: RetryVerification }).retryVerification;
}

/** The form a retried verification posts: the retry's own fields, plus a freshly typed code. */
function retryFields(retry: RetryVerification, code?: string): Record<string, string> {
  return {
    intent: retry.requestNewCode ? 'renew-verification' : 'verify',
    caseId: retry.caseId,
    action: retry.action,
    submissionId: retry.submissionId,
    ...(code === undefined ? {} : { code }),
  };
}

async function readChatData(response: Response, sessionId = SESSION_ID): Promise<ChatRouteData> {
  const body = await response.text();
  assert.equal(body.includes(sessionId), false, 'the response body does not expose the cookie credential');
  const data = JSON.parse(body) as ChatRouteData;
  assert.equal(Object.hasOwn(data, 'sessionId'), false);
  if (data.sessionFingerprint !== null) {
    assert.ok(data.sessionFingerprint);
    assert.equal(isChatSessionId(data.sessionFingerprint), false);
  }
  return data;
}

test('a fresh chat changes the cookie only after an explicit action succeeds', async () => {
  const url = 'http://localhost/concierge/chat';
  const oldCookie = `teekirol_chat=${SESSION_ID}`;
  const freshSessionId = 'chatSession9182a0bbccddeeff0022';
  const fresh = conversation({ session: { ...conversation().session, sessionId: freshSessionId } });
  const { api, calls } = fakeApi({ start: fresh, load: (id) => id === SESSION_ID ? conversation() : fresh });

  const loaded = await chatLoader(loaderArgs(get(url, oldCookie), api));
  const oldData = await readChatData(loaded);
  assert.ok(oldData.sessionFingerprint);
  assert.equal(calls.started, 0);

  const fields = { intent: 'start-new-chat', text: 'Old request', clientMessageId: 'old-id' };
  const failed = fakeApi({ start: new Error('Unavailable') });
  const failure = await chatAction(actionArgs(post(url, fields, oldCookie), failed.api));
  assert.equal(failure.status, 502);
  assert.equal(failure.headers.get('Set-Cookie'), null);
  const failureData = await readChatData(failure);
  assert.equal(failureData.sessionFingerprint, oldData.sessionFingerprint);
  assert.equal(resolveChatPage(oldData, failureData).notice?.tone, 'error');

  const started = await chatAction(actionArgs(post(url, fields, oldCookie), api));
  assert.equal(started.status, 303);
  assert.equal(started.headers.get('Location'), '/concierge/chat');
  assert.match(started.headers.get('Set-Cookie') ?? '', new RegExp(`teekirol_chat=${freshSessionId};`));
  assert.equal(calls.started, 1);
  assert.deepEqual(calls.sent, []);
  assert.deepEqual(calls.confirmed, []);
  const newPage = await chatLoader(loaderArgs(get(url, `teekirol_chat=${freshSessionId}`), api));
  const data = await readChatData(newPage, freshSessionId);
  assert.ok(data.sessionFingerprint);
  assert.notEqual(data.sessionFingerprint, oldData.sessionFingerprint);
  assert.deepEqual(resolveChatPage(data, failureData), data);
  assert.deepEqual(data.transcript, []);
});

test('a first visit starts a session and sets an HttpOnly cookie', async () => {
  const { api, calls } = fakeApi();
  const response = await chatLoader(loaderArgs(get('http://localhost/concierge/chat'), api));

  assert.equal(response.status, 200);
  const cookie = response.headers.get('Set-Cookie') ?? '';
  assert.ok(cookie.startsWith(`teekirol_chat=${SESSION_ID};`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Secure/, 'the local request is plain HTTP');

  const data = await readChatData(response);
  assert.ok(data.sessionFingerprint);
  assert.equal(calls.started, 1);
  assert.equal(calls.loaded.length, 0);
  assert.match(data.clientMessageId, /^[0-9a-f-]{36}$/);
});

test('a returning browser keeps its session and verification form without exposing a locked transcript', async () => {
  const { api, calls } = fakeApi({
    load: () =>
      conversation({
        lockedCase: LOCKED_CASE,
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
  const data = await readChatData(response);

  assert.deepEqual(calls.loaded, [SESSION_ID]);
  assert.ok(data.sessionFingerprint);
  assert.equal(data.lockedCase?.caseId, CASE_ID);
  assert.deepEqual(data.transcript, []);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(
    response.headers.get('Set-Cookie') ?? '',
    new RegExp(`teekirol_chat=${SESSION_ID}`),
    'the same session is renewed, not replaced',
  );
});

test('an expired session clears the cookie and redirects instead of rendering a replacement', async () => {
  const url = 'http://localhost/concierge/chat';
  const freshSessionId = 'chatSession9182a0bbccddeeff0022';
  const { api, calls } = fakeApi({
    start: conversation({ session: { ...conversation().session, sessionId: freshSessionId } }),
    load: () => new WebChatApiError(401, 'unknown_session', 'That conversation has expired.'),
  });

  // The expired document may already carry action data answered for that session, so the loader
  // never renders the replacement beside it: the cookie is cleared and the browser is sent to the
  // same route as a fresh GET.
  const expired = await chatLoader(loaderArgs(get(url, `teekirol_chat=${SESSION_ID}`), api));

  assert.equal(expired.status, 302);
  assert.equal(expired.headers.get('Location'), '/concierge/chat');
  assert.equal(expired.headers.get('Cache-Control'), 'no-store');
  assert.match(expired.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
  assert.equal(calls.started, 0, 'the expired response renders nothing, including a new session');

  const followed = await chatLoader(loaderArgs(get(url), api));
  const data = await readChatData(followed, freshSessionId);

  assert.equal(followed.status, 200);
  assert.ok(followed.headers.get('Set-Cookie')?.startsWith(`teekirol_chat=${freshSessionId};`));
  assert.equal(calls.started, 1);
  assert.ok(data.sessionFingerprint);
  assert.deepEqual(data.transcript, []);
});

test('a failed conversation load retains the same session fingerprint', async () => {
  const url = 'https://localhost/concierge/chat';
  const request = get(url, `teekirol_chat=${SESSION_ID}`);
  const failing = fakeApi({ load: () => new Error('Unavailable') });
  const failed = await chatLoader(loaderArgs(request, failing.api));

  assert.equal(failed.status, 502);
  assert.ok(failed.headers.get('Set-Cookie')?.startsWith(`teekirol_chat=${SESSION_ID};`));
  assert.match(failed.headers.get('Set-Cookie') ?? '', /; Secure/);
  const error = await readChatData(failed);
  assert.ok(error.loadError);

  const recovered = await chatLoader(loaderArgs(request, fakeApi().api));
  assert.equal(error.sessionFingerprint, (await readChatData(recovered)).sessionFingerprint);
});

test('a failed conversation start has no session fingerprint', async () => {
  const { api } = fakeApi({ start: new Error('Unavailable') });
  const response = await chatLoader(loaderArgs(get('http://localhost/concierge/chat'), api));

  assert.equal(response.status, 502);
  assert.match(response.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
  const data = await readChatData(response);
  assert.equal(data.sessionFingerprint, null);
  assert.ok(data.loadError);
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

test('an interrupted send keeps only the opaque id, and the retry resumes it without text', async () => {
  const url = 'http://localhost/concierge/chat';
  const cookie = `teekirol_chat=${SESSION_ID}`;
  const original = { intent: 'send', text: 'Please check my booking.', clientMessageId: 'retry-message-001' };
  const interrupted = fakeApi({ send: new Error('connection closed') });
  const failed = await chatAction(actionArgs(post(url, original, cookie), interrupted.api));
  assert.equal(failed.status, 502);
  const recovered = fakeApi();
  const loaded = await chatLoader(loaderArgs(get(url, cookie), recovered.api));
  const page = resolveChatPage(await readChatData(loaded), await readChatData(failed));
  // The response carries the id and never the customer's text: the server does not echo a
  // submission, and the retry resumes the committed copy rather than replaying page input.
  assert.deepEqual(page.retryMessage, { clientMessageId: original.clientMessageId });
  assert.equal(JSON.stringify(page.retryMessage).includes(original.text), false);
  assert.notEqual(page.clientMessageId, original.clientMessageId);
  const response = await chatAction(
    actionArgs(
      post(
        url,
        { intent: 'retry', clientMessageId: page.retryMessage?.clientMessageId ?? '' },
        cookie,
      ),
      recovered.api,
    ),
  );
  assert.equal(response.status, 302);
  // No text travelled: the retry names the delivery and the API rereads its own checkpoint.
  assert.deepEqual(recovered.calls.sent, []);
  assert.deepEqual(recovered.calls.retried, [
    { sessionId: SESSION_ID, clientMessageId: original.clientMessageId },
  ]);
});

test('a retry with no committed checkpoint asks for fresh input without echoing anything', async () => {
  const { WebChatApiError } = await import('@teekirol/integrations');
  const { api, calls } = fakeApi({
    retry: new WebChatApiError(409, 'intake_not_committed', 'Type your message again to send it.'),
  });
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        { intent: 'retry', clientMessageId: 'retry-message-002' },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );
  assert.equal(response.status, 409);
  const data = await readChatData(response);
  assert.equal(data.retryMessage, undefined);
  assert.equal(data.notice?.tone, 'warning');
  assert.equal(data.errors.text, undefined);
  assert.equal(data.text, '', 'nothing is repeated back');
  assert.deepEqual(calls.sent, []);
});

test('a whitespace draft reaches the API, whose refusal is shown without an echo', async () => {
  const { WebChatApiError } = await import('@teekirol/integrations');
  const { api, calls } = fakeApi({
    send: new WebChatApiError(400, 'empty_text', 'Enter a message.'),
  });
  const response = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { intent: 'send', text: '   ' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );

  assert.equal(response.status, 400);
  const data = await readChatData(response);
  assert.equal(data.errors.text, 'Enter a message.');
  // The route does not decide this locally: the platform scoped the refusal and audited it.
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0]?.text, '   ', 'the complete submission is what the API measures');
  assert.equal(data.text, '', 'the response body never repeats the submitted draft');
});

test('requesting a fresh verification code uses the scoped form without sending a code', async () => {
  const { api, calls } = fakeApi({
    load: () => conversation({ lockedCase: LOCKED_CASE }),
    verify: {
      outcome: 'expired',
      detail: 'I sent a new code. Enter it to continue.',
      verification: null,
      attemptsUsed: 0,
      attemptsLimit: 3,
      expiresAt: '2026-03-04T03:15:00.000Z',
    },
  });
  const response = await chatAction(actionArgs(post(
    'http://localhost/concierge/chat',
    { intent: 'renew-verification', caseId: CASE_ID, action: 'booking.update' },
    `teekirol_chat=${SESSION_ID}`,
  ), api));

  assert.equal(response.status, 200);
  assert.deepEqual(calls.verified, [{ caseId: CASE_ID, action: 'booking.update', requestNewCode: true }]);
  const data = await readChatData(response);
  assert.equal(data.notice?.message, 'I sent a new code. Enter it to continue.');
  assert.equal(data.lockedCase?.canRequestNewCode, undefined);
  assert.deepEqual(data.transcript, []);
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
  const data = await readChatData(response);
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
  const refusedData = await readChatData(refused);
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
  const data = await readChatData(response);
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

test('a non-retryable submission error can be shown for the original session', async () => {
  const url = 'http://localhost/concierge/chat';
  const cookie = `teekirol_chat=${SESSION_ID}`;
  const { api } = fakeApi({ send: new WebChatApiError(400, 'rejected', 'The message was rejected.') });
  const failed = await chatAction(actionArgs(post(url, { intent: 'send', text: 'hello' }, cookie), api));

  // A scoped refusal is decided by the trusted API under the current revision, so the page
  // answers with that status and the fixed copy it chose; only an unknown upstream outcome is
  // a 502 the customer retries with the same opaque id. Nothing was committed for a terminal
  // refusal, so there is no retry id and no submission echoed back.
  assert.equal(failed.status, 400);
  const failedData = await readChatData(failed);
  assert.equal(failedData.retryMessage, undefined);
  assert.equal(JSON.stringify(failedData).includes('hello'), false, 'the refusal carries no draft');
  const loaded = await chatLoader(loaderArgs(get(url, cookie), api));
  const data = resolveChatPage(await readChatData(loaded), failedData);
  assert.equal(data.errors.text, 'The message was rejected.');
});

test('an API outage keeps the generated submission id available for retry', async () => {
  const { api, calls } = fakeApi({ send: new WebChatApiError(503, 'request_failed', 'The API returned 503.') });
  const response = await chatAction(
    actionArgs(
      post('http://localhost/concierge/chat', { intent: 'send', text: 'hello' }, `teekirol_chat=${SESSION_ID}`),
      api,
    ),
  );

  assert.equal(response.status, 502);
  const data = await readChatData(response);
  assert.deepEqual(data.retryMessage, { clientMessageId: calls.sent[0].clientMessageId });
  assert.equal(JSON.stringify(data).includes('hello'), false, 'the outage response carries no draft');
});

test('the complete body reaches the API, so the guard can measure it before trimming', async () => {
  const { api, calls } = fakeApi();
  const padded = `  hello again  `;
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        { intent: 'send', text: padded, clientMessageId: 'wc-2026-03-04-0009' },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(response.status, 302);
  assert.equal(calls.sent[0]?.text, padded, 'the API receives the untrimmed submission');
});

test('the route paths the tests use are the ones the client calls', () => {
  assert.equal(webChatEndpoints.conversation, '/channels/web-chat/conversation');
  assert.equal(webChatEndpoints.messages, '/channels/web-chat/messages');
});

// ---------------------------------------------------------------------- page composition

/**
 * The rendered page on a refused confirmation.
 *
 * The API records a refused confirmation as a reply on the transcript
 * (`recordRefusalReply`), so the transcript already carries "nothing was charged" and the
 * fresh alternatives. The submission returns the same sentence as its notice, and the
 * page must not say it twice.
 */
const REFUSAL =
  'That time is no longer available, and nothing was charged. The times I can still move you to are 2026-03-06 at 14:00 (AUD 15.00), 2026-03-07 at 09:00 (AUD 15.00). Tell me which one you want and I will check it again before changing anything.';

function message(role: 'customer' | 'concierge', text: string, messageId: string) {
  return {
    messageId,
    role,
    channel: 'web_chat' as const,
    text,
    at: '2026-03-04T02:16:00.000Z',
    resolution: null,
  };
}

/** A live view with one fresh option and no confirmed change, built through the schema. */
function refreshView(): CustomerChatView {
  return customerChatViewSchema.parse({
    contractVersion: '1.0',
    caseId: CASE_ID,
    companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
    status: 'awaiting_customer',
    workflow: 'update_booking',
    requestSummary: 'Move the booking to a different time.',
    primaryChannel: 'web_chat',
    updatedAt: '2026-03-04T02:20:00.000Z',
    verification: null,
    verificationRequired: false,
    verificationScope: null,
    action: {
      state: 'failed',
      proposalId: null,
      parametersDigest: null,
      note: 'That time was taken before the change was made.',
      details: [],
      fee: null,
      effects: [],
      options: [
        {
          optionId: 'cccccccc-0000-4000-8000-000000000009',
          label: '2026-03-07 at 09:00',
          fee: { amountMinor: 1500, currency: 'AUD', text: 'AUD 15.00' },
          slot: { date: '2026-03-07', startTime: '09:00' },
        },
      ],
      operation: null,
      canConfirm: false,
      blockedReason: { code: 'slot_unavailable', detail: 'The requested slot was taken.' },
    },
    resume: {
      fromStep: 'options_presented',
      recordedAt: '2026-03-04T02:20:00.000Z',
      summary: 'The refused change left the booking untouched.',
      resumable: true,
    },
  });
}

function page(overrides: Partial<ChatRouteData> = {}): ChatRouteData {
  return {
    sessionFingerprint: 'session-fingerprint',
    view: null,
    lockedCase: null,
    transcript: [],
    coordination: null,
    clientMessageId: 'wc-2026-03-04-0002',
    submissionId: '22222222-0000-4000-8000-000000000003',
    coordinationRequestId: '22222222-0000-4000-8000-000000000004',
    text: '',
    notice: null,
    errors: {},
    loadError: null,
    ...overrides,
  };
}

test('a refusal already on the transcript is not repeated, and the fresh option stays', () => {
  const transcript = [
    message('customer', 'Friday 6 March at 10:00 suits me, please change it.', '22222222-0000-4000-8000-000000000001'),
    message('concierge', REFUSAL, '22222222-0000-4000-8000-000000000002'),
  ];
  const loaded = page({ view: refreshView(), transcript });
  const resolved = resolveChatPage(
    loaded,
    page({ view: null, transcript, notice: { tone: 'error', message: REFUSAL }, errors: {} }),
  );

  assert.equal(resolved.notice, null, 'the alert would repeat what the reply already says');
  const rendered = JSON.stringify(resolved);
  assert.equal(rendered.split('nothing was charged').length - 1, 1, 'the charge is named once');
  assert.equal(rendered.split(REFUSAL).length - 1, 1, 'the refusal sentence appears once');
  assert.equal(resolved.transcript.length, 2);
  assert.equal(resolved.view?.action.state, 'failed', 'the refusal does not hide the request');
  assert.equal(resolved.view?.action.options[0]?.label, '2026-03-07 at 09:00');
  assert.equal(resolved.view?.action.operation, null, 'a refused change has no operation');
});

test('a submission error and the customer text land on the page form', () => {
  const submitted = page({
    text: '   ',
    clientMessageId: 'wc-2026-03-04-0003',
    errors: { text: 'Enter a message' },
  });
  const resolved = resolveChatPage(page(), submitted);

  assert.equal(resolved.errors.text, 'Enter a message');
  assert.equal(resolved.text, '   ', 'the typed text survives a recoverable error');
  assert.equal(resolved.clientMessageId, 'wc-2026-03-04-0003', 'a retry repeats the same id');
});

test('a notice the conversation does not carry is shown', () => {
  const submitted = page({
    notice: { tone: 'warning', message: 'The details changed since you looked.' },
  });
  const resolved = resolveChatPage(page({ transcript: [] }), submitted);

  assert.equal(resolved.notice?.tone, 'warning');
  assert.equal(resolved.notice?.message, 'The details changed since you looked.');
});

test('a newly locked conversation does not show a notice from the previously verified view', () => {
  const locked = page({ lockedCase: LOCKED_CASE });
  const previous = page({
    view: refreshView(),
    notice: { tone: 'error', message: REFUSAL },
  });

  assert.deepEqual(resolveChatPage(locked, previous), locked);
});

test('a submission answered for another conversation is not attached to this page', () => {
  const loaded = page({ transcript: [message('customer', 'hello', '22222222-0000-4000-8000-000000000001')] });
  const stale = page({
    sessionFingerprint: 'another-session-fingerprint',
    errors: { acknowledge: 'Confirm that you accept the effects to continue.' },
    notice: { tone: 'error', message: 'That request is not available in this conversation.' },
  });

  assert.deepEqual(resolveChatPage(loaded, stale), loaded);
  assert.deepEqual(resolveChatPage(loaded, null), loaded);
});

test('a conversation read outage keeps the submission the customer already made', async () => {
  const url = 'http://localhost/concierge/chat';
  const cookieValue = SESSION_ID;
  const cookie = `teekirol_chat=${cookieValue}`;
  const failedProof: VerificationResponse = {
    outcome: 'failed',
    detail: 'The code did not match the authoritative submission.',
    verification: null,
    attemptsUsed: 1,
    attemptsLimit: 3,
    expiresAt: null,
  };

  const { api, calls } = fakeApi({
    load: () => CHAT_UNAVAILABLE,
    verify: failedProof,
  });

  // A plain authenticated load keeps the cookie it already had and answers with the no-store
  // notice. No submission was made in this request, so there is no retry to keep.
  const loadResponse = await chatLoader(loaderArgs(get(url, cookie), api));
  assert.equal(loadResponse.status, 503);
  assert.equal(loadResponse.headers.get('cache-control'), 'no-store');
  assert.ok((loadResponse.headers.get('set-cookie') ?? '').includes(cookieValue));
  const loadData = await readChatData(loadResponse);
  assert.equal(loadData.loadError, 'Chat is unavailable right now. Try again shortly.');
  assert.equal(retryVerification(loadData), undefined);
  assert.equal(calls.started, 0);

  // A direct whitespace correction is refused without reaching the proof surface. The refusal
  // cannot be rendered beside the conversation, because that read is unavailable too, so the
  // page answers with the fixed outage notice — and keeps the submission's own opaque retry.
  const correction = await chatAction(
    actionArgs(post(url, retryFields(AUTHORITATIVE_RETRY, '   '), cookie), api),
  );
  assert.equal(correction.status, 503);
  assert.equal(correction.headers.get('cache-control'), 'no-store');
  assert.equal(correction.headers.get('set-cookie'), null);
  assert.equal(calls.verified.length, 0);
  const correctionData = await readChatData(correction);
  assert.equal(correctionData.loadError, 'Chat is unavailable right now. Try again shortly.');
  assert.deepEqual(retryVerification(correctionData), AUTHORITATIVE_RETRY, 'the retry survives the refusal');

  // A terminal failed verification reloads the conversation once the proof call lands. That
  // reload is unavailable for the same reason, so the answer is stated with fixed copy and the
  // same submission reference travels back with it.
  const verifiedBefore = calls.verified.length;
  const verificationResponse = await chatAction(
    actionArgs(
      post(url, retryFields(AUTHORITATIVE_RETRY, '123456'), cookie),
      api,
    ),
  );
  assert.equal(calls.verified.length, verifiedBefore + 1);
  assert.equal(verificationResponse.status, 503);
  assert.equal(verificationResponse.headers.get('cache-control'), 'no-store');
  assert.equal(verificationResponse.headers.get('set-cookie'), null);
  const verificationData = await readChatData(verificationResponse);
  assert.equal(verificationData.loadError, 'Chat is unavailable right now. Try again shortly.');
  assert.deepEqual(retryVerification(verificationData), AUTHORITATIVE_RETRY, 'the retry survives the reload');
  assert.equal(JSON.stringify(verificationData).includes('123456'), false);
  assert.deepEqual(calls.loaded, [SESSION_ID, SESSION_ID, SESSION_ID]);

  // The loader's own failed read is not authoritative about this submission, so the page the
  // browser renders keeps the retry the action supplied — for this session only.
  const merged = resolveChatPage(loadData, verificationData);
  assert.deepEqual(retryVerification(merged), AUTHORITATIVE_RETRY, 'the outage page keeps the retry');
  assert.equal(merged.loadError, 'Chat is unavailable right now. Try again shortly.');

  // A healthy read is authoritative: a conversation that reports no retry has nothing to offer,
  // even though a submission for the previous page named one.
  const healthy = await chatLoader(loaderArgs(get(url, cookie), fakeApi().api));
  const healthyPage = await readChatData(healthy);
  assert.equal(healthyPage.loadError, null);
  assert.equal(retryVerification(resolveChatPage(healthyPage, verificationData)), undefined);
});

test('a verification outage keeps the proof off the page and retries the same submission', async () => {
  const url = 'http://localhost/concierge/chat';
  const cookie = `teekirol_chat=${SESSION_ID}`;
  const expectedRetry: RetryVerification = {
    caseId: CASE_ID,
    action: 'booking.update',
    submissionId: SUBMISSION_ID,
    requestNewCode: false,
  };
  const outage = fakeApi({ verify: CHAT_UNAVAILABLE, load: () => conversation({ lockedCase: LOCKED_CASE, retryVerification: AUTHORITATIVE_RETRY }) });

  const failed = await chatAction(
    actionArgs(
      post(
        url,
        {
          intent: 'verify',
          caseId: CASE_ID,
          action: 'booking.update',
          submissionId: SUBMISSION_ID,
          code: '482013',
        },
        cookie,
      ),
      outage.api,
    ),
  );

  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  const unavailable = await readChatData(failed);
  assert.equal(JSON.stringify(unavailable).includes('482013'), false, 'the typed proof is not echoed back');
  assert.deepEqual(retryVerification(unavailable), expectedRetry, 'the original scope and submission are offered');
  assert.deepEqual(
    outage.calls.verified,
    [{ caseId: CASE_ID, action: 'booking.update', submissionId: SUBMISSION_ID, code: '482013' }],
    'the first attempt named the rendered submission',
  );
  assert.deepEqual(outage.calls.loaded, [], 'the action does not reload a conversation that may be down');

  const loaded = await chatLoader(loaderArgs(get(url, cookie), outage.api));
  const merged = resolveChatPage(await readChatData(loaded), unavailable);
  assert.deepEqual(
    retryVerification(merged),
    expectedRetry,
    'the retry survives the loader refresh of the same conversation',
  );

  const retry = retryVerification(merged);
  if (retry === undefined) assert.fail('the outage offers no retry');
  const recovered = fakeApi({ verify: VERIFIED });
  const accepted = await chatAction(
    actionArgs(post(url, retryFields(retry, '482013'), cookie), recovered.api),
  );

  assert.equal(accepted.status, 302);
  assert.equal(accepted.headers.get('Location'), '/concierge/chat');
  assert.equal(recovered.calls.verified.length, 1);
  assert.deepEqual(
    recovered.calls.verified[0],
    { caseId: CASE_ID, action: 'booking.update', submissionId: SUBMISSION_ID, code: '482013' },
    'the retry resends the original submission id',
  );
  assert.deepEqual(recovered.calls.loaded, []);
});

// ------------------------------------------------- authoritative retry on a fresh page load

/**
 * The retry the trusted API publishes with the conversation it currently authorizes.
 *
 * The API owns this value: the browser only carries it back, so every surface that renders a
 * page must keep the metadata exactly as the conversation supplied it.
 */
const AUTHORITATIVE_RETRY = {
  caseId: CASE_ID,
  action: 'booking.update',
  submissionId: SUBMISSION_ID,
  requestNewCode: false,
} as const satisfies RetryVerification;

const OTHER_SESSION_ID = 'chatSession7c41a0bbccddeeff0033';

test('a fresh load keeps the conversation retry even when the page already renders a view', async () => {
  const { api, calls } = fakeApi({
    load: () =>
      conversation({
        view: refreshView(),
        transcript: [message('customer', 'I need to move my booking to Friday.', '22222222-0000-4000-8000-000000000001')],
        retryVerification: AUTHORITATIVE_RETRY,
      }),
  });

  const data = await readChatData(
    await chatLoader(loaderArgs(get('http://localhost/concierge/chat', `teekirol_chat=${SESSION_ID}`), api)),
  );

  assert.deepEqual(calls.loaded, [SESSION_ID]);
  assert.equal(data.view?.caseId, CASE_ID, 'the conversation already renders');
  assert.equal(data.transcript.length, 1);
  assert.deepEqual(retryVerification(data), AUTHORITATIVE_RETRY, 'an already visible page keeps the retry');
  assert.deepEqual(calls.verified, [], 'reading a page never submits a proof');
});

test('a fresh load keeps the conversation retry while the case is still locked', async () => {
  const { api, calls } = fakeApi({
    load: () => conversation({ lockedCase: LOCKED_CASE, retryVerification: AUTHORITATIVE_RETRY }),
  });

  const data = await readChatData(
    await chatLoader(loaderArgs(get('http://localhost/concierge/chat', `teekirol_chat=${SESSION_ID}`), api)),
  );

  assert.equal(data.lockedCase?.caseId, CASE_ID);
  assert.deepEqual(data.transcript, []);
  assert.deepEqual(retryVerification(data), AUTHORITATIVE_RETRY, 'the interim locked model still carries it');
});

test('a retry answered for another conversation is never offered on this page', async () => {
  const url = 'http://localhost/concierge/chat';
  const outage = fakeApi({ verify: CHAT_UNAVAILABLE });
  const failed = await chatAction(
    actionArgs(
      post(
        url,
        {
          intent: 'verify',
          caseId: CASE_ID,
          action: 'booking.update',
          submissionId: SUBMISSION_ID,
          code: '482013',
        },
        `teekirol_chat=${SESSION_ID}`,
      ),
      outage.api,
    ),
  );
  const unavailable = await readChatData(failed);
  assert.deepEqual(retryVerification(unavailable), AUTHORITATIVE_RETRY);

  // The cookie expired and the loader started a different conversation, so the answered
  // submission names a session the browser no longer holds.
  const other = conversation({ session: { ...conversation().session, sessionId: OTHER_SESSION_ID } });
  const loaded = await chatLoader(
    loaderArgs(get(url, `teekirol_chat=${OTHER_SESSION_ID}`), fakeApi({ load: () => other }).api),
  );
  const page = await readChatData(loaded, OTHER_SESSION_ID);

  assert.equal(retryVerification(resolveChatPage(page, unavailable)), undefined);
});

test('a locally refused proof keeps the authoritative retry and never reaches the proof client', async () => {
  const url = 'http://localhost/concierge/chat';
  const cookie = `teekirol_chat=${SESSION_ID}`;
  const refusals = [
    { code: '   ', reason: 'a whitespace proof' },
    { code: 'z'.repeat(201), reason: 'a proof past the shared bound' },
  ] as const;

  for (const { code, reason } of refusals) {
    const { api, calls } = fakeApi({
      load: () => conversation({ lockedCase: LOCKED_CASE, retryVerification: AUTHORITATIVE_RETRY }),
    });
    const response = await chatAction(
      actionArgs(
        post(
          url,
          { intent: 'verify', caseId: CASE_ID, action: 'booking.update', submissionId: SUBMISSION_ID, code },
          cookie,
        ),
        api,
      ),
    );

    assert.equal(response.status, 400, reason);
    const data = await readChatData(response);
    assert.ok(data.errors.code, `the code field carries fixed copy for ${reason}`);
    assert.match(data.errors.code ?? '', /code/i);
    assert.deepEqual(retryVerification(data), AUTHORITATIVE_RETRY, `the retry survives ${reason}`);
    assert.deepEqual(calls.verified, [], `the proof client is never called for ${reason}`);
    const body = JSON.stringify(data);
    if (code.trim() !== '') assert.equal(body.includes(code), false, 'the refused proof is not echoed');
    assert.equal(body.toLowerCase().includes('unavailable'), false, 'a local refusal is not an outage');
  }
});

test('an upstream refusal of the proof is a safe 400 rather than an outage', async () => {
  const rawDetail = 'proof repository refused submission wc-submission-2026-03-04-0001 for code 482013';
  const { api, calls } = fakeApi({ verify: new WebChatApiError(400, 'invalid_code', rawDetail) });
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        {
          intent: 'verify',
          caseId: CASE_ID,
          action: 'booking.update',
          submissionId: SUBMISSION_ID,
          code: '482013',
        },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(response.status, 400, 'a scoped refusal keeps the refusal status');
  const data = await readChatData(response);
  const body = JSON.stringify(data);
  assert.equal(body.includes(rawDetail), false, 'no raw upstream detail reaches the page');
  assert.equal(body.includes('482013'), false, 'the refused proof is not echoed');
  assert.equal(body.toLowerCase().includes('unavailable'), false, 'a refusal is not reported as an outage');
  assert.ok(data.errors.code, 'the refusal is shown on the code field');
  assert.deepEqual(calls.verified, [{ caseId: CASE_ID, action: 'booking.update', submissionId: SUBMISSION_ID, code: '482013' }]);
});

test('an expired session during a verification keeps the redirect and clears the cookie', async () => {
  const { api, calls } = fakeApi({ verify: new WebChatApiError(401, 'unknown_session', 'That conversation has expired.') });
  const response = await chatAction(
    actionArgs(
      post(
        'http://localhost/concierge/chat',
        {
          intent: 'verify',
          caseId: CASE_ID,
          action: 'booking.update',
          submissionId: SUBMISSION_ID,
          code: '482013',
        },
        `teekirol_chat=${SESSION_ID}`,
      ),
      api,
    ),
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/concierge/chat');
  assert.match(response.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
  assert.equal(calls.verified.length, 1);
});
