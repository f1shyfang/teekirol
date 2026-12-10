import { randomUUID } from 'node:crypto';

import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Optional,
  Param,
  Post,
} from '@nestjs/common';
import {
  CHAT_SESSION_HEADER,
  ChatIntakeNotAdmittedError,
  ChatIntakeUnavailableError,
  WEB_CHAT_BASE_PATH,
  acceptChatMessage,
  createChatSession,
  deriveCustomerChatView,
  deterministicUuid,
  isChatSessionId,
  sendChatReply,
  toChatTranscript,
  toVerificationSummary,
  confirmationRequestSchema,
  sendMessageRequestSchema,
  startChatSessionRequestSchema,
  verificationRequestSchema,
  type ChatMessageView,
  type ChatSession,
  type ChatSessionResponse,
  type ChatSessionStore,
  type ConfirmationResponse,
  type CustomerChatView,
  type OutboundChatTransport,
  type OutboundMessage,
  type OutboundReplyLedger,
  type SendMessageResponse,
  type VerificationResponse,
  type WebChatApi,
} from '@teekirol/integrations';
import type { InboundDeliveryRepository } from '@teekirol/shared-types';
import { deliveryIdSchema } from '@teekirol/shared-types';
import {
  outboundProjectionFields,
  withProjectedFields,
  type ChannelContentGuard,
} from '@teekirol/guardrails';

import { WEB_CHAT_CONTENT_GATE, type WebContentGate } from '../../guardrails/content-gate.js';
import type { ChatCaseGateway, ChatClock, ChatCoordinationPanel } from './ports.js';
import {
  ChatConversationUnavailableError,
  WEB_CHAT_CLAIM_GUARD,
  WEB_CHAT_CLOCK,
  WEB_CHAT_COMPANY_ID,
  WEB_CHAT_COORDINATION,
  WEB_CHAT_DELIVERY_REPOSITORY,
  WEB_CHAT_GATEWAY,
  WEB_CHAT_OUTBOUND_LEDGER,
  WEB_CHAT_SESSION_STORE,
  WEB_CHAT_TRANSPORT,
} from './ports.js';

/**
 * The customer web chat endpoints.
 *
 * Every endpoint is scoped to one browser session: the session id arrives in
 * `x-teekirol-chat-session`, is resolved server-side, and every case read or action is
 * re-checked through the gateway. The browser never names a company, an actor or a case it
 * may read, so a changed cookie cannot widen access.
 *
 * These routes implement the `WebChatApi` interface the Remix route consumes, so the
 * contract is checked from both sides.
 */

interface SchemaLike<T> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: { readonly issues: readonly { readonly path: readonly (string | number)[]; readonly message: string }[] };
      };
}

function parseBody<T>(schema: SchemaLike<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpException(
      {
        code: 'invalid_request',
        detail: 'Check the request and try again.',
        issues: parsed.error.issues.map(
          (issue) => `${issue.path.join('.') || '$'}: ${issue.message}`,
        ),
      },
      400,
    );
  }
  return parsed.data;
}

function unauthorized(): HttpException {
  return new HttpException(
    { code: 'unknown_session', detail: 'That conversation has expired. Start a new chat.' },
    401,
  );
}

/**
 * Read the submission's identity and complete text without applying the contract's text
 * limits. The guard decides size first, so an oversized body is refused and audited rather
 * than dropped by a schema that never saw the tenant.
 *
 * A shape that cannot be used is reported as a typed reason instead of an exception, so the
 * caller can audit it against the authenticated session before answering: an authenticated
 * submission is never refused without a durable decision.
 */
type ChatSubmission =
  | { readonly kind: 'ok'; readonly clientMessageId: string; readonly text: string }
  | { readonly kind: 'invalid'; readonly reason: 'invalid_request_shape'; readonly clientMessageId?: string };

function readChatSubmission(body: unknown): ChatSubmission {
  const invalid: ChatSubmission = { kind: 'invalid', reason: 'invalid_request_shape' };
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalid;
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'clientMessageId' && key !== 'text') return invalid;
  }
  const clientMessageId = typeof record.clientMessageId === 'string' ? record.clientMessageId : '';
  if (!deliveryIdSchema.safeParse(clientMessageId).success) return invalid;
  // A wrong-typed body is a shape refusal; an empty string is scoped text the gate refuses.
  if (typeof record.text !== 'string') {
    return { kind: 'invalid', reason: 'invalid_request_shape', clientMessageId };
  }
  return { kind: 'ok', clientMessageId, text: record.text };
}

