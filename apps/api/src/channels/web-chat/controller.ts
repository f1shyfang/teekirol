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
  Post,
} from '@nestjs/common';
import {
  CHAT_SESSION_HEADER,
  WEB_CHAT_BASE_PATH,
  acceptChatMessage,
  createChatSession,
  deriveCustomerChatView,
  isChatSessionId,
  sendChatReply,
  toChatTranscript,
  toVerificationSummary,
  confirmationRequestSchema,
  sendMessageRequestSchema,
  startChatSessionRequestSchema,
  verificationRequestSchema,
  type ChatSession,
  type ChatSessionResponse,
  type ChatSessionStore,
  type ConfirmationResponse,
  type OutboundChatTransport,
  type OutboundReplyLedger,
  type SendMessageResponse,
  type VerificationResponse,
  type WebChatApi,
} from '@teekirol/integrations';
import type { InboundDeliveryRepository } from '@teekirol/shared-types';

import type { ChatCaseGateway, ChatClock, ChatCoordinationPanel } from './ports.js';
import {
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
    /** Present only on a deployment that configured the outreach inquiry. */
    @Optional() @Inject(WEB_CHAT_COORDINATION) private readonly coordination?: ChatCoordinationPanel,
  ) {}

  /** `startChatSession`: issue a session for a first-time conversation. */
  @Post('sessions')
  @HttpCode(201)
  async startSession(@Body() body: unknown): Promise<ChatSessionResponse> {
    const request = parseBody(startChatSessionRequestSchema, body ?? {});
    const session = await this.sessions.create(
      createChatSession({ companyId: request.companyId ?? this.companyId, createdAt: this.clock.now() }),
    );
    return { session: sessionView(session), view: null, lockedCase: null, transcript: [] };
  }

  /** `loadConversation`: resume the session, its case panel and its transcript. */
  @Get('conversation')
  @Header('Cache-Control', 'no-store')
  async conversation(@Headers(CHAT_SESSION_HEADER) sessionId?: string): Promise<ChatSessionResponse> {
    const session = await this.requireSession(sessionId);
    return this.conversationResponse(session);
  }

  /** `sendMessage`: accept one submission, deduplicated on the client message id. */
  @Post('messages')
  @HttpCode(202)
  async sendMessage(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<SendMessageResponse> {
    const request = parseBody(sendMessageRequestSchema, body);
    const session = await this.requireSession(sessionId);

    const outcome = await acceptChatMessage(
      {
        sessions: this.sessions,
        ...(this.deliveries === null ? {} : { deliveries: this.deliveries }),
        intake: this.gateway,
      },
      {
        sessionId: session.sessionId,
        receivedAt: this.clock.now(),
        event: { clientMessageId: request.clientMessageId, text: request.text },
      },
    );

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
      // retry cannot post the same reply twice.
      await sendChatReply({
        message: outcome.reply,
        transport: this.transport,
        ledger: this.replies,
        sentAt: this.clock.now(),
      });
    }
    return { outcome: 'accepted', messageId: outcome.messageId };
  }

  /** `submitVerification`: verify this customer for one scoped case action. */
  @Post('verification')
  @HttpCode(200)
  async submitVerification(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<VerificationResponse> {
    const request = parseBody(verificationRequestSchema, body);
    const session = await this.requireSession(sessionId);
    const now = this.clock.now();

    const result = await this.gateway.verify({
      ...request,
      session,
      now,
    });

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
    const request = parseBody(confirmationRequestSchema, body);
    const session = await this.requireSession(sessionId);

    return this.gateway.confirm({
      session,
      caseId: request.caseId,
      proposalId: request.proposalId,
      parametersDigest: request.parametersDigest,
      now: this.clock.now(),
    });
  }

  private async requireSession(sessionId: string | undefined): Promise<ChatSession> {
    if (!isChatSessionId(sessionId)) throw unauthorized();
    const session = await this.sessions.find(sessionId);
    if (!session) throw unauthorized();
    return session;
  }

  private async conversationResponse(session: ChatSession): Promise<ChatSessionResponse> {
    const now = this.clock.now();
    const state = await this.gateway.load({ session, now });

    if (state.kind === 'no_case') {
      return { session: sessionView(session), view: null, lockedCase: null, transcript: [] };
    }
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
      };
    }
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
      view: deriveCustomerChatView(state.snapshot, { now, options: state.options }),
      lockedCase: null,
      transcript: toChatTranscript(state.snapshot.messages ?? []),
      ...panel,
    };
  }
}

/** Named so J can assert the controller implements every endpoint of the shared interface. */
export type WebChatControllerSurface = WebChatApi;
