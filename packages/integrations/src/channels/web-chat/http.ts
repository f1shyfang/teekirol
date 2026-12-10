import {
  actionKindSchema,
  bodyTextSchema,
  deliveryIdSchema,
  digestSchema,
  explanationSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
  workflowSchema,
} from '@teekirol/shared-types';
import { z } from 'zod';

import { CHAT_SESSION_HEADER } from './session.js';
import {
  coordinationCancelRequestSchema,
  coordinationConsentRequestSchema,
  coordinationDeclineRequestSchema,
  coordinationInquiryRequestSchema,
  coordinationResponseSchema,
  coordinationStatusResponseSchema,
  coordinationViewSchema,
  type CoordinationCancelRequest,
  type CoordinationConsentRequest,
  type CoordinationDeclineRequest,
  type CoordinationInquiryRequest,
  type CoordinationResponse,
  type CoordinationStatusResponse,
  type CoordinationView,
} from './coordination.js';
import {
  chatMessageSchema,
  chatOperationSummarySchema,
  chatVerificationSummarySchema,
  customerChatViewSchema,
} from './view.js';

/**
 * The HTTP boundary between the Remix customer route and the API.
 *
 * Both sides parse these with the same schemas, so an endpoint that changes shape fails
 * in a test rather than in the browser. The route and the controller are the only users;
 * the payloads carry shared-types documents, never a second case vocabulary.
 */

export const WEB_CHAT_BASE_PATH = '/channels/web-chat';

export const webChatEndpoints = {
  /** `POST` — issue a session for a first-time browser conversation. */
  startSession: `${WEB_CHAT_BASE_PATH}/sessions`,
  /** `GET` — resume: the session, its case view and transcript. */
  conversation: `${WEB_CHAT_BASE_PATH}/conversation`,
  /** `POST` — accept one customer message. */
  messages: `${WEB_CHAT_BASE_PATH}/messages`,
  /** `POST` — scoped verification of the customer for one case action. */
  verification: `${WEB_CHAT_BASE_PATH}/verification`,
  /** `POST` — bind the customer's confirmation to the exact confirmed parameters. */
  confirmation: `${WEB_CHAT_BASE_PATH}/confirmation`,
  /** `GET` — the outreach inquiry for this case: proposal, state and next step. */
  coordination: `${WEB_CHAT_BASE_PATH}/coordination`,
  /** `POST` — propose contacting one directory merchant for this case. */
  coordinationInquiry: `${WEB_CHAT_BASE_PATH}/coordination/inquiry`,
  /** `POST` — the customer's affirmative consent to the exact terms shown. */
  coordinationConsent: `${WEB_CHAT_BASE_PATH}/coordination/consent`,
  /** `POST` — the customer declines; nothing is sent. */
  coordinationDecline: `${WEB_CHAT_BASE_PATH}/coordination/decline`,
  /** `POST` — cancel the inquiry: no further message is sent. */
  coordinationCancel: `${WEB_CHAT_BASE_PATH}/coordination/cancel`,
} as const;

/**
 * `POST` — resume the committed checkpoint for one delivery, with no request body.
 *
 * A retry names the delivery by id only. The API reads the sanitized checkpoint it already
 * committed for that scope, so no text travels back through the browser and an uncommitted
 * submission is answered with a request for fresh input.
 */
export function webChatRetryPath(clientMessageId: string): string {
  return `${WEB_CHAT_BASE_PATH}/messages/${encodeURIComponent(clientMessageId)}/retry`;
}

/**
 * Starting a conversation.
 *
 * The company is optional: a multi-tenant deployment resolves it from the request rather
 * than trusting the browser, and the default is the configured company.
 */
export const startChatSessionRequestSchema = z.object({ companyId: uuidSchema.optional() }).strict();

export type StartChatSessionRequest = z.infer<typeof startChatSessionRequestSchema>;

export const chatSessionViewSchema = z
  .object({
    sessionId: shortTextSchema,
    address: shortTextSchema,
    createdAt: timestampSchema,
    caseId: uuidSchema.optional(),
  })
  .strict();

export type ChatSessionView = z.infer<typeof chatSessionViewSchema>;

/**
 * A case this browser session may not read yet.
 *
 * The session has a case cookie but has not verified for the case, so the response names
 * the case and what verification would cover, and withholds the case contents.
 */
export const chatLockedCaseSchema = z
  .object({
    caseId: uuidSchema,
    workflow: workflowSchema,
    scope: z
      .object({
        resourceType: z.enum(['company', 'account', 'booking', 'payment', 'card', 'case']),
        resourceSuffix: shortTextSchema,
        actions: z.array(actionKindSchema).min(1).max(10),
      })
      .strict(),
    detail: explanationSchema,
    canRequestNewCode: z.boolean().optional(),
  })
  .strict();

