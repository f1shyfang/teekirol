import { Inject, Injectable } from '@nestjs/common';

import type { AnalyticsInterval, AnalyticsSubject } from '@teekirol/shared-types';

import {
  ANALYTICS_OPERATOR_PORT,
  type AnalyticsOperatorPort,
  type AssessmentReviewCommand,
  type HoldDispositionCommand,
  type OverviewPage,
  type ProposalReviewCommand,
  type PublicationCommand,
  type ReviewOutcome,
  type TopicOverrideCommand,
} from './ports.js';
import type { AnalyticsCapabilities, AnalyticsCapability } from './capabilities.js';
import {
  caseReadAuthorized,
  hasAnalyticsCapability,
  isScopedOperator,
  provisionalMessageIsGranted,
} from './capabilities.js';
import type { OperatorPrincipal } from '../../handoffs/domain/operator.js';
import type { ReviewReceiptRecord } from './read-models.js';
import type { OperatorResult } from '../../handoffs/domain/results.js';
import { conflict, fail, forbidden, notFound, ok } from '../../handoffs/domain/results.js';
import {
  analyticsViewer,
  readableCaseIds,
  toOverviewView,
  toProposalView,
  toReadinessView,
  toSubjectView,
  type OverviewView,
  type ProposalView,
  type ReadinessView,
  type SubjectView,
} from './views.js';

/**
 * The analytics use cases behind the operator routes.
 *
 * This layer owns authorization. It resolves the actor's explicit grants through the port,
 * checks the tenant and the case scope on every call, and only then builds a view, which
 * filters the case-scoped parts before they are serialized. A request body can widen none
 * of that: the actor is the session's, the company is the session's, and a body field it
 * does not declare is ignored.
 *
 * Failures from an injected port are caught and reported as `upstream_unavailable`, so a
 * read or review outage is never rendered as an empty report or a committed decision.
 */
@Injectable()
export class AnalyticsOperatorService {
  constructor(
    @Inject(ANALYTICS_OPERATOR_PORT) private readonly port: AnalyticsOperatorPort,
  ) {}

  async readiness(principal: OperatorPrincipal): Promise<OperatorResult<ReadinessView>> {
    const scope = await this.scope(principal, 'aggregate_read');
    if (!scope.ok) return scope;
    try {
      return ok(toReadinessView(await this.port.readiness({ companyId: principal.companyId })));
    } catch {
      return unavailable();
    }
  }

  async overview(
    principal: OperatorPrincipal,
    interval: AnalyticsInterval,
    page: OverviewPage,
  ): Promise<OperatorResult<OverviewView>> {
    const scope = await this.scope(principal, 'aggregate_read');
    if (!scope.ok) return scope;
    try {
      const record = await this.port.overview({ companyId: principal.companyId, interval, page });
      return ok(toOverviewView(analyticsViewer(principal, scope.value), record));
    } catch {
      return unavailable();
    }
  }

  /** One case's analytics. Case read authority is separate from, and required besides, any grant. */
  async caseDetail(principal: OperatorPrincipal, caseId: string): Promise<OperatorResult<SubjectView>> {
    const scope = await this.scope(principal);
    if (!scope.ok) return scope;
    if (!caseReadAuthorized(principal, caseId)) {
      return forbidden(
        'You do not have access to this case.',
        'Coach detail needs read authority over the case itself; an aggregate grant is not enough.',
      );
    }
    return this.subject(principal, scope.value, { kind: 'case', companyId: principal.companyId, caseId });
  }

  /**
   * One unclaimed message's analytics.
   *
   * This needs the provisional evidence grant *and* the grant naming this message. Without
   * both the message is refused before the port is asked, so an unlinked conversation cannot
   * be probed by id.
   */
  async provisionalDetail(
    principal: OperatorPrincipal,
    messageId: string,
  ): Promise<OperatorResult<SubjectView>> {
    const scope = await this.scope(principal);
    if (!scope.ok) return scope;
    if (!provisionalMessageIsGranted(scope.value, messageId)) {
      return forbidden(
        'You do not have access to this unclaimed conversation.',
        'Reading provisional evidence is a separate grant, and it names the messages it covers.',
      );
    }
    return this.subject(principal, scope.value, {
      kind: 'provisional',
      companyId: principal.companyId,
      messageId,
    });
  }

