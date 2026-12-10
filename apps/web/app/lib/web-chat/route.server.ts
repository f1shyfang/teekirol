import { createHash, randomUUID } from 'node:crypto';

import { json, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from '@remix-run/node';
import {
  WebChatApiError,
  verificationRequestSchema,
  type ActionKind,
  type ChatLockedCase,
  type ChatMessageView,
  type ChatSessionResponse,
  type CoordinationView,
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
  /**
   * The merchant inquiry's own acknowledgement.
   *
   * It is a separate field from the booking confirmation so a refusal to consent to a
   * merchant question never marks the booking confirmation's checkbox invalid, and the
   * reverse.
   */
  readonly coordinationAcknowledge?: string;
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
  /**
   * The merchant inquiry panel, or null.
   *
   * Null when the deployment has the team flow off: the route then renders exactly what it
   * rendered before, with no new controls.
   */
  readonly coordination: CoordinationView | null;
  /**
   * The request this render's inquiry control belongs to.
   *
   * Fresh per render, so resubmitting the same control resolves to the proposal it produced
   * while a newly rendered control — after a cancel, a decline or an expiry — opens a new
   * inquiry instead of replaying a closed one.
   */
  readonly coordinationRequestId: string;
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
    coordination: conversation.coordination ?? null,
    coordinationRequestId: randomUUID(),
    clientMessageId: randomUUID(),
    submissionId: randomUUID(),
    text: '',
    notice: null,
    errors: {},
    loadError: null,
    ...(conversation.retryVerification ? { retryVerification: conversation.retryVerification } : {}),
    ...overrides,
  };
}

function errorData(
  message: string | null,
  sessionId: string | null,
  retryVerification?: ChatRouteData['retryVerification'],
): ChatRouteData {
  return {
    sessionFingerprint: sessionFingerprint(sessionId),
    view: null,
    lockedCase: null,
    transcript: [],
    coordination: null,
    coordinationRequestId: randomUUID(),
    clientMessageId: randomUUID(),
    submissionId: randomUUID(),
    text: '',
    notice: null,
    errors: {},
    loadError: message,
    ...(retryVerification === undefined ? {} : { retryVerification }),
  };
}

/**
 * The fixed notice for an outage, with the submission's own opaque retry when there is one.
 *
 * The retry is supplied only by the submission that named it, in the same request that carried the
 * session, so an outage never draws one session's submission onto another's page. It holds the
 * scope the shared request schema accepted and the reference the rendered form sent — never the
 * proof, the transcript or any provider answer — and it is what the page needs to resend the same
 * submission instead of losing it with the conversation it could not read.
 */
function conversationUnavailable(
  sessionId: string,
  headers = new Headers(),
  retryVerification?: ChatRouteData['retryVerification'],
): Response {
  headers.set('cache-control', 'no-store');
  return json(errorData(CHAT_UNAVAILABLE_NOTICE, sessionId, retryVerification), {
    status: 503,
    headers,
  });
}

/**
 * The opaque retry of one submission the browser has already made.
 *
 * The scope is the one the shared request schema just accepted — including its optional, already
 * parsed submission reference — so the value names the submission the API holds. A form that named
 * no reference is answered with nothing: no other value could name that submission again, and the
 * page must not invent one.
 */
