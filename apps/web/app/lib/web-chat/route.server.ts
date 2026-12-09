import { createHash, randomUUID } from 'node:crypto';

import { json, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from '@remix-run/node';
import {
  WebChatApiError,
  validateChatText,
  type ActionKind,
  type ChatLockedCase,
  type ChatMessageView,
  type ChatSessionResponse,
  type CustomerChatView,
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

export interface ChatRouteData {
  readonly retryMessage?: { readonly clientMessageId: string; readonly text: string };
  /** Public identifier for matching loader and action data for the same browser session. */
  readonly sessionFingerprint: string | null;
  readonly view: CustomerChatView | null;
  readonly lockedCase: ChatLockedCase | null;
  readonly transcript: readonly ChatMessageView[];
  /** Fresh per render, and reused by a retry so a repeat submission is deduplicated. */
  readonly clientMessageId: string;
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
  const validated = validateChatText(rawText);

  if (!validated.ok) {
    const conversation = await api.loadConversation({ sessionId });
    return json(
      pageData(conversation, { text: rawText, clientMessageId, errors: { text: validated.detail } }),
      { status: 400 },
    );
  }

  try {
    await api.sendMessage({ sessionId, clientMessageId, text: validated.text });
  } catch (error) {
    if (error instanceof WebChatApiError && error.status < 500) throw error;
    // The upstream service may already have accepted this submission. Keep its
    // id and text together for retry; the regular composer represents a new message.
    return json({
      ...errorData(null, sessionId),
      retryMessage: { clientMessageId, text: validated.text },
    } satisfies ChatRouteData, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
  // `accepted` and `duplicate` both end on the transcript: a repeat never adds a message.
  return redirect('/concierge/chat');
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

  if (!caseId || !action) {
    return json(errorData('Reload the page and try again.', sessionId), { status: 400 });
  }
  if (!requestNewCode && code.length === 0) {
    const conversation = await api.loadConversation({ sessionId });
    return json(pageData(conversation, { errors: { code: 'Enter the code we sent you' } }), { status: 400 });
  }

  const result = await api.submitVerification({
    sessionId,
    caseId,
    action: action as ActionKind,
    ...(requestNewCode ? { requestNewCode: true } : { code }),
  });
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
