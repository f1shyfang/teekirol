import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';

import { ApprovalService } from './approval.service.js';
import { mapConsumptionOutcome, mapDecisionOutcome, mapRequestOutcome, type HttpOutcome } from './http-mapping.js';
import type { OperatorSession, OperatorSessionResolver } from './ports.js';
import { OPERATOR_SESSION_RESOLVER } from './tokens.js';

/**
 * Operator routes for approvals.
 *
 * The controller is a thin translation layer: it resolves the operator's session, calls
 * one use case, and maps the outcome to an HTTP status. It never reads a company from
 * the request body — the company comes from the authenticated session — and it never
 * decides anything itself.
 *
 * These routes are registered only by `ApprovalsModule.forRoot(...)`, so the integration
 * owner decides when they become reachable.
 */

interface IngressRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string;
  readonly url: string;
}

function now(): string {
  return new Date().toISOString();
}

function fail(outcome: HttpOutcome): never {
  switch (outcome.status) {
    case 401:
      throw new UnauthorizedException(outcome.body);
    case 403:
      throw new ForbiddenException(outcome.body);
    case 404:
      throw new NotFoundException(outcome.body);
    case 409:
      throw new ConflictException(outcome.body);
    default:
      throw new BadRequestException(outcome.body);
  }
}

@Controller('approvals')
export class ApprovalsController {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(OPERATOR_SESSION_RESOLVER) private readonly sessions: OperatorSessionResolver,
  ) {}

  /** Approvals waiting for the signed-in operator's role. */
  @Get('pending')
  async listPending(@Req() request: IngressRequest): Promise<Record<string, unknown>> {
    const session = await this.requireSession(request);
    const pending = await this.approvals.listPending(session.actor.companyId, now());
    return {
      pending: pending.filter(
        (view) => session.role === 'policy_admin' || view.approverRole === session.role,
      ),
    };
  }

  /** Request approval for the case's confirmed proposal. */
  @Post('requests')
  @HttpCode(202)
  async requestApproval(
    @Req() request: IngressRequest,
    @Body() body: { readonly caseId?: unknown },
  ): Promise<Record<string, unknown>> {
    const session = await this.requireSession(request);
    if (typeof body?.caseId !== 'string' || body.caseId.length === 0) {
      throw new BadRequestException({ detail: 'caseId is required' });
    }

    const outcome = await this.approvals.requestApproval({
      companyId: session.actor.companyId,
      caseId: body.caseId,
      now: now(),
      requestedBy: { kind: 'operator', actorId: session.actor.actorId },
    });
    const mapped = mapRequestOutcome(outcome);
    if (mapped.status >= 300) fail(mapped);
    return mapped.body;
  }

  @Get(':approvalId')
  async get(@Req() request: IngressRequest, @Param('approvalId') approvalId: string): Promise<Record<string, unknown>> {
    const session = await this.requireSession(request);
    const approval = await this.approvals.getApproval(session.actor.companyId, approvalId);
    if (approval === null) throw new NotFoundException({ detail: 'no approval with that id is available' });
    return { approval };
  }

  @Post(':approvalId/approve')
  @HttpCode(200)
  async approve(
    @Req() request: IngressRequest,
    @Param('approvalId') approvalId: string,
    @Body() body: { readonly note?: unknown },
  ): Promise<Record<string, unknown>> {
    return this.decide(request, approvalId, 'approve', body);
  }

  @Post(':approvalId/reject')
  @HttpCode(200)
  async reject(
    @Req() request: IngressRequest,
    @Param('approvalId') approvalId: string,
    @Body() body: { readonly note?: unknown },
  ): Promise<Record<string, unknown>> {
    return this.decide(request, approvalId, 'reject', body);
  }

  /**
   * Consumption check for the execution layer. Callers inside the process should use
   * `ApprovalService.checkConsumption` directly; this route exists so a dispatch
   * decision can be inspected during development and acceptance runs.
   */
  @Post(':approvalId/consumption-check')
  @HttpCode(200)
  async consumptionCheck(
    @Req() request: IngressRequest,
    @Param('approvalId') approvalId: string,
  ): Promise<Record<string, unknown>> {
    const session = await this.requireSession(request);
    const outcome = await this.approvals.checkConsumption({
      companyId: session.actor.companyId,
      approvalId,
      now: now(),
    });
    const mapped = mapConsumptionOutcome(outcome);
    if (mapped.status >= 300) fail(mapped);
    return mapped.body;
  }

  private async decide(
    request: IngressRequest,
    approvalId: string,
    outcome: 'approve' | 'reject',
    body: { readonly note?: unknown },
  ): Promise<Record<string, unknown>> {
    const session = await this.requireSession(request);
    const note = typeof body?.note === 'string' ? body.note : undefined;

    const decided = await this.approvals.decide({
      companyId: session.actor.companyId,
      approvalId,
      session,
      outcome,
      ...(note === undefined ? {} : { note }),
      now: now(),
    });

    const mapped = mapDecisionOutcome(decided);
    if (mapped.status >= 300) fail(mapped);
    return mapped.body;
  }

  private async requireSession(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.sessions.resolve({
      headers: request.headers,
      method: request.method,
      path: request.url,
    });
    if (session === null) {
      throw new UnauthorizedException({
        detail: 'operator authentication is required; no session resolver is configured or the session is invalid',
      });
    }
    return session;
  }
}