/**
 * The opaque reference a malformed body on a non-message route is audited under.
 *
 * It names the route and a fresh random request id, and nothing else: no session, no case, no
 * tenant and no part of the rejected body. The id is fresh because each authenticated
 * malformed submission is its own typed decision — a permanent session-and-route identity
 * would replay the first refusal onto every later call and leave those calls unaudited —
 * while the random value stays unlinkable to the body it refused.
 */
function malformedSubmissionRef(route: 'verification' | 'confirmation'): string {
  return `web-chat-invalid-shape:${route}:${randomUUID()}`;
}

/** Shown in place of a stored message the current revision no longer allows to be read. */
const WITHHELD_MESSAGE = 'This message is withheld while we check it. Ask us again if you need it.';
/** Shown in place of a materialized summary the current revision refuses. */
const WITHHELD_FIELD = 'Details are withheld while we check them.';
/** Shown in place of a reply the current revision refuses to publish. */
const WITHHELD_REPLY = 'We found an update for you. Ask us again to see it.';

/**
 * Whether a workflow reply belongs to the conversation this session proved.
 *
 * The content gate decides what a reply may say; it does not decide who may receive it. A reply
 * built for another company, or addressed to anything other than the address the authenticated
 * session resolved, is therefore discarded before any decision is taken, so no later decision
 * can make it publishable.
 */
function addressedToSession(session: ChatSession, reply: OutboundMessage): boolean {
  return (
    reply.companyId === session.companyId &&
    reply.to.channel === 'web_chat' &&
    reply.to.address === session.address
  );
}

/**
 * The reply the decision admitted: its checked body, and its claim rebuilt from the stored
 * values only.
 *
 * The caller's own copy of the claim is never consulted for a member, so a projection the
 * decision did not store refuses the reply instead of publishing text it never read.
 */
function projectedReply(
  reply: OutboundMessage,
  text: string,
  values: Readonly<Record<string, string>> | undefined,
): OutboundMessage | null {
  const projected = withProjectedFields(
    { ...reply, content: { ...reply.content, text } },
    new Map(Object.entries(values ?? {})),
  );
  return projected.kind === 'projected' ? projected.message : null;
}

function sessionView(session: ChatSession) {
  return {
    sessionId: session.sessionId,
    address: session.address,
    createdAt: session.createdAt,
    ...(session.caseId ? { caseId: session.caseId } : {}),
  };
}

@Controller(WEB_CHAT_BASE_PATH)
export class WebChatController {
  constructor(
    @Inject(WEB_CHAT_SESSION_STORE) private readonly sessions: ChatSessionStore,
    @Inject(WEB_CHAT_DELIVERY_REPOSITORY) private readonly deliveries: InboundDeliveryRepository | null,
    @Inject(WEB_CHAT_TRANSPORT) private readonly transport: OutboundChatTransport,
    @Inject(WEB_CHAT_OUTBOUND_LEDGER) private readonly replies: OutboundReplyLedger,
    @Inject(WEB_CHAT_CLOCK) private readonly clock: ChatClock,
    @Inject(WEB_CHAT_COMPANY_ID) private readonly companyId: string,
    @Inject(WEB_CHAT_GATEWAY) private readonly gateway: ChatCaseGateway,
    /**
     * The platform content gate. Absent only in a composition that has not yet published
     * guard settings; when it is present every submission and every publication passes
     * through it, and a composition that supplies it cannot be bypassed by a controller
     * method, the development gateway or the standalone send helper.
     */
    @Optional()
    @Inject(WEB_CHAT_CONTENT_GATE)
    private readonly gate: WebContentGate | null = null,
    /**
     * The channel claim guard. It decides the exact recipient and content of one reply and
     * claims one dispatch attempt before `sendChatReply` may call the transport, so the
     * standalone helper cannot be used to post unchecked content. Absent means no reply is
     * sent at all.
     */
    @Optional()
    @Inject(WEB_CHAT_CLAIM_GUARD)
    private readonly claimGuard: ChannelContentGuard | null = null,
    /** Present only on a deployment that configured the outreach inquiry. */
    @Optional() @Inject(WEB_CHAT_COORDINATION) private readonly coordination?: ChatCoordinationPanel,
  ) {}

