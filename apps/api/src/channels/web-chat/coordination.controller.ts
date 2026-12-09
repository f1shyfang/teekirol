import { Body, Controller, Get, Header, Headers, HttpCode, HttpException, Inject, Post } from '@nestjs/common';
import {
  CHAT_SESSION_HEADER,
  WEB_CHAT_BASE_PATH,
  coordinationCancelRequestSchema,
  coordinationConsentRequestSchema,
  coordinationDeclineRequestSchema,
  coordinationInquiryRequestSchema,
  isChatSessionId,
  type ChatSession,
  type ChatSessionStore,
  type CoordinationResponse,
  type CoordinationStatusResponse,
} from '@teekirol/integrations';

import {
  COORDINATION_CLOCK,
  COORDINATION_CUSTOMER_PORT,
  COORDINATION_SERVICE,
  COORDINATION_SESSION_STORE,
  type CoordinationCustomerPort,
} from '../../coordination/ports.js';
import type { CoordinationService } from '../../coordination/service.js';

/**
 * The outreach inquiry endpoints on the customer channel.
 *
 * Five things are always true here, and none of them is read from the request:
 *
 * - the browser is a chat session the API issued (`x-teekirol-chat-session`), resolved
 *   server-side; a missing or unknown session is a 401;
 * - the company is the configured company;
 * - the case, the actor and the verification come from the chat gateway's own
 *   resume/authorise path, and a body that names another case is refused rather than
 *   widened to it;
 * - the session is represented in stored records only by a one-way binding;
 * - an unverified session can read nothing and decide nothing.
 *
 * The routes sit on the existing channel path so the Remix route, its forms and its session
 * cookie are unchanged.
 */
interface SchemaLike<T> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: readonly { readonly path: readonly (string | number)[]; readonly message: string }[];
        };
      };
}

function parseBody<T>(schema: SchemaLike<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpException(
      {
        code: 'invalid_request',
        detail: 'Check the request and try again.',
        issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`),
      },
      400,
    );
  }
  return parsed.data;
}

@Controller(WEB_CHAT_BASE_PATH)
export class WebChatCoordinationController {
  constructor(
    @Inject(COORDINATION_SESSION_STORE) private readonly sessions: ChatSessionStore,
    @Inject(COORDINATION_CLOCK) private readonly clock: { now(): string },
    @Inject(COORDINATION_SERVICE) private readonly service: CoordinationService,
    @Inject(COORDINATION_CUSTOMER_PORT) private readonly customer: CoordinationCustomerPort,
  ) {}

  /** `GET coordination`: the panel, including a state the customer sees after reconnecting. */
  @Get('coordination')
  @Header('Cache-Control', 'no-store')
  async status(
    @Headers(CHAT_SESSION_HEADER) sessionId?: string,
  ): Promise<CoordinationStatusResponse> {
    this.requireConfigured();
    const session = await this.requireSession(sessionId);
    const context = await this.resolve(session, 'read');
    return { coordination: await this.service.view(context) };
  }

  @Post('coordination/inquiry')
  @HttpCode(200)
  async startInquiry(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<CoordinationResponse> {
    this.requireConfigured();
    const request = parseBody(coordinationInquiryRequestSchema, body);
    const session = await this.requireSession(sessionId);
    const context = await this.resolve(session, 'write', request.caseId);
    const result = await this.service.propose(context, request.requestId);
    return { outcome: result.outcome, detail: result.detail, coordination: result.view };
  }

  @Post('coordination/consent')
  @HttpCode(200)
  async consent(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<CoordinationResponse> {
    this.requireConfigured();
    const request = parseBody(coordinationConsentRequestSchema, body);
    const session = await this.requireSession(sessionId);
    const context = await this.resolve(session, 'write', request.caseId);
    const result = await this.service.consent(context, {
      proposalId: request.proposalId,
      consentDigest: request.consentDigest,
    });
    return { outcome: result.outcome, detail: result.detail, coordination: result.view };
  }

  @Post('coordination/decline')
  @HttpCode(200)
  async decline(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<CoordinationResponse> {
    this.requireConfigured();
    const request = parseBody(coordinationDeclineRequestSchema, body);
    const session = await this.requireSession(sessionId);
    const context = await this.resolve(session, 'write', request.caseId);
    const result = await this.service.decline(context, request.proposalId);
    return { outcome: result.outcome, detail: result.detail, coordination: result.view };
  }

  @Post('coordination/cancel')
  @HttpCode(200)
  async cancel(
    @Headers(CHAT_SESSION_HEADER) sessionId: string | undefined,
    @Body() body: unknown,
  ): Promise<CoordinationResponse> {
    this.requireConfigured();
    const request = parseBody(coordinationCancelRequestSchema, body);
    const session = await this.requireSession(sessionId);
    const context = await this.resolve(session, 'write', request.caseId);
    // The rendered control names the inquiry it was shown for, so a page left open across a
    // later inquiry cannot cancel that one.
    const result = await this.service.cancel(context, request.proposalId);
    return { outcome: result.outcome, detail: result.detail, coordination: result.view };
  }

  /**
   * Resolve the verified case context.
   *
   * The requested case is only a cross-check: the gateway derives the case the session is
   * bound to, and a body that names a different one is refused instead of trusted.
   */
  private async resolve(
    session: ChatSession,
    permission: 'read' | 'write',
    requestedCaseId?: string,
  ): Promise<NonNullable<Awaited<ReturnType<CoordinationCustomerPort['resolve']>>>> {
    const caseId = requestedCaseId ?? session.caseId;
    if (caseId === undefined) throw notVerified();
    const context = await this.customer.resolve({
      session,
      caseId,
      permission,
      now: this.clock.now(),
    });
    if (context === null) throw notVerified();
    if (requestedCaseId !== undefined && requestedCaseId !== context.caseId) throw notVerified();
    return context;
  }

  private async requireSession(sessionId: string | undefined): Promise<ChatSession> {
    if (!isChatSessionId(sessionId)) throw unknownSession();
    const session = await this.sessions.find(sessionId);
    if (!session) throw unknownSession();
    return session;
  }

  private requireConfigured(): void {
    if (!this.service.configured) {
      throw new HttpException(
        { code: 'not_available', detail: 'This feature is not available on this deployment.' },
        404,
      );
    }
  }
}

function unknownSession(): HttpException {
  return new HttpException(
    { code: 'unknown_session', detail: 'That conversation has expired. Start a new chat.' },
    401,
  );
}

function notVerified(): HttpException {
  return new HttpException(
    {
      code: 'verification_required',
      detail: 'Confirm it is you before asking about a merchant.',
    },
    403,
  );
}