export type ChatLockedCase = z.infer<typeof chatLockedCaseSchema>;

/**
 * The opaque reference a verification submission is identified by, when the caller has one.
 *
 * It names one submission, not the conversation: a browser that resends the same reference is
 * retrying that submission, while a caller that omits it gets a fresh server-side reference.
 * It is routing metadata only and is never derived from, or compared with, the proof, so the
 * shape is deliberately loose and bounded.
 */
export const verificationSubmissionRefSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/);

/**
 * The customer's own retry of a proof whose held turn the API could not finish yet.
 *
 * It repeats the submission the browser already made — never the proof — so a fresh page load
 * can offer the same idempotent retry. The API sends it only for the case, conversation,
 * address and challenge that are current at that moment, and never after the turn is complete,
 * the challenge expired or the scope was lost. `requestNewCode` is fixed to false because a
 * retry finishes the attempt already settled; it is not a renewal.
 */
export const chatRetryVerificationSchema = z
  .object({
    caseId: uuidSchema,
    action: actionKindSchema,
    submissionId: verificationSubmissionRefSchema,
    requestNewCode: z.literal(false),
  })
  .strict();

export type ChatRetryVerification = z.infer<typeof chatRetryVerificationSchema>;

export const chatSessionResponseSchema = z
  .object({
    session: chatSessionViewSchema,
    /** The case panel, or null while the conversation has no readable case. */
    view: customerChatViewSchema.nullable(),
    lockedCase: chatLockedCaseSchema.nullable(),
    /** The transcript this browser session may read, ordered by time. */
    transcript: z.array(chatMessageSchema).max(200),
    /** The same customer retry this authorized conversation may still present, if any. */
    retryVerification: chatRetryVerificationSchema.optional(),
    /**
     * The outreach inquiry panel, when the feature is enabled for this deployment.
     *
     * Absent for a deployment that has the team flow off, and for every response built
     * before it existed, so a fallback gateway and the earlier tests stay valid.
     */
    coordination: coordinationViewSchema.optional(),
  })
  .strict();

export type ChatSessionResponse = z.infer<typeof chatSessionResponseSchema>;

export const sendMessageRequestSchema = z
  .object({ clientMessageId: deliveryIdSchema, text: bodyTextSchema })
  .strict();

export type SendMessageRequest = z.infer<typeof sendMessageRequestSchema>;

export const sendMessageResponseSchema = z
  .object({
    outcome: z.enum(['accepted', 'duplicate']),
    messageId: uuidSchema,
    firstReceivedAt: timestampSchema.optional(),
  })
  .strict();

export type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;

const verificationScopeSchema = z.object({
  caseId: uuidSchema,
  action: actionKindSchema,
  /** Optional: the API resolves the scoped resource from the case, and refuses a mismatch. */
  resourceId: uuidSchema.optional(),
});

export const verificationRequestSchema = z.union([
  verificationScopeSchema
    .extend({ code: shortTextSchema, submissionId: verificationSubmissionRefSchema.optional() })
    .strict(),
  verificationScopeSchema
    .extend({ requestNewCode: z.literal(true), submissionId: verificationSubmissionRefSchema.optional() })
    .strict(),
]);

export type VerificationRequest = z.infer<typeof verificationRequestSchema>;

export const verificationOutcomeSchema = z.enum(['verified', 'failed', 'locked', 'expired', 'not_available']);

export const verificationResponseSchema = z
  .object({
    outcome: verificationOutcomeSchema,
    detail: explanationSchema,
    verification: chatVerificationSummarySchema.nullable(),
    attemptsUsed: z.number().int().nonnegative(),
    attemptsLimit: z.number().int().min(1),
    expiresAt: timestampSchema.nullable(),
  })
  .strict();

export type VerificationResponse = z.infer<typeof verificationResponseSchema>;

/**
 * A confirmation is only accepted when it repeats the digest the customer was shown and
 * acknowledges the material effects. A changed amount, slot or destination therefore
 * invalidates it, which is why the digest travels with the request.
 */
export const confirmationRequestSchema = z
  .object({
    caseId: uuidSchema,
    proposalId: uuidSchema,
    parametersDigest: digestSchema,
    acknowledgedEffects: z.literal(true),
  })
  .strict();

export type ConfirmationRequest = z.infer<typeof confirmationRequestSchema>;