  /** `startChatSession`: issue a session for a first-time conversation. */
  @Post('sessions')
  @HttpCode(201)
  async startSession(@Body() body: unknown): Promise<ChatSessionResponse> {
    const request = parseBody(startChatSessionRequestSchema, body ?? {});
    if (request.companyId !== undefined) {
      // The tenant comes from this deployment, never from a body field a client can set.
      throw new HttpException(
        { code: 'company_not_selectable', detail: 'Start the chat again from this site.' },
        400,
      );
    }
    const session = await this.sessions.create(
      createChatSession({ companyId: this.companyId, createdAt: this.clock.now() }),
    );
    return { session: sessionView(session), view: null, lockedCase: null, transcript: [] };
  }

  /** `loadConversation`: resume the session, its case panel and its transcript. */
  @Get('conversation')
  @Header('Cache-Control', 'no-store')
  async conversation(@Headers(CHAT_SESSION_HEADER) sessionId?: string): Promise<ChatSessionResponse> {
    const session = await this.requireSession(sessionId);

    try {
      return await this.conversationResponse(session);
    } catch (error) {
      if (error instanceof ChatConversationUnavailableError) {
        throw new HttpException(
          {
            code: 'chat_unavailable',
            detail: 'Chat is unavailable right now. Try again shortly.',
          },
          503,
        );
      }
      throw error;
    }
  }

