import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';

import type { OperatorPrincipal } from '../../handoffs/domain/operator.js';
import type { ApiEnvelope } from '../../handoffs/http/wire.js';
import { unwrap } from '../../handoffs/http/wire.js';
import { Operator, OperatorSessionGuard } from '../../handoffs/http/operator-session.js';
import { AnalyticsOperatorService } from './analytics-operator.service.js';
import type { ReviewReceiptRecord } from './read-models.js';
import type { OverviewView, ProposalView, ReadinessView, SubjectView } from './views.js';
import {
  parseOverviewQuery,
  readAssessmentCorrection,
  readAssessmentDisposition,
  readAssessmentId,
  readAssessmentTarget,
  readEvidenceGeneration,
  readHoldDispositionKind,
  readHoldRevision,
  readObject,
  readProposalDecision,
  readProposalEdits,
  readProposalEvidenceRevision,
  readPublication,
  readReason,
  readRequestKey,
  readRevision,
  readTopicOverride,
} from './wire.js';

/**
 * Coach analytics for one company.
 *
 * Every route is behind the existing operator session guard, and every handler then asks
 * the use-case layer for the grant that route needs. The company is the session's: no
 * route, query or body field can widen it, and no body field names the actor, a role or the
 * cases an aggregate embeds.
 *
 * Registration is deliberately not part of this file. The handlers are mounted by the
 * fixture composition behind an off-by-default option, so a deployment without that option
 * has no analytics route at all rather than an empty one.
 */
@Controller('analytics')
@UseGuards(OperatorSessionGuard)
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsOperatorService) {}

  /** Ready, stale or paused at the current watermark. */
  @Get('readiness')
  async readiness(@Operator() principal: OperatorPrincipal): Promise<ApiEnvelope<ReadinessView>> {
    return unwrap(await this.analytics.readiness(principal));
  }

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  async overview(
    @Operator() principal: OperatorPrincipal,
    @Query() query: Readonly<Record<string, unknown>>,
  ): Promise<ApiEnvelope<OverviewView>> {
    const { interval, page } = parseOverviewQuery(query);
    return unwrap(await this.analytics.overview(principal, interval, page));
  }

  @Get('cases/:caseId')
  @Header('Cache-Control', 'no-store')
  async caseDetail(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
  ): Promise<ApiEnvelope<SubjectView>> {
    return unwrap(await this.analytics.caseDetail(principal, caseId));
  }

  /** Provisional detail: a separate grant, and it names the messages it covers. */
  @Get('provisional/:messageId')
  @Header('Cache-Control', 'no-store')
  async provisionalDetail(
    @Operator() principal: OperatorPrincipal,
    @Param('messageId') messageId: string,
  ): Promise<ApiEnvelope<SubjectView>> {
    return unwrap(await this.analytics.provisionalDetail(principal, messageId));
  }

  @Get('proposals/:proposalId')
  @Header('Cache-Control', 'no-store')
  async proposal(
    @Operator() principal: OperatorPrincipal,
    @Param('proposalId') proposalId: string,
  ): Promise<ApiEnvelope<ProposalView>> {
    return unwrap(await this.analytics.proposal(principal, proposalId));
  }

  /** QA adjudication of exactly one assessment revision. */
  @Post('cases/:caseId/assessment-reviews')
  @HttpCode(200)
  async reviewAssessment(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    const disposition = readAssessmentDisposition(request);
    const command = {
      assessmentId: readAssessmentId(request),
      revision: readHoldRevision(request),
      evidenceGeneration: readEvidenceGeneration(request),
      requestKey: readRequestKey(request),
      disposition,
      ...readAssessmentTarget(request, disposition),
      ...readAssessmentCorrection(request, disposition),
      reason: readReason(request),
    };
    return unwrap(await this.analytics.reviewAssessment(principal, caseId, command));
  }

  /** Taxonomy adjudication: an override that keeps the prior assignment. */
  @Post('cases/:caseId/topic-overrides')
  @HttpCode(200)
  async overrideTopic(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    const override = readTopicOverride(request);
    const command = {
      revision: readRevision(request),
      evidenceGeneration: readEvidenceGeneration(request),
      requestKey: readRequestKey(request),
      ...override,
      reason: readReason(request),
    };
    return unwrap(await this.analytics.overrideTopic(principal, caseId, command));
  }

  /** Coaching review of exactly one proposal revision. A decision only; nothing executes. */
  @Post('proposals/:proposalId/revisions')
  @HttpCode(200)
  async reviseProposal(
    @Operator() principal: OperatorPrincipal,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    return unwrap(await this.analytics.reviseProposal(principal, proposalId, {
      revision: readRevision(request),
      evidenceGeneration: readEvidenceGeneration(request),
      requestKey: readRequestKey(request),
      ...readProposalEdits(request),
    }));
  }

  @Post('proposals/:proposalId/reviews')
  @HttpCode(200)
  async reviewProposal(
    @Operator() principal: OperatorPrincipal,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    const command = {
      revision: readRevision(request),
      evidenceGeneration: readEvidenceGeneration(request),
      requestKey: readRequestKey(request),
      decision: readProposalDecision(request),
      reason: readReason(request),
      ...(() => {
        const evidenceRevision = readProposalEvidenceRevision(request);
        return evidenceRevision === undefined ? {} : { evidenceRevision };
      })(),
    };
    return unwrap(await this.analytics.reviewProposal(principal, proposalId, command));
  }

  /** Billing evidence review: the disposition of one post-resolution hold. */
  @Post('cases/:caseId/holds/:holdId/dispositions')
  @HttpCode(200)
  async disposeHold(
    @Operator() principal: OperatorPrincipal,
    @Param('caseId') caseId: string,
    @Param('holdId') holdId: string,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    const command = {
      revision: readHoldRevision(request),
      evidenceGeneration: readEvidenceGeneration(request),
      requestKey: readRequestKey(request),
      kind: readHoldDispositionKind(request),
      reason: readReason(request),
    };
    return unwrap(await this.analytics.disposeHold(principal, caseId, holdId, command));
  }

  /** Rubric publication. A separate grant from taxonomy publication. */
  @Post('rubrics/publications')
  @HttpCode(200)
  async publishRubric(
    @Operator() principal: OperatorPrincipal,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    return unwrap(
      await this.analytics.publishDefinition(principal, 'rubric', {
        ...readPublication(request),
        requestKey: readRequestKey(request),
        reason: readReason(request),
      }),
    );
  }

  /** Taxonomy publication. */
  @Post('taxonomies/publications')
  @HttpCode(200)
  async publishTaxonomy(
    @Operator() principal: OperatorPrincipal,
    @Body() body: unknown,
  ): Promise<ApiEnvelope<ReviewReceiptRecord>> {
    const request = readObject(body);
    return unwrap(
      await this.analytics.publishDefinition(principal, 'taxonomy', {
        ...readPublication(request),
        requestKey: readRequestKey(request),
        reason: readReason(request),
      }),
    );
  }
}
