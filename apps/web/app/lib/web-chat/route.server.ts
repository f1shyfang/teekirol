import { createHash, randomUUID } from 'node:crypto';

import { json, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from '@remix-run/node';
import {
  WebChatApiError,
  verificationRequestSchema,
  type ActionKind,
  type ChatLockedCase,
  type ChatMessageView,
  type ChatSessionResponse,
  type CustomerChatView,
  type VerificationResponse,
  type WebChatApi,
} from '@teekirol/integrations';

import { resolveWebChatApi } from './client.server';
import { chatCookieHeader, clearChatCookie, isSecureRequest, readChatSession } from './cookies.server';

/**
 * Loader and action for the customer chat route.
 *
 * The loader resumes the browser session. The action starts a new chat on request and
 * submits messages, scoped verification and confirmation of the parameters on screen.
 */

export interface ChatNotice {
  readonly tone: 'info' | 'success' | 'warning' | 'error';
  readonly message: string;
}

export interface ChatFieldErrors {
  readonly text?: string;
  readonly code?: string;
  readonly acknowledge?: string;
}

/**
 * The fixed notice for an identity or proof outage.
 *
 * It is the same sentence the API publishes with `chat_unavailable` and is never built from the
 * failure, so nothing the customer sent can reach the page through it.
 */
const CHAT_UNAVAILABLE_NOTICE = 'Chat is unavailable right now. Try again shortly.';

export interface ChatRouteData {
  /**
   * An opaque id for a submission whose outcome is unknown.
   *
   * The text is deliberately absent: the server never echoes what the customer typed back
   * into a response body, and a retry resumes the recorded checkpoint by id rather than
   * replaying content from the page.
   */
  readonly retryMessage?: { readonly clientMessageId: string };
  /**
   * A verification whose outcome the browser never learned, ready to be asked again.
   *
   * The trusted API answers a proof repository or identity outage with its own fixed
   * `chat_unavailable` 503, so the page keeps the scope and the opaque reference of the same
   * submission rather than reloading a conversation that may be unavailable for the same reason.
   * The proof is deliberately absent: the customer enters the code again, and only a reference
   * the shared request schema accepts can travel back here.
   */
  readonly retryVerification?: {
    readonly caseId: string;
    readonly action: ActionKind;
    readonly submissionId: string;
    readonly requestNewCode: boolean;
  };
  /** Public identifier for matching loader and action data for the same browser session. */
  readonly sessionFingerprint: string | null;
  readonly view: CustomerChatView | null;
  readonly lockedCase: ChatLockedCase | null;
  readonly transcript: readonly ChatMessageView[];
  /** Fresh per render, and reused by a retry so a repeat submission is deduplicated. */
  readonly clientMessageId: string;
  /**
   * An opaque reference for the proof this page may submit.
   *
   * Fresh per render, so a resent form names the same submission and a new page names a new
   * one. It carries nothing about the code: the API uses it only to identify the submission in
   * its own decision record.
   */
  readonly submissionId: string;
  readonly text: string;
  readonly notice: ChatNotice | null;
  readonly errors: ChatFieldErrors;
  readonly loadError: string | null;
}

function sessionFingerprint(sessionId: string | null): string | null {
  // The prefix keeps the fingerprint outside the API's bearer credential format.
  return sessionId === null ? null : `sha256:${createHash('sha256').update(sessionId).digest('hex')}`;
}

function pageData(
  conversation: ChatSessionResponse,
  overrides: Partial<Omit<ChatRouteData, 'sessionFingerprint'>> = {},
): ChatRouteData {
  const view = conversation.lockedCase === null ? conversation.view : null;
  return {
    sessionFingerprint: sessionFingerprint(conversation.session.sessionId),
    view,
    lockedCase: conversation.lockedCase,
    transcript: view === null ? [] : conversation.transcript,
    clientMessageId: randomUUID(),
    submissionId: randomUUID(),
    text: '',
    notice: null,
    errors: {},
    loadError: null,
    ...overrides,
  };
}

function errorData(message: string | null, sessionId: string | null): ChatRouteData {
  return {
    sessionFingerprint: sessionFingerprint(sessionId),
    view: null,
    lockedCase: null,
    transcript: [],
    clientMessageId: randomUUID(),
    submissionId: randomUUID(),
    text: '',
    notice: null,
    errors: {},
    loadError: message,
  };
}

export async function chatLoader({ request, context }: LoaderFunctionArgs): Promise<Response> {
  const api = resolveWebChatApi(context);
  const secure = isSecureRequest(request);
  const existing = readChatSession(request);
  const headers = new Headers({ 'Cache-Control': 'no-store' });

  if (existing) {
    try {
      const conversation = await api.loadConversation({ sessionId: existing });
      headers.set('Set-Cookie', chatCookieHeader(conversation.session.sessionId, secure));
      return json(pageData(conversation), { headers });
    } catch (error) {
      if (!(error instanceof WebChatApiError) || error.status !== 401) {
        headers.set('Set-Cookie', chatCookieHeader(existing, secure));
        return json(errorData("Couldn't load your conversation. Try again.", existing), {
          status: 502,
          headers,
        });
      }
      // The session expired server-side: start a new conversation rather than looping.
    }
  }

  try {
    const started = await api.startChatSession();
    headers.set('Set-Cookie', chatCookieHeader(started.session.sessionId, secure));
    return json(pageData(started), { headers });
  } catch {
    headers.set('Set-Cookie', clearChatCookie(secure));
    return json(errorData("Couldn't start a conversation. Try again.", null), {
      status: 502,
      headers,
    });
  }
}

export async function chatAction({ request, context }: ActionFunctionArgs): Promise<Response> {
  const api = resolveWebChatApi(context);
  const secure = isSecureRequest(request);
  const sessionId = readChatSession(request);
  if (!sessionId) return redirect('/concierge/chat');

  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');

  if (intent === 'start-new-chat') {
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    try {
      const started = await api.startChatSession();
      headers.set('Set-Cookie', chatCookieHeader(started.session.sessionId, secure));
      return redirect('/concierge/chat', { status: 303, headers });
    } catch {
      return json({
        ...errorData(null, sessionId),
        notice: { tone: 'error', message: "Couldn't start a new chat. Try again." },
      } satisfies ChatRouteData, { status: 502, headers });
    }
  }

  try {
    if (intent === 'send') return await submitMessage(api, sessionId, form);
    if (intent === 'retry') return await retryMessage(api, sessionId, form);
    if (intent === 'verify' || intent === 'renew-verification') {
      return await submitVerification(api, sessionId, form, intent === 'renew-verification');
    }
    if (intent === 'confirm') return await submitConfirmation(api, sessionId, form);
  } catch (error) {
    if (error instanceof WebChatApiError && error.status === 401) {
      return redirect('/concierge/chat', { headers: { 'Set-Cookie': clearChatCookie(secure) } });
    }
    const message = error instanceof WebChatApiError
      ? `${error.detail} Try again.`
      : "Something went wrong. Try again.";
    return json(errorData(message, sessionId), { status: 502 });
  }
  return redirect('/concierge/chat');
}

async function submitMessage(api: WebChatApi, sessionId: string, form: FormData): Promise<Response> {
  const rawText = String(form.get('text') ?? '');
  const clientMessageId = String(form.get('clientMessageId') ?? '') || randomUUID();

  try {
    // The trusted API receives the complete submitted body and decides everything at that
    // boundary: size on the untrimmed value, content, and the durable decision. Nothing is
    // validated or truncated here, so an oversized message is refused and audited by the
    // platform rather than swallowed by the browser-facing server.
    await api.sendMessage({ sessionId, clientMessageId, text: rawText });
  } catch (error) {
    return handleSubmissionFailure(api, sessionId, clientMessageId, error);
  }
  // `accepted` and `duplicate` both end on the transcript: a repeat never adds a message.
  return redirect('/concierge/chat');
}

/**
 * Resume a submission whose outcome the browser never learned.
 *
 * The request carries an opaque delivery id and no text: the API rereads the sanitized
 * checkpoint it committed, so a retry cannot replay or alter what the customer typed. If
 * nothing was committed the page asks for fresh input, which is the only safe option once
 * the original text is gone.
 */
async function retryMessage(api: WebChatApi, sessionId: string, form: FormData): Promise<Response> {
  const clientMessageId = String(form.get('clientMessageId') ?? '');
  if (!clientMessageId) {
    return json(errorData('Reload the page and try again.', sessionId), { status: 400 });
  }
  try {
    await api.retryMessage({ sessionId, clientMessageId });
  } catch (error) {
    if (error instanceof WebChatApiError && error.code === 'intake_not_committed') {
      const conversation = await api.loadConversation({ sessionId });
      return json(
        pageData(conversation, {
          notice: {
            tone: 'warning',
            message: 'We could not confirm your last message, so please type it again.',
          },
        }),
        { status: 409, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return handleSubmissionFailure(api, sessionId, clientMessageId, error);
  }
  return redirect('/concierge/chat');
}

async function handleSubmissionFailure(
  api: WebChatApi,
  sessionId: string,
  clientMessageId: string,
  error: unknown,
): Promise<Response> {
  if (error instanceof WebChatApiError && error.status === 400) {
    // A refusal is decided by the trusted API under the current revision. Its detail is
    // fixed copy chosen from the reason code, so showing it cannot echo the submission.
    const conversation = await api.loadConversation({ sessionId });
    return json(
      pageData(conversation, { errors: { text: error.detail } }),
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (error instanceof WebChatApiError && error.status < 500) throw error;
  // The upstream service may already have accepted this submission, so the page keeps the
  // opaque id that names the same checkpoint. It carries no text: a committed submission is
  // resumed on the server, and an uncommitted one asks for fresh input.
  return json({
    ...errorData(null, sessionId),
    retryMessage: { clientMessageId },
  } satisfies ChatRouteData, { status: 502, headers: { 'Cache-Control': 'no-store' } });
}

async function submitVerification(
  api: WebChatApi,
  sessionId: string,
  form: FormData,
  requestNewCode: boolean,
): Promise<Response> {
  const caseId = String(form.get('caseId') ?? '');
  const action = String(form.get('action') ?? '');
  const code = String(form.get('code') ?? '').trim();
  // The rendered form names its own submission, so a resent form retries that submission and
  // the API keeps one decision for it. The value is an opaque reference the form rendered, so it
  // is reproduced exactly as sent: trimming it would name a different submission. A form that
  // carries none is answered with a fresh server-side reference by the trusted API.
  const submissionId = String(form.get('submissionId') ?? '');

  if (!caseId || !action) {
    return json(errorData('Reload the page and try again.', sessionId), { status: 400 });
  }
  if (!requestNewCode && code.length === 0) {
    const conversation = await api.loadConversation({ sessionId });
    return json(pageData(conversation, { errors: { code: 'Enter the code we sent you' } }), { status: 400 });
  }

  let result: VerificationResponse;
  try {
    result = await api.submitVerification({
      sessionId,
      caseId,
      action: action as ActionKind,
      ...(submissionId.length === 0 ? {} : { submissionId }),
      ...(requestNewCode ? { requestNewCode: true } : { code }),
    });
  } catch (error) {
    // The trusted API has already turned a proof repository or identity outage into its own
    // fixed `chat_unavailable` 503, and a transport failure means the outcome is unknown. Both
    // are answered here: the conversation is not reloaded, because it may be unavailable for the
    // same reason, and the page keeps the same submission so the customer can retry it. An
    // expired session, a scoped refusal and a terminal outcome keep their existing handling.
    if (error instanceof WebChatApiError && error.status < 500) throw error;
    const retryVerification = verificationRetry(caseId, action, code, submissionId, requestNewCode);
    return json(
      {
        ...errorData(null, sessionId),
        notice: { tone: 'warning', message: CHAT_UNAVAILABLE_NOTICE },
        ...(retryVerification === undefined ? {} : { retryVerification }),
      } satisfies ChatRouteData,
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (result.outcome === 'verified') return redirect('/concierge/chat');

  const conversation = await api.loadConversation({ sessionId });
  const newCodeSent = requestNewCode && result.outcome === 'expired';
  return json(
    pageData(conversation, {
      notice: { tone: newCodeSent ? 'info' : result.outcome === 'failed' ? 'error' : 'warning', message: result.detail },
    }),
    { status: newCodeSent ? 200 : 400 },
  );
}

/**
 * The retry a verification outage may offer, or nothing.
 *
 * The original submission is rebuilt from the form and checked against the shared request
 * schema, so the scope the page would resend is exactly a scope the API accepts. Only the
 * fields that schema parsed travel back, and the submission reference must be present: an
 * attempt the page did not name has no reference to resume, so no retry is offered rather than
 * inventing one. A refusal yields nothing at all, so no form text reaches the response. The
 * proof is never part of the result.
 */
function verificationRetry(
  caseId: string,
  action: string,
  code: string,
  submissionId: string,
  requestNewCode: boolean,
): ChatRouteData['retryVerification'] {
  const request = verificationRequestSchema.safeParse({
    caseId,
    action,
    ...(submissionId.length === 0 ? {} : { submissionId }),
    ...(requestNewCode ? { requestNewCode: true } : { code }),
  });
  if (!request.success) return undefined;
  if (request.data.submissionId === undefined) return undefined;
  return {
    caseId: request.data.caseId,
    action: request.data.action,
    submissionId: request.data.submissionId,
    requestNewCode,
  };
}

async function submitConfirmation(api: WebChatApi, sessionId: string, form: FormData): Promise<Response> {
  const caseId = String(form.get('caseId') ?? '');
  const proposalId = String(form.get('proposalId') ?? '');
  const parametersDigest = String(form.get('parametersDigest') ?? '');
  const acknowledged = form.get('acknowledge');

  const conversation = await api.loadConversation({ sessionId });
  if (acknowledged === null || acknowledged === '') {
    return json(
      pageData(conversation, {
        errors: { acknowledge: 'Confirm that you accept the effects to continue.' },
      }),
      { status: 400 },
    );
  }
  if (!caseId || !proposalId || !parametersDigest) {
    return json(
      pageData(conversation, {
        errors: { acknowledge: 'Reload the page and check the details again.' },
      }),
      { status: 400 },
    );
  }

  const result = await api.confirmAction({ sessionId, caseId, proposalId, parametersDigest });
  if (result.outcome === 'confirmed' || result.outcome === 'pending') {
    return redirect('/concierge/chat');
  }

  const refreshed = await api.loadConversation({ sessionId });
  return json(
    pageData(refreshed, {
      notice: { tone: result.outcome === 'parameters_changed' ? 'warning' : 'error', message: result.detail },
    }),
    { status: 409 },
  );
}