  /** `sendMessage`: accept one submission, deduplicated on the client message id. */
  @Post('messages')
  @HttpCode(202)
  async sendMessage(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<SendMessageResponse> {
    // The session is resolved before any content decision, so an unauthenticated submission
    // never reaches a size check, a dedupe record or a case.
    const session = await this.requireSession(sessionId);
    const submission = readChatSubmission(body);

    if (submission.kind === 'invalid') {
      // The scope is known, so the malformed submission leaves a typed block before the
      // client is told to reload. Nothing from the rejected body is recorded.
      await this.refuse(
        session,
        submission.reason,
        submission.clientMessageId === undefined ? {} : { clientMessageId: submission.clientMessageId },
      );
      throw new HttpException(
        { code: submission.reason, detail: 'Check the message and try again.' },
        400,
      );
    }

    // The complete submitted body is measured and decided before trimming and before the
    // optional delivery ledger: a refusal is audited for this scoped session either way.
    let text = submission.text;
    const gate = this.requireGate();
    {
      const verdict = await gate.admitInbound({
        companyId: session.companyId,
        sessionId: session.sessionId,
        address: session.address,
        clientMessageId: submission.clientMessageId,
        text: submission.text,
        receivedAt: this.clock.now(),
        ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
      });
      if (verdict.kind === 'unavailable') {
        throw new HttpException(
          { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
          503,
        );
      }
      if (verdict.kind === 'refused') {
        throw new HttpException(verdict.reason, 400);
      }
      text = verdict.text;
    }

    return this.acceptSubmission(session, submission.clientMessageId, text);
  }

  /**
   * `retryMessage`: resume the committed checkpoint for a delivery whose outcome is unknown.
   *
   * The request carries no text. The sanitized content comes from the checkpoint the intake
   * decision already wrote, so a retry never replays raw browser input and never re-checks
   * different content under the same delivery id. When nothing was committed the caller is
   * told to ask for fresh input, and the page shows an empty composer.
   */
  @Post('messages/:clientMessageId/retry')
  @HttpCode(202)
  async retryMessage(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Param('clientMessageId') clientMessageId: string,
  ): Promise<SendMessageResponse> {
    const session = await this.requireSession(sessionId);
    const gate = this.requireGate();
    if (!deliveryIdSchema.safeParse(clientMessageId).success) {
      throw new HttpException(
        { code: 'intake_not_committed', detail: 'Type your message again to send it.' },
        409,
      );
    }
    const resume = await gate.resumeInbound({
      companyId: session.companyId,
      sessionId: session.sessionId,
      clientMessageId,
    });
    if (resume.kind === 'unavailable') {
      throw new HttpException(
        { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
        503,
      );
    }
    if (resume.kind === 'not_committed') {
      throw new HttpException(
        { code: 'intake_not_committed', detail: 'Type your message again to send it.' },
        409,
      );
    }
    return this.acceptSubmission(session, clientMessageId, resume.text, 'resume');
  }

  /**
   * Hand one admitted submission to intake and publish its reply under the revision.
   *
   * On a retry the adapter delivery ledger is deliberately not consulted: its key was already
   * consumed by the attempt whose outcome was lost, so checking it again would acknowledge the
   * work as a duplicate instead of resuming it. Intake owns its own durable deduplication, so
   * a retry either resumes the interrupted step or reports the duplicate it recorded.
   */
  private async acceptSubmission(
    session: ChatSession,
    clientMessageId: string,
    text: string,
    mode: 'new' | 'resume' = 'new',
  ): Promise<SendMessageResponse> {
    const request = parseBody(sendMessageRequestSchema, { clientMessageId, text });
    const useLedger = mode === 'new' && this.deliveries !== null;

    let outcome;
    try {
      outcome = await acceptChatMessage(
        {
          sessions: this.sessions,
          // The same gate that decided this submission also holds the checkpoint the decision
          // wrote, so the delivery is admitted — or refused — before any receipt is written.
          admissions: this.requireGate(),
          ...(useLedger ? { deliveries: this.deliveries as InboundDeliveryRepository } : {}),
          intake: this.gateway,
        },
        {
          sessionId: session.sessionId,
          receivedAt: this.clock.now(),
          event: { clientMessageId: request.clientMessageId, text: request.text },
        },
      );
    } catch (error) {
      // Intake admits a message only from the content decision recorded for this conversation
      // and delivery. A ledger fault is retryable and a delivery with no such decision is
      // refused; neither is an acceptance, and neither stores anything.
      if (error instanceof ChatIntakeUnavailableError) {
        throw new HttpException(
          { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
          503,
        );
      }
      if (error instanceof ChatIntakeNotAdmittedError) {
        throw new HttpException(
          { code: 'intake_not_committed', detail: 'Type your message again to send it.' },
          409,
        );
      }
      throw error;
    }

    if (outcome.kind === 'unknown_session') throw unauthorized();
    if (outcome.kind === 'rejected') {
      throw new HttpException({ code: outcome.code, detail: outcome.detail }, 400);
    }
    if (outcome.kind === 'duplicate') {
      return {
        outcome: 'duplicate',
        messageId: outcome.messageId,
        firstReceivedAt: outcome.firstReceivedAt,
      };
    }
    if (outcome.reply) {
      // The transcript is the delivery for web chat; the transport records the send so a
      // retry cannot post the same reply twice. Publication is gated under the current
      // revision: a withheld reply is replaced by a separately authorized fixed fallback,
      // and the accepted message keeps its operation status.
      const published = await this.publishReply(session, outcome.reply);
      if (published !== null) {
        const sent = await sendChatReply({
          message: published,
          transport: this.transport,
          ledger: this.replies,
          sentAt: this.clock.now(),
          // The exact recipient, content and claim fields are decided and claimed under this
          // conversation's scope before the transport runs, so this helper carries its own
          // authority. Without the claim guard there is no reply to deliver.
          guard: this.requireClaimGuard(),
          scope: {
            companyId: session.companyId,
            channel: 'web_chat' as const,
            endpointRef: session.sessionId,
          },
        });
        if (sent.kind === 'guard_unavailable') {
          // The reply was not decided, so it was not delivered: a retryable service failure,
          // never an acknowledgement of the reply.
          throw new HttpException(
            { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
            503,
          );
        }
      }
    }
    return { outcome: 'accepted', messageId: outcome.messageId };
  }

  /**
   * Durable block for a scoped submission the untrusted shape refused.
   *
   * The scope is the authenticated session and the case already stored on it. A body field
   * that names a case or an actor is never consulted, and the reference the decision is
   * identified by is an opaque one the route supplies rather than anything read from the
   * rejected body.
   */
  private async refuse(
    session: ChatSession,
    reason: 'invalid_request_shape',
    ref: { readonly clientMessageId?: string; readonly submissionRef?: string } = {},
  ): Promise<void> {
    const gate = this.requireGate();
    const recorded = await gate.refuseInbound({
      companyId: session.companyId,
      sessionId: session.sessionId,
      ...(ref.clientMessageId === undefined ? {} : { clientMessageId: ref.clientMessageId }),
      ...(ref.submissionRef === undefined ? {} : { submissionRef: ref.submissionRef }),
      reason,
      receivedAt: this.clock.now(),
      ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
    });
    if (recorded === 'unavailable') {
      throw new HttpException(
        { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
        503,
      );
    }
  }

  /** `submitVerification`: verify this customer for one scoped case action. */
  @Post('verification')
  @HttpCode(200)
  async submitVerification(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<VerificationResponse> {
    // The session is authenticated before the body is read, so a malformed submission with no
    // session is refused as unauthenticated and never reaches a content decision.
    let session: ChatSession;
    try {
      session = await this.requireSession(sessionId);
    } catch (error) {
      // Missing or invalid auth is an HttpException and keeps its 401. A native read failure in
      // the session store is not an auth verdict: report the same fixed retryable outage as a
      // gateway fault instead of a 500.
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
        503,
      );
    }
    const request = await this.parseScopedBody('verification', verificationRequestSchema, body, session);
    const now = this.clock.now();

    let result;
    try {
      result = await this.gateway.verify({
        ...request,
        session,
        now,
      });
    } catch (error) {
      // Starting a verification or settling a submitted code can fail on the provider or on the
      // tenant's verification settings. That is the same retryable outage the message path
      // reports: a fixed 503 body, never a "not available" verdict the customer could mistake
      // for a decision about their code. Any other error still propagates unchanged.
      if (error instanceof ChatIntakeUnavailableError) {
        throw new HttpException(
          { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
          503,
        );
      }
      throw error;
    }

    return {
      outcome: result.outcome,
      detail: result.detail,
      verification: result.verification ? toVerificationSummary(result.verification, now) : null,
      attemptsUsed: result.attemptsUsed,
      attemptsLimit: result.attemptsLimit,
      expiresAt: result.expiresAt,
    };
  }

  /** `confirmAction`: bind the customer's confirmation to the exact confirmed parameters. */
  @Post('confirmation')
  @HttpCode(200)
  async confirmAction(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<ConfirmationResponse> {
    // Authenticate first: a malformed confirmation without a live session is a 401, not a
    // case-scoped decision.
    const session = await this.requireSession(sessionId);
    const request = await this.parseScopedBody('confirmation', confirmationRequestSchema, body, session);

    try {
      return await this.gateway.confirm({
        session,
        caseId: request.caseId,
        proposalId: request.proposalId,
        parametersDigest: request.parametersDigest,
        now: this.clock.now(),
      });
    } catch (error) {
      // A confirmation persists the link to the exact parameters before it dispatches, so an
      // unavailable guard is the same retryable failure the ordinary message path reports — the
      // same status and the same fixed body — and never a confirmation the customer was told had
      // been taken. A retry resumes the work the first attempt committed.
      if (error instanceof ChatIntakeUnavailableError) {
        throw new HttpException(
          { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
          503,
        );
      }
      throw error;
    }
  }

  /**
   * Read an authenticated route's body, and audit a malformed one against this session.
   *
   * The body is the untrusted part of the request: a shape it fails is refused for the session
   * the header authenticated and the case already stored on that session — never for a case, a
   * tenant or an actor the body names — and nothing from the rejected body is recorded. The
   * refusal is durable before the customer is told the request was malformed, so an
   * unrecordable refusal is a retryable 503 rather than a decision that left no trace.
   */
  private async parseScopedBody<T>(
    route: 'verification' | 'confirmation',
    schema: SchemaLike<T>,
    body: unknown,
    session: ChatSession,
  ): Promise<T> {
    const parsed = schema.safeParse(body ?? {});
    if (parsed.success) return parsed.data;
    await this.refuse(session, 'invalid_request_shape', {
      submissionRef: malformedSubmissionRef(route),
    });
    throw new HttpException(
      { code: 'invalid_request_shape', detail: 'Check the request and try again.' },
      400,
    );
  }

  private async requireSession(sessionId: string | undefined): Promise<ChatSession> {
    if (!isChatSessionId(sessionId)) throw unauthorized();
    const session = await this.sessions.find(sessionId);
    if (!session) throw unauthorized();
    return session;
  }

  /**
   * The content gate every authenticated route depends on.
   *
   * The module refuses to compose a normal or development web chat without it, so this is the
   * defence for a controller built by hand: an absent gate is a retryable service failure, not
   * permission to admit, publish or render content unchecked.
   */
  private requireGate(): WebContentGate {
    const gate = this.gate;
    if (gate === null) {
      throw new HttpException(
        { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
        503,
      );
    }
    return gate;
  }

  /** The claim guard a reply needs before any transport call. Absent means nothing is sent. */
  private requireClaimGuard(): ChannelContentGuard {
    const guard = this.claimGuard;
    if (guard === null) {
      throw new HttpException(
        { code: 'chat_unavailable', detail: 'Chat is unavailable right now. Try again shortly.' },
        503,
      );
    }
    return guard;
  }

  private async conversationResponse(session: ChatSession): Promise<ChatSessionResponse> {
    const now = this.clock.now();
    const state = await this.gateway.load({ session, now });

    if (state.kind === 'no_case') {
      return { session: sessionView(session), view: null, lockedCase: null, transcript: [] };
    }

    const retryVerification =
      'retryVerification' in state && state.retryVerification
        ? {
            caseId: state.retryVerification.caseId,
            action: state.retryVerification.action,
            submissionId: state.retryVerification.submissionId,
            requestNewCode: false as const,
          }
        : undefined;

    if (state.kind === 'locked') {
      return {
        session: sessionView(session),
        view: null,
        lockedCase: {
          caseId: state.caseId,
          workflow: state.workflow,
          scope: {
            resourceType: state.scope.resourceType as 'booking',
            resourceSuffix: state.scope.resourceSuffix,
            actions: [...state.scope.actions],
          },
          detail: state.detail,
          ...(state.canRequestNewCode ? { canRequestNewCode: true } : {}),
        },
        transcript: [],
        ...(retryVerification ? { retryVerification } : {}),
      };
    }
    const materialized = await this.materialize(
      session,
      deriveCustomerChatView(state.snapshot, { now, options: state.options }),
      toChatTranscript(state.snapshot.messages ?? []),
      now,
    );
    const panel = this.coordination === undefined
      ? {}
      : {
          coordination: await this.coordination.view(
            await this.coordination.resolve({
              session,
              caseId: state.snapshot.case.caseId,
              permission: 'read',
              now,
            }),
          ),
        };
    return {
      session: sessionView(session),
      view: materialized.view,
      lockedCase: null,
      transcript: [...materialized.transcript],
      ...(retryVerification ? { retryVerification } : {}),
      ...panel,
    };
  }

  /**
   * Re-check every value that is about to be shown, under the current revision.
   *
   * A stored message, a next-step summary, an option label or an operation detail was written
   * under the revision that was active then. It confers no authority now, so each field is
   * reviewed at materialization: the safe projection is shown, a refusal becomes a bounded
   * status, and the rest of the conversation still renders. An unavailable ledger hides the
   * affected fields rather than serving unchecked content.
   */
  private async materialize(
    session: ChatSession,
    view: CustomerChatView,
    transcript: readonly ChatMessageView[],
    now: string,
  ): Promise<{ readonly view: CustomerChatView; readonly transcript: readonly ChatMessageView[] }> {
    // A conversation with content is only rendered under the gate. Without it the fields
    // would be served as stored, so the read fails closed instead.
    const gate = this.requireGate();

    const review = async (
      fieldKey: string,
      text: string,
      direction: 'inbound' | 'outbound',
    ): Promise<string> => {
      const verdict = await gate.reviewMaterialized({
        companyId: session.companyId,
        sessionId: session.sessionId,
        fieldKey,
        text,
        direction,
        at: now,
        ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
      });
      return verdict.kind === 'keep' ? verdict.text : WITHHELD_FIELD;
    };

    const guardedTranscript: ChatMessageView[] = [];
    for (const message of transcript) {
      const verdict = await gate.reviewMaterialized({
        companyId: session.companyId,
        sessionId: session.sessionId,
        fieldKey: `transcript:${message.messageId}`,
        text: message.text,
        direction: message.role === 'customer' ? 'inbound' : 'outbound',
        at: now,
        ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
      });
      guardedTranscript.push({
        ...message,
        text:
          verdict.kind === 'keep'
            ? verdict.text
            : verdict.kind === 'withhold'
              ? WITHHELD_MESSAGE
              : WITHHELD_MESSAGE,
      });
    }

    const guardedOptions = [];
    for (const option of view.action.options) {
      guardedOptions.push({
        ...option,
        label: await review(`option:${option.optionId}`, option.label, 'outbound'),
      });
    }
    const guardedDetails = [];
    for (const [index, detail] of view.action.details.entries()) {
      guardedDetails.push({
        label: await review(`detail-label:${index}`, detail.label, 'outbound'),
        value: await review(`detail-value:${index}`, detail.value, 'outbound'),
      });
    }

    return {
      transcript: guardedTranscript,
      view: {
        ...view,
        requestSummary: await review('view:requestSummary', view.requestSummary, 'outbound'),
        action: {
          ...view.action,
          note: await review('view:action:note', view.action.note, 'outbound'),
          options: guardedOptions,
          details: guardedDetails,
          // `statusDetail` and `externalReference` are typed codes and the operation's own
          // evidence; both stay in the restricted record and are shown unchanged so a
          // withheld reply never hides whether a booking actually completed.
          operation: view.action.operation,
        },
        resume: {
          ...view.resume,
          summary: await review('view:resume:summary', view.resume.summary, 'outbound'),
        },
      },
    };
  }

  /**
   * Decide whether a reply may be published, and with what text.
   *
   * A refused reply is never published: the accepted inbound message and its operation
   * status are untouched, so a completed booking survives a blocked readback going out. What
   * the customer sees instead is a fixed, content-only fallback that carries its own derived
   * message id and its own decision under the current revision — it is not the refused reply
   * with substituted text, and it makes no resolution claim.
   */
  private async publishReply(
    session: ChatSession,
    reply: OutboundMessage,
  ): Promise<OutboundMessage | null> {
    const gate = this.gate;
    // No gate means no publication decision, and an undecided reply is never published. The
    // accepted message and its operation status stand; only the reply is withheld.
    if (gate === null) return null;
    // The workflow's reply is published only to the conversation this session verified, so a
    // reply for another tenant or another recipient never reaches a decision or the transport.
    if (!addressedToSession(session, reply)) return null;
    const verdict = await gate.publishReply({
      companyId: session.companyId,
      sessionId: session.sessionId,
      messageId: reply.messageId,
      text: reply.content.text,
      // The reply is one candidate with its claim: the shared projection names every value it
      // delivers, so the decision and its stored values cover the whole reply.
      projectionFields: outboundProjectionFields(reply),
      to: { channel: 'web_chat', address: session.address },
      createdAt: reply.createdAt,
      ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
    });
    if (verdict.kind === 'publish') {
      // Only the checked body and the stored claim are published. A projection the decision
      // did not store refuses the reply rather than sending the workflow's own copy.
      const projected = projectedReply(reply, verdict.text, verdict.values);
      if (projected !== null) return projected;
      return this.publishFallback(session, reply);
    }
    if (verdict.kind === 'unavailable') return null;
    return this.publishFallback(session, reply);
  }

  /**
   * Publish the fixed fallback as a separate, exactly authorized message.
   *
   * The fallback text is a code constant with no personal data and no claim about the
   * booking, so it cannot recursively generate another fallback: if its own decision does not
   * allow it, nothing is published and the customer keeps the operation status they already
   * have. It is decided on its own — its own message id, its own projection, its own claim —
   * and never inherits the refused reply's authorization.
   */
  private async publishFallback(
    session: ChatSession,
    reply: OutboundMessage,
  ): Promise<OutboundMessage | null> {
    const gate = this.gate;
    if (gate === null) return null;
    // The fallback is derived from the reply and keeps its company and recipient, so the same
    // session-scope check guards what the transport would be handed.
    if (!addressedToSession(session, reply)) return null;
    const fallback: OutboundMessage = {
      ...reply,
      messageId: deterministicUuid(`web-chat-fallback:${reply.messageId}`),
      content: { kind: 'text', text: WITHHELD_REPLY },
      resolutionClaim: { kind: 'next_step', summary: WITHHELD_REPLY },
    };
    const verdict = await gate.publishReply({
      companyId: session.companyId,
      sessionId: session.sessionId,
      messageId: fallback.messageId,
      text: fallback.content.text,
      projectionFields: outboundProjectionFields(fallback),
      to: { channel: 'web_chat', address: session.address },
      createdAt: reply.createdAt,
      ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
    });
    if (verdict.kind !== 'publish') return null;
    return projectedReply(fallback, verdict.text, verdict.values);
  }
}

/** Named so J can assert the controller implements every endpoint of the shared interface. */
export type WebChatControllerSurface = WebChatApi;
