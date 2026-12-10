import { Inject, Injectable } from '@nestjs/common';

import type { AnalyticsInterval, AnalyticsSubject } from '@teekirol/shared-types';

import {
  ANALYTICS_OPERATOR_PORT,
  type AnalyticsOperatorPort,
  type AssessmentReviewCommand,
  type HoldDispositionCommand,
  type OverviewPage,
  type ProposalReviewCommand,
  type ProposalRevisionCommand,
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
  type ProofView,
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
      const view = toOverviewView(analyticsViewer(principal, scope.value), record);
      const examples = view.drivers.flatMap((driver) => driver.examples).filter((example) => example.proof.length > 0);
      if (examples.length > 0) {
        await this.port.recordEvidenceRead?.({
          companyId: principal.companyId, actorId: principal.actor.actorId, purpose: 'topic_examples',
          caseIds: examples.map((example) => example.caseId),
          versions: [...view.versions, ...examples.flatMap((example) => sourcePins(example.proof))],
        });
      }
      return ok(view);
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
    const scope = await this.scope(principal);
    if (!scope.ok) return scope;
    const canReview = hasAnalyticsCapability(scope.value, 'coaching_review');
    const canAuthor = hasAnalyticsCapability(scope.value, 'coaching_author');
    if (!canReview && !canAuthor) return forbidden('You do not have access to this proposal.');
    try {
      const record = await this.port.proposal({ companyId: principal.companyId, proposalId });
      if (record === null || (!canReview && record.proposal.submitterActorId !== principal.actor.actorId)) {
        return notFound('Proposal not found.');
      }
      const view = toProposalView(analyticsViewer(principal, scope.value), record);
      const rationale = view.history.filter((review) => review.reason.length > 0);
      if (view.evidence.length > 0 || rationale.length > 0) {
        const historyCases = rationale.flatMap((review) => record.historySources?.get(review.reviewId)?.caseIds ?? []);
        await this.port.recordEvidenceRead?.({
          companyId: principal.companyId, actorId: principal.actor.actorId, purpose: 'proposal_detail',
          caseIds: [...(view.evidence.length > 0 ? view.supportingCaseIds : []), ...historyCases],
          versions: [
            ...view.versions,
            ...sourcePins(view.evidence),
            ...rationale.map((review) => ({
              kind: 'proposal_review', id: review.reviewId, version: String(review.revision),
            })),
          ],
        });
      }
      return ok(view);
    } catch {
      return unavailable();
    }
  }

  async reviewAssessment(
    principal: OperatorPrincipal,
    caseId: string,
    command: Omit<AssessmentReviewCommand, 'companyId' | 'actorId' | 'caseId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const capability = command.disposition === 'disputed' ? 'qa_dispute'
      : command.disposition === 'regrade_requested' ? 'qa_regrade' : 'qa_adjudication';
    const scope = await this.scope(principal, capability);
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
      command.disposition === 'corrected',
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
    const prior = record.history.find((review) => review.requestKey === command.requestKey);
    const replay = prior !== undefined;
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
    const sources = prior === undefined
      ? record.revision.supportingCases
      : record.historySources?.get(prior.reviewId)?.caseIds ?? [];
    const readable = readableCaseIds(analyticsViewer(principal, scope.value), sources);
    if (sources.length === 0 || readable.length !== sources.length) {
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

  async reviseProposal(
    principal: OperatorPrincipal,
    proposalId: string,
    command: Omit<ProposalRevisionCommand, 'companyId' | 'actorId' | 'proposalId'>,
  ): Promise<OperatorResult<ReviewReceiptRecord>> {
    const scope = await this.scope(principal, 'coaching_author');
    if (!scope.ok) return scope;
    if (this.port.reviseProposal === undefined) return unavailable();
    try {
      const proposal = await this.port.proposal({ companyId: principal.companyId, proposalId });
      if (proposal === null) return notFound('Proposal not found.');
      if (proposal.proposal.submitterActorId !== principal.actor.actorId ||
          readableCaseIds(analyticsViewer(principal, scope.value), proposal.revision.supportingCases).length !==
            proposal.revision.supportingCases.length) {
        return forbidden('You do not have access to revise this proposal.');
      }
      return this.commit(() => this.port.reviseProposal!({
        ...command, companyId: principal.companyId, actorId: principal.actor.actorId, proposalId,
      }));
    } catch {
      return unavailable();
    }
  }

  async disposeHold(
    principal: OperatorPrincipal,
    caseId: string,
    holdId: string,
    command: Omit<HoldDispositionCommand, 'companyId' | 'actorId' | 'caseId' | 'holdId' | 'canAdjudicateDispute'>,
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
        ...(hasAnalyticsCapability(scope.value, 'billing_adjudication') ? { canAdjudicateDispute: true } : {}),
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
    try {
      const record = await this.port.subject({ companyId: principal.companyId, subject });
      if (record === null) {
        return notFound(subject.kind === 'case' ? 'Case not found.' : 'Conversation not found.');
      }
      const view = toSubjectView(analyticsViewer(principal, capabilities), record);
      const proof = view.assessment?.findings.flatMap((finding) => finding.evidence) ?? [];
      const topicEvidence = view.assignment?.candidates.some((candidate) => candidate.phrase !== undefined) ?? false;
      const editorial = [...record.reviews, ...record.overrides].flatMap((row) => row.evidence)
        .filter((pointer) => pointer.sourceVersion !== 'restricted');
      const hasEvidence = proof.length > 0 || topicEvidence || view.holds.length > 0 || editorial.length > 0;
      if (hasEvidence) {
        await this.port.recordEvidenceRead?.({
          companyId: principal.companyId, actorId: principal.actor.actorId,
          ...(subject.kind === 'case'
            ? { purpose: 'case_detail', caseIds: [subject.caseId] }
            : { purpose: 'provisional_detail', caseIds: [], provisionalMessageId: subject.messageId }),
          versions: [
            ...view.versions,
            ...sourcePins([...proof, ...editorial]),
            ...(view.assignment === null ? [] : [{
              kind: 'topic_assignment', id: view.assignment.assignmentId, version: String(view.assignment.revision),
            }]),
          ],
        });
      }
      return ok(view);
    } catch {
      return unavailable();
    }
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
    explainCorrectionRefusal = false,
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
        return conflict(explainCorrectionRefusal ? outcome.detail : 'That request was already used for a different decision.');
      case 'not_independent':
        return forbidden(explainCorrectionRefusal ? outcome.detail : 'You cannot decide this one.');
    }
  }
}

function sourcePins(proof: readonly ProofView[]) {
  return proof.map((pointer) => ({
    kind: pointer.source, id: pointer.sourceId, version: pointer.sourceVersion,
  }));
}

function unavailable<T>(): OperatorResult<T> {
  return fail({
    code: 'upstream_unavailable',
    message: 'Coach analytics could not be reached. Try again.',
  });
}
