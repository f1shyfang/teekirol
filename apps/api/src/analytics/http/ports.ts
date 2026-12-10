import type {
  AnalyticsInterval,
  AnalyticsSubject,
  CoachingReviewDecision,
  HoldDispositionKind,
  QaCorrectedFact,
  QaReviewDisposition,
  TopicAssignmentState,
} from '@teekirol/shared-types';

import type { AnalyticsCapabilities } from './capabilities.js';
import type {
  AnalyticsReadinessRecord,
  OverviewRecord,
  ProposalRecord,
  ReviewReceiptRecord,
  SubjectAnalyticsRecord,
} from './read-models.js';

/** The one port the analytics controller and its service are bound to. */
export const ANALYTICS_OPERATOR_PORT = 'TEEKIROL_ANALYTICS_OPERATOR_PORT';

/**
 * The commands, each naming exactly what it decides.
 *
 * Every command binds the revision it was made against, the evidence generation that was
 * reviewed and a request key. The revision is compared and swapped by the implementation,
 * the generation keeps a decision from reviewing evidence it never saw, and the key makes a
 * retried request return the recorded decision instead of appending a second one. The actor
 * is the authenticated principal's, never a value from the request body.
 */
export interface ReviewCommandBase {
  readonly companyId: string;
  readonly actorId: string;
  readonly revision: number;
  readonly evidenceGeneration: number;
  readonly requestKey: string;
  readonly reason: string;
}

export interface AssessmentReviewCommand extends ReviewCommandBase {
  readonly assessmentId: string;
  readonly correction?: QaCorrectedFact;
  readonly targetRubric?: { readonly id: string; readonly version: string };
  readonly caseId: string;
  readonly disposition: QaReviewDisposition;
}

/**
 * A reviewer's override of one assignment revision.
 *
 * It names the case and the revision, not an assignment id: the implementation binds the
 * case's current assignment at that revision, so a request cannot name a record it never
 * read or one from another conversation.
 */
export interface TopicOverrideCommand extends ReviewCommandBase {
  readonly caseId: string;
  readonly state: TopicAssignmentState;
  readonly topicId?: string;
}

export interface HoldDispositionCommand extends ReviewCommandBase {
  readonly caseId: string;
  readonly holdId: string;
  readonly canAdjudicateDispute?: boolean;
  readonly kind: HoldDispositionKind;
}

export interface ProposalReviewCommand extends ReviewCommandBase {
  readonly evidenceRevision?: string;
  readonly proposalId: string;
  readonly decision: CoachingReviewDecision;
}

export interface ProposalRevisionCommand extends Omit<ReviewCommandBase, 'reason'> {
  readonly proposalId: string;
  readonly evidenceRevision: string;
  readonly recommendation: string;
  readonly trialMetric: string;
}

export interface PublicationCommand {
  readonly companyId: string;
  readonly actorId: string;
  readonly requestKey: string;
  readonly kind: 'rubric' | 'taxonomy';
  readonly version: string;
  readonly effectiveFrom: string;
  readonly digest: string;
  readonly reason: string;
}

/**
 * What a review command answers.
 *
 * `committed` is the only branch that changed anything. `stale` means the revision the
 * reviewer saw is no longer current, `conflict` means the request key was reused for a
 * different decision and `not_independent` means the actor may not decide this one. The
 * last three are returned without a write, so an impossible decision cannot be committed
 * by a racing or self-reviewing caller and then reported as done.
 */
export type ReviewOutcome<T> =
  | { readonly kind: 'committed'; readonly record: T }
  | { readonly kind: 'stale'; readonly currentRevision: number; readonly detail: string }
  | { readonly kind: 'conflict'; readonly detail: string }
  | { readonly kind: 'not_independent'; readonly detail: string };

/** A bounded page request for the overview lists. */
export interface OverviewPage {
  readonly limit: number;
  readonly cursor?: string;
}

/**
 * The analytics read and review store.
 *
 * The next composition pass binds this to the worker's read store and review commands; no
 * provider exists until then, so the module fails closed rather than answering with an
 * empty report. Each method takes `companyId` and must filter on it in its own query: a
 * subject from another tenant returns `null`, which the controller reports as not found.
 *
 * `capabilities` is the explicit grant lookup. The slice keeps the grants in configuration,
 * so the map lives with the implementation, not in a request body or a session claim.
 */
export interface EvidenceRead {
  readonly companyId: string;
  readonly actorId: string;
  readonly purpose: 'case_detail' | 'provisional_detail' | 'proposal_detail' | 'topic_examples';
  readonly caseIds: readonly string[];
  readonly provisionalMessageId?: string;
  readonly versions: readonly { readonly kind: string; readonly id: string; readonly version: string }[];
}

export interface AnalyticsOperatorPort {
  /** Store authorized evidence access metadata under the tenant's audit policy. */
  recordEvidenceRead?(read: EvidenceRead): Promise<void>;

  /** The grants this company records for one actor. An unmapped actor holds none. */
  capabilities(input: { readonly companyId: string; readonly actorId: string }): Promise<AnalyticsCapabilities>;

  /** Ready, stale or paused at the current source watermark. */
  readiness(input: { readonly companyId: string }): Promise<AnalyticsReadinessRecord>;

  /** The authenticated overview: coverage, both windows, drivers, drafts and the shadow ledger. */
  overview(input: {
    readonly companyId: string;
    readonly interval: AnalyticsInterval;
    readonly page: OverviewPage;
  }): Promise<OverviewRecord>;

  /** One subject's analytics, or null when this company has no such subject. */
  subject(input: {
    readonly companyId: string;
    readonly subject: AnalyticsSubject;
  }): Promise<SubjectAnalyticsRecord | null>;

  /** One proposal revision with its bound evidence and review history, or null. */
  proposal(input: { readonly companyId: string; readonly proposalId: string }): Promise<ProposalRecord | null>;

  reviewAssessment(command: AssessmentReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  overrideTopic(command: TopicOverrideCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  reviewProposal(command: ProposalReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  reviseProposal?(command: ProposalRevisionCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  disposeHold(command: HoldDispositionCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  publishDefinition(command: PublicationCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
}