  /** One proposal revision. The draft is withheld whole when a cited case is unreadable. */
  async proposal(principal: OperatorPrincipal, proposalId: string): Promise<OperatorResult<ProposalView>> {
    const scope = await this.scope(principal, 'coaching_review');
    if (!scope.ok) return scope;
    let record;
    try {
      record = await this.port.proposal({ companyId: principal.companyId, proposalId });
    } catch {
      return unavailable();
    }
    if (record === null) return notFound('Proposal not found.');
    return ok(toProposalView(analyticsViewer(principal, scope.value), record));
  }

  async reviewAssessment(
    principal: OperatorPrincipal,
    caseId: string,
    command: Omit<AssessmentReviewCommand, 'companyId' | 'actorId' | 'caseId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const scope = await this.scope(principal, 'qa_adjudication');
    if (!scope.ok) return scope;
    if (!caseReadAuthorized(principal, caseId)) {
      return forbidden('You do not have access to this case.');
    }
    return this.commit(() =>
      this.port.reviewAssessment({
        ...command,
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
        caseId,
      }),
    );
  }

  async overrideTopic(
    principal: OperatorPrincipal,
    caseId: string,
    command: Omit<TopicOverrideCommand, 'companyId' | 'actorId' | 'caseId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const scope = await this.scope(principal, 'taxonomy_adjudication');
    if (!scope.ok) return scope;
    if (!caseReadAuthorized(principal, caseId)) {
      return forbidden('You do not have access to this case.');
    }
    return this.commit(() =>
      this.port.overrideTopic({
        ...command,
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
        caseId,
      }),
    );
  }

  async reviewProposal(
    principal: OperatorPrincipal,
    proposalId: string,
    command: Omit<ProposalReviewCommand, 'companyId' | 'actorId' | 'proposalId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const scope = await this.scope(principal, 'coaching_review');
    if (!scope.ok) return scope;

    // The reviewer has to be able to read every case the draft cites, and the draft's own
    // submitter cannot decide it. Reading it here also keeps the decision bound to the exact
    // revision and evidence the reviewer was shown.
    let record;
    try {
      record = await this.port.proposal({ companyId: principal.companyId, proposalId });
    } catch {
      return unavailable();
    }
    if (record === null) return notFound('Proposal not found.');
    const replay = record.history.some((review) => review.requestKey === command.requestKey);
    if (!replay && record.revision.revision !== command.revision) {
      return fail({
        code: 'stale_claim',
        message: 'That proposal revision has changed.',
        detail: `The current revision is ${record.revision.revision}.`,
      });
    }
    if (!replay && (record.proposal.state === 'accepted' || record.proposal.state === 'rejected' || record.proposal.state === 'superseded')) {
      return conflict('That proposal already has a decision.', `It is ${record.proposal.state}.`);
    }
    const readable = readableCaseIds(analyticsViewer(principal, scope.value), record.revision.supportingCases);
    if (readable.length !== record.revision.supportingCases.length) {
      return forbidden(
        'You cannot review this draft.',
        'It cites cases you do not have read authority over, so the draft cannot be published to you in full.',
      );
    }
    if (record.proposal.submitterActorId === principal.actor.actorId) {
      return forbidden('You cannot review your own proposal.', 'A different reviewer has to decide it.');
    }

    if (!replay && record.revision.evidence.some((entry) => entry.sourceVersion === 'restricted')) {
      return conflict('That proposal has lost supporting evidence.');
    }

    return this.commit(() =>
      this.port.reviewProposal({
        ...command,
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
        proposalId,
      }),
    );
  }