export const confirmationResponseSchema = z
  .object({
    outcome: z.enum(['confirmed', 'pending', 'parameters_changed', 'blocked']),
    detail: explanationSchema,
    operation: chatOperationSummarySchema.nullable(),
    blockedReason: z.object({ code: shortTextSchema, detail: explanationSchema }).strict().nullable(),
  })
  .strict();

export type ConfirmationResponse = z.infer<typeof confirmationResponseSchema>;

export const webChatErrorBodySchema = z
  .object({
    code: shortTextSchema,
    detail: explanationSchema,
    issues: z.array(shortTextSchema).max(20).optional(),
  })
  .strict();

export type WebChatErrorBody = z.infer<typeof webChatErrorBodySchema>;

/** The API surface the customer route uses. Swapping transports does not change it. */
export interface WebChatApi {
  /** Issue a browser session. A repeated call from the same browser is harmless. */
  startChatSession(input?: { readonly companyId?: string }): Promise<ChatSessionResponse>;
  /** Resume: the session, the case view and the transcript, or `view: null` for a new conversation. */
  loadConversation(input: { readonly sessionId: string }): Promise<ChatSessionResponse>;
  /** Submit one customer message. Reusing `clientMessageId` reports `duplicate` instead of adding a message. */
  sendMessage(input: {
    readonly sessionId: string;
    readonly clientMessageId: string;
    readonly text: string;
  }): Promise<SendMessageResponse>;
  /**
   * Resume the committed checkpoint for a submission whose outcome is unknown.
   *
   * No text is sent: the API resumes the sanitized record it already holds. A scope with no
   * committed checkpoint answers `intake_not_committed`, and the page asks for fresh input.
   */
  retryMessage(input: {
    readonly sessionId: string;
    readonly clientMessageId: string;
  }): Promise<SendMessageResponse>;
  /** Verify this customer for one scoped case action. The code is never echoed back. */
  submitVerification(input: VerificationRequest & { readonly sessionId: string }): Promise<VerificationResponse>;
  /** Confirm the exact parameters the customer was shown, bound by digest. */
  confirmAction(input: {
    readonly sessionId: string;
    readonly caseId: string;
    readonly proposalId: string;
    readonly parametersDigest: string;
  }): Promise<ConfirmationResponse>;

  /**
   * The outreach inquiry for this case.
   *
   * Optional: a deployment with the team flow off, and every implementation written before
   * it existed, simply does not offer it. The route checks for the method before offering
   * the action, so an older API and the fallback gateway keep their current behaviour.
   */
  loadCoordination?(input: { readonly sessionId: string }): Promise<CoordinationStatusResponse>;
  /**
   * Propose contacting the one directory merchant for this case.
   *
   * `requestId` is the id of the rendered control. Reusing it resolves a resubmission to the
   * proposal it produced; a newly rendered control carries a new id, so an inquiry that
   * closed after a cancel or a decline can be started again.
   */
  startCoordinationInquiry?(input: {
    readonly sessionId: string;
    readonly caseId: string;
    readonly requestId?: string;
  }): Promise<CoordinationResponse>;
  /** The customer's affirmative consent to the exact terms on screen. */
  consentToCoordination?(
    input: { readonly sessionId: string } & CoordinationConsentRequest,
  ): Promise<CoordinationResponse>;
  /** Decline the proposal; no message is sent. */
  declineCoordination?(
    input: { readonly sessionId: string } & CoordinationDeclineRequest,
  ): Promise<CoordinationResponse>;
  /** Cancel the inquiry; no further message is sent. */
  cancelCoordination?(
    input: { readonly sessionId: string } & CoordinationCancelRequest,
  ): Promise<CoordinationResponse>;
}

export class WebChatApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly issues: readonly string[] = [],
  ) {
    super(`${code}: ${detail}`);
    this.name = 'WebChatApiError';
  }
}

/** Minimal fetch shape, so the client does not depend on a DOM or Node type package. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
) => Promise<FetchResponseLike>;

export interface HttpWebChatClientOptions {
  /** Origin of the API, for example http://localhost:3001. No trailing slash needed. */
  readonly baseUrl: string;
  readonly fetch: FetchLike;
  readonly sessionHeader?: string;
  readonly headers?: Record<string, string>;
}

async function readJson(response: FetchResponseLike): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new WebChatApiError(response.status, 'invalid_response', 'The API returned a body that is not JSON.');
  }
}