function submittedRetry(
  scope: {
    readonly caseId: string;
    readonly action: string;
    readonly submissionId?: string;
  },
  requestNewCode: boolean,
): ChatRouteData['retryVerification'] {
  if (scope.submissionId === undefined) return undefined;
  return {
    caseId: scope.caseId,
    action: scope.action as ActionKind,
    submissionId: scope.submissionId,
    requestNewCode,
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
      // A read that issues a different credential ends this document here instead of rendering the
      // replacement beside what the browser already holds: the redirect carries the new cookie and
      // the fresh GET loads that conversation. Rendering it would put a new session on the page the
      // browser is still holding, action data included.
      if (conversation.session.sessionId !== existing) {
        return redirect('/concierge/chat', {
          headers: {
            'Cache-Control': 'no-store',
            'Set-Cookie': chatCookieHeader(conversation.session.sessionId, secure),
          },
        });
      }
      headers.set('Set-Cookie', chatCookieHeader(conversation.session.sessionId, secure));
      return json(pageData(conversation), { headers });
    } catch (error) {
      if (!(error instanceof WebChatApiError) || error.status !== 401) {
        headers.set('Set-Cookie', chatCookieHeader(existing, secure));
        if (error instanceof WebChatApiError && error.status === 503) {
          return conversationUnavailable(existing, headers);
        }
        return json(errorData("Couldn't load your conversation. Try again.", existing), {
          status: 502,
          headers,
        });
      }
      // The session expired server-side. The document the browser holds may already carry action
      // data answered for that session, and a replacement session rendered into this response would
      // serialize that old data beside the new one however React treats a fingerprint mismatch. So
      // the boundary is here: the stale cookie is cleared with no-store and the browser is sent to
      // the same route, where the fresh GET — with no session to resume — starts the replacement.
      // Nothing of the expired document is rendered, including when starting one then fails.
      return redirect('/concierge/chat', {
        headers: { 'Cache-Control': 'no-store', 'Set-Cookie': clearChatCookie(secure) },
      });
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
    if (intent.startsWith('coordination-')) return await submitCoordination(api, sessionId, form, intent);
  } catch (error) {
    if (error instanceof WebChatApiError && error.status === 401) {
      return redirect('/concierge/chat', { headers: { 'Set-Cookie': clearChatCookie(secure) } });
    }
    if (error instanceof WebChatApiError && error.status === 503) {
      return conversationUnavailable(sessionId);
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

/** Fixed copy for a verification submission the page refuses before any proof is submitted. */
const VERIFICATION_CODE_BLANK_NOTICE = 'Enter the code we sent you';
const VERIFICATION_CODE_REFUSED_NOTICE = 'Check the code we sent you and try again.';
const VERIFICATION_SCOPE_RELOAD_NOTICE = 'Reload the page and try again.';

type VerificationRefusal = { code: string } | { message: string };

/**
 * A local refusal that never carries proof text.
 *
 * The authenticated conversation is reloaded so the page keeps the trusted API's own durable
 * retry reference, and the customer's field or notice is the only thing the response adds. A read
 * that cannot be served for the same reason the proof surface is unavailable answers with the
 * fixed outage notice and keeps the submission's own opaque retry, so an outage does not cost the
 * customer the submission they just made. An expired session leaves through the action's own 401
 * handling, which resets the browser to a fresh page and so carries no retry data with it — there
 * is no conversation left that a retry could belong to. Other read failures keep the original field
 * refusal, which keeps the same reference. No form text is ever echoed.
 */
async function safeVerificationRefusal(
  api: WebChatApi,
  sessionId: string,
  refusal: VerificationRefusal,
  retryVerification?: ChatRouteData['retryVerification'],
): Promise<Response> {
  try {
    const conversation = await api.loadConversation({ sessionId });
    return json(
      'code' in refusal
        ? pageData(conversation, { errors: { code: refusal.code } })
        : pageData(conversation, { notice: { tone: 'warning', message: refusal.message } }),
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof WebChatApiError && error.status === 401) throw error;
    if (error instanceof WebChatApiError && error.status === 503) {
      return conversationUnavailable(sessionId, new Headers(), retryVerification);
    }
    return json('code' in refusal ? { ...errorData(null, sessionId, retryVerification), errors: { code: refusal.code } } : errorData(refusal.message, sessionId, retryVerification), {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}

async function submitVerification(
  api: WebChatApi,
  sessionId: string,
  form: FormData,
  requestNewCode: boolean,
): Promise<Response> {
  const caseId = String(form.get('caseId') ?? '');
  const action = String(form.get('action') ?? '');
  const rawCode = String(form.get('code') ?? '');
  // The rendered form names its own submission, so a resent form retries that submission and
  // the API keeps one decision for it. The value is an opaque reference the form rendered, so it
  // is reproduced exactly as sent: trimming it would name a different submission. A form that
  // carries none is answered with a fresh server-side reference by the trusted API.
  const submissionId = String(form.get('submissionId') ?? '');

  if (caseId.length === 0 || action.length === 0) {
    return safeVerificationRefusal(api, sessionId, { message: VERIFICATION_SCOPE_RELOAD_NOTICE });
  }

  const scopeFields = {
    caseId,
    action,
    ...(submissionId.length === 0 ? {} : { submissionId }),
  };

  // The original raw input is bounded by the shared request schema before anything else, so a
  // blank or overlong proof or a malformed scope never reaches the proof API.
  const scope = verificationRequestSchema.safeParse({
    ...scopeFields,
    ...(requestNewCode ? { requestNewCode: true } : { code: rawCode }),
  });
  if (!scope.success) {
    // The same scope, minus the proof, decides on its own whether the failure was the code at
    // all: nested union issues on an overlong or blank proof would otherwise be reported as a
    // broken scope. A scope the schema still refuses there is a reload and carries no metadata;
    // anything else refused only because of the proof is a field refusal for the code input, and it
    // keeps the submission's own opaque retry so the answer can be presented again by reference.
    const scopeOnly = verificationRequestSchema.safeParse({ ...scopeFields, requestNewCode: true });
    if (!scopeOnly.success) {
      return safeVerificationRefusal(api, sessionId, { message: VERIFICATION_SCOPE_RELOAD_NOTICE });
    }
    return safeVerificationRefusal(
      api,
      sessionId,
      {
        code: rawCode.trim().length === 0 ? VERIFICATION_CODE_BLANK_NOTICE : VERIFICATION_CODE_REFUSED_NOTICE,
      },
      submittedRetry(scopeOnly.data, requestNewCode),
    );
  }

  const parsed = scope.data;
  // The scope the shared schema just accepted and the reference it parsed: from here on they are
  // the opaque retry of this submission, so an outage, a local refusal or an unreadable conversation
  // still leaves the customer the submission they made.
  const retryVerification = submittedRetry(parsed, requestNewCode);
  // Only a schema-valid code is trimmed: whitespace around a real code is presentation, while
  // whitespace alone is no code at all and is refused here instead of being sent as a proof.
  const code = requestNewCode ? undefined : rawCode.trim();
  if (code !== undefined && code.length === 0) {
    return safeVerificationRefusal(api, sessionId, { code: VERIFICATION_CODE_BLANK_NOTICE }, retryVerification);
  }

  let result: VerificationResponse;
  try {
    result = await api.submitVerification({
      sessionId,
      caseId: parsed.caseId,
      action: parsed.action as ActionKind,
      ...(submissionId.length === 0 ? {} : { submissionId }),
      ...(code === undefined ? { requestNewCode: true as const } : { code }),
    });
  } catch (error) {
    // An expired session keeps its existing handling and leaves through the outer catch.
    if (error instanceof WebChatApiError && error.status === 401) throw error;
    // Any typed upstream 4xx is a refusal the customer can act on: fixed copy only, never the
    // upstream detail, with the retry the trusted API now holds loaded back rather than invented.
    if (error instanceof WebChatApiError && error.status >= 400 && error.status < 500) {
      return safeVerificationRefusal(
        api,
        sessionId,
        requestNewCode ? { message: VERIFICATION_CODE_REFUSED_NOTICE } : { code: VERIFICATION_CODE_REFUSED_NOTICE },
        retryVerification,
      );
    }
    // The trusted API has already turned a proof repository or identity outage into its own
    // fixed `chat_unavailable` 503, and a transport failure or unknown outcome means the same
    // thing to the customer. The conversation is not reloaded, because it may be unavailable for
    // the same reason, and only the scope just parsed and a named submission reference travel
    // back so the same submission can be retried immediately with its exact reference.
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

  let conversation: ChatSessionResponse;
  try {
    conversation = await api.loadConversation({ sessionId });
  } catch (error) {
    // The submission was answered but the conversation could not be read back. An expired session
    // keeps its own reset; any other read failure is an outage the page states with fixed copy,
    // and it keeps the same submission's opaque retry so the answer that was just decided can be
    // presented again by reference rather than lost with the transcript.
    if (error instanceof WebChatApiError && error.status === 401) throw error;
    return conversationUnavailable(sessionId, new Headers(), retryVerification);
  }
  const newCodeSent = requestNewCode && result.outcome === 'expired';
  return json(
    pageData(conversation, {
      notice: {
        tone: newCodeSent ? 'info' : result.outcome === 'failed' ? 'error' : 'warning',
        message: result.detail,
      },
    }),
    { status: newCodeSent ? 200 : 400, headers: { 'Cache-Control': 'no-store' } },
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

/**
 * The merchant inquiry decisions.
 *
 * Each one is an explicit form submission: asking, consenting to the exact terms, declining
 * and cancelling are separate intents, and the consent form carries the digest the customer
 * was shown so a changed question cannot be approved under an old decision. The route never
 * chooses the case, the merchant or the message; it forwards what the server displayed.
 *
 * Two intents also name the record they were rendered for. The inquiry control carries the
 * request id of this render, and the cancel control carries the id of the inquiry it was
 * shown beside, so a page left open cannot start a duplicate inquiry or cancel a later one.
 */

/** The cancel intent's prefix; whatever follows it is the inquiry the control was drawn for. */
const CANCEL_INTENT_PREFIX = 'coordination-cancel:';
async function submitCoordination(
  api: WebChatApi,
  sessionId: string,
  form: FormData,
  intent: string,
): Promise<Response> {
  const caseId = String(form.get('caseId') ?? '');
  if (caseId.length === 0) {
    const conversation = await api.loadConversation({ sessionId });
    return json(pageData(conversation, { notice: { tone: 'error', message: 'Reload the page and try again.' } }), {
      status: 400,
    });
  }

  if (intent === 'coordination-refresh') {
    if (api.loadCoordination === undefined) return redirect('/concierge/chat');
    await api.loadCoordination({ sessionId });
    return redirect('/concierge/chat');
  }

  if (intent === 'coordination-inquiry') {
    if (api.startCoordinationInquiry === undefined) return coordinationUnavailable(api, sessionId);
    // The id the rendered control carried. A resubmission resolves to the proposal it
    // produced; a newly rendered control carries a new id and opens a new inquiry.
    const requestId = String(form.get('requestId') ?? '');
    const result = await api.startCoordinationInquiry({
      sessionId,
      caseId,
      ...(requestId === '' ? {} : { requestId }),
    });
    return coordinationOutcome(api, sessionId, result.outcome, result.detail);
  }

  if (intent === 'coordination-consent') {
    const proposalId = String(form.get('proposalId') ?? '');
    const consentDigest = String(form.get('consentDigest') ?? '');
    const acknowledged = form.get('acknowledge');
    if (acknowledged === null || acknowledged === '') {
      const conversation = await api.loadConversation({ sessionId });
      return json(
        pageData(conversation, {
          errors: {
            coordinationAcknowledge: 'Tick the box to approve the question we would send.',
          },
        }),
        { status: 400 },
      );
    }
    if (api.consentToCoordination === undefined) return coordinationUnavailable(api, sessionId);
    if (proposalId.length === 0 || consentDigest.length === 0) {
      const conversation = await api.loadConversation({ sessionId });
      return json(
        pageData(conversation, {
          errors: {
            coordinationAcknowledge: 'Reload the page and check the question again.',
          },
        }),
        { status: 400 },
      );
    }
    const result = await api.consentToCoordination({
      sessionId,
      caseId,
      proposalId,
      consentDigest,
      acknowledged: true,
    });
    return coordinationOutcome(api, sessionId, result.outcome, result.detail);
  }

  if (intent === 'coordination-decline') {
    const proposalId = String(form.get('proposalId') ?? '');
    if (api.declineCoordination === undefined || proposalId.length === 0) {
      return coordinationUnavailable(api, sessionId);
    }
    const result = await api.declineCoordination({ sessionId, caseId, proposalId });
    return coordinationOutcome(api, sessionId, result.outcome, result.detail);
  }

  if (intent.startsWith('coordination-cancel')) {
    if (api.cancelCoordination === undefined) return coordinationUnavailable(api, sessionId);
    const field = String(form.get('proposalId') ?? '');
    const proposalId =
      field !== ''
        ? field
        : intent.startsWith(CANCEL_INTENT_PREFIX)
          ? intent.slice(CANCEL_INTENT_PREFIX.length)
          : '';
    const result = await api.cancelCoordination({
      sessionId,
      caseId,
      ...(proposalId === '' ? {} : { proposalId }),
    });
    return coordinationOutcome(api, sessionId, result.outcome, result.detail);
  }

  return redirect('/concierge/chat');
}

async function coordinationOutcome(
  api: WebChatApi,
  sessionId: string,
  outcome: string,
  detail: string,
): Promise<Response> {
  if (outcome === 'recorded' || outcome === 'already_recorded') {
    return redirect('/concierge/chat');
  }
  const conversation = await api.loadConversation({ sessionId });
  return json(
    pageData(conversation, {
      notice: { tone: outcome === 'stale' ? 'warning' : 'error', message: detail },
    }),
    { status: outcome === 'stale' ? 409 : 400 },
  );
}

async function coordinationUnavailable(api: WebChatApi, sessionId: string): Promise<Response> {
  const conversation = await api.loadConversation({ sessionId });
  return json(
    pageData(conversation, {
      notice: {
        tone: 'warning',
        message: 'This deployment does not offer the merchant question. Nothing was sent.',
      },
    }),
    { status: 409 },
  );
}
