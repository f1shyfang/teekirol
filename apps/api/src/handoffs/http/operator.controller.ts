import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { handoffReasonSchema, type HandoffReason } from '@teekirol/shared-types';

import type { OperatorPrincipal } from '../domain/operator.js';
import type { CaseQueueView } from '../domain/queue.js';
import type { CaseDetailView, ApprovalView, OperationView } from '../domain/detail.js';
import type { CoordinationOperatorView, CoordinationReconciledView } from '../../coordination/ports.js';
import { HandoffIntakeService, type HandoffRequestOutcome } from '../handoff-intake.service.js';
import { OperatorCaseService, type CaseOwnershipState } from '../operator-case.service.js';
import { Operator, OperatorSessionGuard } from './operator-session.js';
import {
  badRequest,
  parseQueueQuery,
  readClaimVersion,
  readNote,
  readObject,
  readOptionalString,
  readString,
  unwrap,
  type ApiEnvelope,
} from './wire.js';

type QueryValue = string | readonly string[] | undefined;

/**
 * Operator console endpoints for one company.
 *
 * The company is always the authenticated session's company: no route, query or body
 * field can widen it. Every handler delegates to a framework-free use case and maps its
 * result to the shared error envelope.
 */
@Controller('operator/cases')
@UseGuards(OperatorSessionGuard)
export class OperatorCasesController {
  constructor(
    private readonly cases: OperatorCaseService,
    private readonly handoffs: HandoffIntakeService,
  ) {}

  @Get()
  async list(
    @Operator() principal: OperatorPrincipal,
    @Query() query: Readonly<Record<string, QueryValue>>,
  ): Promise<ApiEnvelope<CaseQueueView>> {
    return unwrap(await this.cases.listQueue(principal, parseQueueQuery(query)));
  }

  @Get(':caseId')
  async detail(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
  ): Promise<ApiEnvelope<CaseDetailView>> {
    return unwrap(await this.cases.getCase(principal, caseId));
  }

  @Post(':caseId/claim')
  @HttpCode(200)
  async claim(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<CaseOwnershipState>> {
    const expectedClaimVersion = readClaimVersion(readObject(body));
    return unwrap(await this.cases.claimCase(principal, caseId, { expectedClaimVersion }));
  }

  @Post(':caseId/release')
  @HttpCode(200)
  async release(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<CaseOwnershipState>> {
    const request = readObject(body);
    const expectedClaimVersion = readClaimVersion(request);
    const note = readNote(request);
    return unwrap(
      await this.cases.releaseCase(principal, caseId, {
        expectedClaimVersion,
        ...(note === undefined ? {} : { note }),
      }),
    );
  }

  @Post(':caseId/approvals/:approvalId/decision')
  @HttpCode(200)
  async decideApproval(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Param('approvalId') approvalId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ApprovalView>> {
    const request = readObject(body);
    const decision = request.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      badRequest('The approval decision is not valid.', 'decision must be approved or rejected.');
    }
    const parametersDigest = readString(request, 'parametersDigest', 80);
    const note = readNote(request);
    return unwrap(
      await this.cases.decideApproval(principal, caseId, approvalId, {
        decision,
        parametersDigest,
        ...(note === undefined ? {} : { note }),
      }),
    );
  }

  @Post(':caseId/operations/:operationId/reconcile')
  @HttpCode(200)
  async reconcile(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Param('operationId') operationId: string,
  ): Promise<ApiEnvelope<OperationView>> {
    return unwrap(await this.cases.reconcileOperation(principal, caseId, operationId));
  }

  @Post(':caseId/operations/:operationId/manual-outcome')
  @HttpCode(200)
  async manualOutcome(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Param('operationId') operationId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<OperationView>> {
    const request = readObject(body);
    const outcome = request.outcome;
    if (outcome !== 'confirmed' && outcome !== 'not_applied') {
      badRequest('The review outcome is not valid.', 'outcome must be confirmed or not_applied.');
    }
    const note = readString(request, 'note');
    const externalReference = readOptionalString(request, 'externalReference', 200);
    return unwrap(
      await this.cases.recordManualOutcome(principal, caseId, operationId, {
        outcome,
        note,
        ...(externalReference === undefined ? {} : { externalReference }),
      }),
    );
  }

  /**
   * Cancel the merchant inquiry.
   *
   * Serialised with dispatch: a cancellation stops future sends under the same claim that a
   * send would need, and a send that may already have left stays visible as a pending effect
   * rather than disappearing.
   */
  @Post(':caseId/coordination/cancel')
  @HttpCode(200)
  async cancelCoordination(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<CoordinationOperatorView>> {
    const request = readObject(body);
    const reason = readOptionalString(request, 'reason', 500);
    return unwrap(await this.cases.cancelCoordination(principal, caseId, reason ?? ''));
  }

  /**
   * Check this case's merchant send against the transport.
   *
   * `data` is the case's own updated inquiry view, flattened as every other action answers,
   * with `data.reconciliation` beside it naming the settlement the coordinator counted. The
   * console can then say what was settled rather than only what is left.
   */
  @Post(':caseId/coordination/reconcile')
  @HttpCode(200)
  async reconcileCoordination(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
  ): Promise<ApiEnvelope<CoordinationReconciledView>> {
    return unwrap(await this.cases.reconcileCoordination(principal, caseId));
  }

  /**
   * Re-open this case's held merchant inquiry.
   *
   * A deliberate operator act, serialised with dispatch: the coordinator moves the run under
   * the case lock only when nothing this case left may still be in flight, so a message that
   * might land is reconciled before any work re-opens. `data` is the case's updated inquiry
   * view, flattened as every other action answers.
   */
  @Post(':caseId/coordination/resume')
  @HttpCode(200)
  async resumeCoordination(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
  ): Promise<ApiEnvelope<CoordinationOperatorView>> {
    return unwrap(await this.cases.resumeCoordination(principal, caseId));
  }

  /**
   * Record a transfer a customer asked for in conversation, or a transfer the operator
   * initiates. The handoff stays `requested` until an operator takes the case.
   */
  @Post(':caseId/transfers')
  @HttpCode(202)
  async requestTransfer(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<HandoffRequestOutcome>> {
    const request = readObject(body);
    const reason = parseReason(readString(request, 'reason', 40));
    const nextStep = readOptionalString(request, 'nextStep');
    return unwrap(
      await this.handoffs.requestHandoff({
        companyId: principal.companyId,
        caseId,
        reason,
        requestedBy: { kind: 'operator', actorId: principal.actor.actorId },
        ...(nextStep === undefined ? {} : { nextStep }),
      }),
    );
  }
}

function parseReason(value: string): HandoffReason {
  const parsed = handoffReasonSchema.safeParse(value);
  if (!parsed.success) {
    badRequest('The transfer reason is not valid.', `reason must be one of ${handoffReasonSchema.options.join(', ')}.`);
  }
  return parsed.data;
}