  async disposeHold(
    principal: OperatorPrincipal,
    caseId: string,
    holdId: string,
    command: Omit<HoldDispositionCommand, 'companyId' | 'actorId' | 'caseId' | 'holdId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const scope = await this.scope(principal, 'billing_review');
    if (!scope.ok) return scope;
    if (!caseReadAuthorized(principal, caseId)) {
      return forbidden('You do not have access to this case.');
    }
    return this.commit(() =>
      this.port.disposeHold({
        ...command,
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
        caseId,
        holdId,
      }),
    );
  }

  /** Publication is admin, and rubric and taxonomy are separate grants. */
  async publishDefinition(
    principal: OperatorPrincipal,
    kind: 'rubric' | 'taxonomy',
    command: Omit<PublicationCommand, 'companyId' | 'actorId' | 'kind'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const capability: AnalyticsCapability = kind === 'rubric' ? 'rubric_publication' : 'taxonomy_publication';
    const scope = await this.scope(principal, capability);
    if (!scope.ok) return scope;
    return this.commit(() =>
      this.port.publishDefinition({
        ...command,
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
        kind,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  /**
   * Resolve the actor's grants, refusing anyone who is not a company-scoped operator or who
   * lacks the capability this call needs. The guard has already authenticated the session;
   * these checks are the ones it does not make.
   */
  private async scope(
    principal: OperatorPrincipal,
    capability?: AnalyticsCapability,
  ): Promise<OperatorResult<AnalyticsCapabilities>> {
    if (!isScopedOperator(principal)) {
      return forbidden('The operator session is not scoped to this company.');
    }
    let capabilities: AnalyticsCapabilities;
    try {
      capabilities = await this.port.capabilities({
        companyId: principal.companyId,
        actorId: principal.actor.actorId,
      });
    } catch {
      return unavailable();
    }
    if (capabilities.companyId !== principal.companyId || capabilities.actorId !== principal.actor.actorId) {
      // A grant record for someone else is a wiring fault, not an authorization.
      return forbidden('Coach analytics is not available to this session.');
    }
    if (capability !== undefined && !hasAnalyticsCapability(capabilities, capability)) {
      return forbidden(
        'You do not have that Coach permission.',
        'Coach access is granted per task: reading aggregates, adjudicating, reviewing and billing are separate grants.',
      );
    }
    return ok(capabilities);
  }

  private async subject(
    principal: OperatorPrincipal,
    capabilities: AnalyticsCapabilities,
    subject: AnalyticsSubject,
  ): Promise<OperatorResult<SubjectView>> {
    if (subject.kind === 'provisional' && !provisionalMessageIsGranted(capabilities, subject.messageId)) {
      return forbidden('You do not have access to this unclaimed conversation.');
    }
    let record;
    try {
      record = await this.port.subject({ companyId: principal.companyId, subject });
    } catch {
      return unavailable();
    }
    if (record === null) {
      // A subject in another company is reported as missing, so ids cannot be probed.
      return notFound(subject.kind === 'case' ? 'Case not found.' : 'Conversation not found.');
    }
    return ok(toSubjectView(analyticsViewer(principal, capabilities), record));
  }

  /**
   * Map a review outcome onto a result the route can render.
   *
   * Only `committed` is a success: a stale revision, a reused request key and a
   * self-review are returned as failures, so nothing is committed and nothing is reported
   * as decided.
   */
  private async commit(
    call: () => Promise<ReviewOutcome<ReviewReceiptRecord>>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    let outcome: ReviewOutcome<ReviewReceiptRecord>;
    try {
      outcome = await call();
    } catch {
      return unavailable();
    }
    switch (outcome.kind) {
      case 'committed':
        return ok(outcome.record);
      case 'stale':
        return fail({
          code: 'stale_claim',
          message: 'The revision you reviewed has changed.',
          detail: `The current revision is ${outcome.currentRevision}.`,
        });
      case 'conflict':
        return conflict('That request was already used for a different decision.');
      case 'not_independent':
        return forbidden('You cannot decide this one.');
    }
  }
}

function unavailable<T>(): OperatorResult<T> {
  return fail({
    code: 'upstream_unavailable',
    message: 'Coach analytics could not be reached. Try again.',
  });
}