async function parseOrThrow<T>(
  schema: z.ZodType<T>,
  response: FetchResponseLike,
  body: unknown,
): Promise<T> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  if (!response.ok) {
    const error = webChatErrorBodySchema.safeParse(body);
    if (error.success) {
      throw new WebChatApiError(response.status, error.data.code, error.data.detail, error.data.issues ?? []);
    }
  }
  throw new WebChatApiError(
    response.status,
    'unexpected_response',
    `The API response did not match ${schema.description ?? 'the chat contract'}.`,
    parsed.error.issues.map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`),
  );
}

/**
 * HTTP transport for the chat API.
 *
 * Endpoints and payloads are fixed in `webChatEndpoints` and the schemas above; the base
 * URL and the fetch implementation are the only things J has to wire. `fetch` is passed
 * in rather than reached for so the route can run against a fake in tests and against
 * the Nest service in the browser-facing server.
 */
export function createHttpWebChatClient(options: HttpWebChatClientOptions): WebChatApi {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const sessionHeader = options.sessionHeader ?? CHAT_SESSION_HEADER;
  const extraHeaders = options.headers ?? {};

  async function call<T>(input: {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly sessionId?: string;
    readonly body?: unknown;
    readonly schema: z.ZodType<T>;
  }): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...extraHeaders };
    if (input.body !== undefined) headers['content-type'] = 'application/json';
    if (input.sessionId) headers[sessionHeader] = input.sessionId;

    const response = await options.fetch(`${baseUrl}${input.path}`, {
      method: input.method,
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    });
    const body = await readJson(response);
    if (!response.ok) {
      const error = webChatErrorBodySchema.safeParse(body);
      if (error.success) {
        throw new WebChatApiError(response.status, error.data.code, error.data.detail, error.data.issues ?? []);
      }
      throw new WebChatApiError(response.status, 'request_failed', `The API returned ${response.status}.`);
    }
    return parseOrThrow(input.schema, response, body);
  }

  return {
    startChatSession: (input) =>
      call({
        method: 'POST',
        path: webChatEndpoints.startSession,
        body: input?.companyId ? { companyId: input.companyId } : {},
        schema: chatSessionResponseSchema,
      }),
    loadConversation: (input) =>
      call({
        method: 'GET',
        path: webChatEndpoints.conversation,
        sessionId: input.sessionId,
        schema: chatSessionResponseSchema,
      }),
    // The complete body is sent unvalidated so the trusted API measures it before any
    // trimming: a local schema check here would drop an oversized submission before the
    // platform could audit it.
    sendMessage: (input) =>
      call({
        method: 'POST',
        path: webChatEndpoints.messages,
        sessionId: input.sessionId,
        body: { clientMessageId: input.clientMessageId, text: input.text },
        schema: sendMessageResponseSchema,
      }),
    retryMessage: (input) =>
      call({
        method: 'POST',
        path: webChatRetryPath(input.clientMessageId),
        sessionId: input.sessionId,
        schema: sendMessageResponseSchema,
      }),
    submitVerification: ({ sessionId, ...request }) =>
      call({
        method: 'POST',
        path: webChatEndpoints.verification,
        sessionId,
        body: verificationRequestSchema.parse(request),
        schema: verificationResponseSchema,
      }),
    confirmAction: (input) =>
      call({
        method: 'POST',
        path: webChatEndpoints.confirmation,
        sessionId: input.sessionId,
        body: confirmationRequestSchema.parse({
          caseId: input.caseId,
          proposalId: input.proposalId,
          parametersDigest: input.parametersDigest,
          acknowledgedEffects: true,
        }),
        schema: confirmationResponseSchema,
      }),
    loadCoordination: (input) =>
      call({
        method: 'GET',
        path: webChatEndpoints.coordination,
        sessionId: input.sessionId,
        schema: coordinationStatusResponseSchema,
      }),
    startCoordinationInquiry: (input) =>
      call({
        method: 'POST',
        path: webChatEndpoints.coordinationInquiry,
        sessionId: input.sessionId,
        body: coordinationInquiryRequestSchema.parse({
          caseId: input.caseId,
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        }),
        schema: coordinationResponseSchema,
      }),
    consentToCoordination: ({ sessionId, ...request }) =>
      call({
        method: 'POST',
        path: webChatEndpoints.coordinationConsent,
        sessionId,
        body: coordinationConsentRequestSchema.parse(request),
        schema: coordinationResponseSchema,
      }),
    declineCoordination: ({ sessionId, ...request }) =>
      call({
        method: 'POST',
        path: webChatEndpoints.coordinationDecline,
        sessionId,
        body: coordinationDeclineRequestSchema.parse(request),
        schema: coordinationResponseSchema,
      }),
    cancelCoordination: ({ sessionId, ...request }) =>
      call({
        method: 'POST',
        path: webChatEndpoints.coordinationCancel,
        sessionId,
        body: coordinationCancelRequestSchema.parse(request),
        schema: coordinationResponseSchema,
      }),
  };
}
