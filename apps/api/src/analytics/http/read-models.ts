import type {
  AnalyticsEntitlement,
  AnalyticsEvidencePointer,
  AnalyticsInterval,
  AnalyticsSubject,
  AnalyticsWindow,
  Channel,
  CoachingProposal,
  CoachingProposalReview,
  CoachingProposalRevision,
  HandlingBucket,
  HoldDisposition,
  QaAssessment,
  QaAssessmentReview,
  QaUnscoredReason,
  ResolutionHold,
  ShadowDecisionState,
  ShadowGate,
  ShadowOutcomeDecision,
  TopicAssignment,
  TopicOverride,
  Workflow,
} from '@teekirol/shared-types';

import type { TrendComparison } from '../domain/trends.js';

/**
 * The records the operator port returns, and nothing more.
 *
 * These are read models, not storage rows: each one carries the identifiers, versions,
 * counts and bounded citations the console renders, and no transcript copy. Citations are
 * `AnalyticsEvidencePointer`s, which already refuse an unbounded span, so the console can
 * show proof without holding message text. Authorization happens after this boundary, in
 * `views.ts`: a record may cite cases the viewer cannot read, and the view withholds them.
 */

/** One pinned definition the report was produced under. */
export interface VersionPinRecord {
  readonly kind: 'rubric' | 'taxonomy' | 'agreement' | 'projection';
  readonly id: string;
  readonly version: string;
  readonly effectiveFrom: string;
  readonly digest?: string;
}

/** Why the index cannot be called complete, in the vocabulary of the plan. */
export type AnalyticsReadinessReason =
  | 'backfill_incomplete'
  | 'unconsumed_changes'
  | 'pending_work'
  | 'source_expired'
  | 'worker_paused';

/**
 * Ready, stale or paused at one source watermark.
 *
 * `asOf` is the watermark the counts were read at, so a report can name it. `state` is
 * `stale` when the inventory reconciles but work is outstanding, and `incomplete` when the
 * inventory itself is partial: a partly indexed inventory is never reported as complete.
 */
export interface AnalyticsReadinessRecord {
  readonly companyId: string;
  readonly asOf: string;
  readonly state: 'ready' | 'stale' | 'incomplete' | 'paused';
  readonly reasons: readonly AnalyticsReadinessReason[];
  readonly inventoryComplete: boolean;
  readonly counts: {
    readonly cases: number;
    readonly provisional: number;
    readonly pendingWork: number;
    readonly unconsumedChanges: number;
  };
}

/** Scored, pending and unscored counts of one population, which sum to `total`. */
export interface CoverageCountRecord {
  readonly total: number;
  readonly scored: number;
  readonly pending: number;
  readonly unscored: readonly { readonly reason: QaUnscoredReason; readonly count: number }[];
}

/** The cohort, the provisional panel beside it, and their combined workload. */
export interface CoverageRecord {
  readonly interval: AnalyticsInterval;
  readonly cases: CoverageCountRecord & {
    readonly byChannel: Readonly<Record<Channel, number>>;
    readonly handling: Readonly<Record<HandlingBucket, number>>;
    /** Channels of every turn of these cases, which is not the same as the primary channel. */
    readonly touchedChannels: readonly { readonly channel: Channel; readonly count: number }[];
    /** Mean of the scored cases pinned to one rubric version; null when none scored. */
    readonly meanScore: {
      readonly score: number;
      readonly sampleSize: number;
      readonly rubricVersion: string;
    } | null;
  };
  readonly provisional: CoverageCountRecord;
  /** Explicit numerator and denominator: scored cases plus scored provisional items over all of them. */
  readonly combined: { readonly numerator: number; readonly denominator: number };
  readonly backfill: 'complete' | 'partial';
  readonly channels: readonly { readonly channel: Channel; readonly wired: boolean }[];
}

/** One cited case behind a driver, with the proof the console shows beside it. */
export interface DriverExampleRecord {
  readonly caseId: string;
  readonly channel: Channel;
  readonly workflow: Workflow;
  readonly statement: string;
  readonly proof: readonly AnalyticsEvidencePointer[];
}

/** An offer that was comparable or excluded and produced no finding. */
export interface DriverControlRecord {
  readonly kind: 'comparable_without_finding' | 'excluded';
  readonly caseId: string;
  readonly detail: string;
}

export interface DriverRecord {
  readonly topicId: string;
  /** The single sentence the console can render without adding an interpretation. */
  readonly observation: string;
  readonly investigation: string;
  readonly uncertainty: readonly string[];
  readonly priorCount: number;
  readonly currentCount: number;
  readonly countChange: number;
  readonly priorSharePp?: number;
  readonly currentSharePp?: number;
  readonly shareGainPp?: number;
  readonly isNew: boolean;
  readonly flagged: boolean;
  readonly examples: readonly DriverExampleRecord[];
  readonly controls: readonly DriverControlRecord[];
}

/** One revision of the shadow ledger, as recorded. */
export interface ShadowLedgerEntryRecord {
  readonly caseId: string;
  readonly decisionId: string;
  readonly revision: number;
  readonly state: ShadowDecisionState;
  readonly unitCount: 0 | 1;
  readonly gates: readonly ShadowGate[];
  readonly reasons: readonly string[];
  readonly agreementVersion: string;
  readonly ruleVersion: string;
  readonly observationDeadline?: string;
  readonly retractionReason?: string;
  readonly supersedesDecisionId?: string;
  readonly asOf: string;
  readonly evaluatedAt: string;
}

/** The shadow side of the overview: cohort counts plus a page of the ledger. */
export interface ShadowSummaryRecord {
  readonly asOf: string;
  readonly counts: Readonly<Record<ShadowDecisionState, number>>;
  readonly currentUnits: number;
  readonly ledger: readonly ShadowLedgerEntryRecord[];
  readonly nextCursor: string | null;
}

/** A draft or decided proposal, without its (bounded) text. */
export interface ProposalSummaryRecord {
  readonly proposalId: string;
  readonly state: CoachingProposal['state'];
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly driverTopicId: string;
  readonly window: AnalyticsWindow;
  readonly revision: number;
  readonly updatedAt: string;
  readonly supportingCaseIds: readonly string[];
}

/** Everything the overview route needs, read at one watermark. */
export interface OverviewRecord {
  readonly companyId: string;
  readonly asOf: string;
  readonly readiness: AnalyticsReadinessRecord;
  readonly interval: AnalyticsInterval;
  readonly versions: readonly VersionPinRecord[];
  readonly coverage: CoverageRecord;
  readonly trend: TrendComparison;
  /**
   * The evidence-carrying panels, one per comparison driver the store could prove. Their
   * counts repeat the matching `trend.drivers` row, and an empty list means no driver has
   * provable evidence yet — not that the comparison is unranked.
   */
  readonly drivers: readonly DriverRecord[];
  readonly shadow: ShadowSummaryRecord;
  readonly proposals: readonly ProposalSummaryRecord[];
  readonly nextProposalCursor: string | null;
}

/**
 * One subject's analytics: its current quality result, driver, holds and shadow history.
 *
 * A provisional subject carries the same shape with no case evidence, because the
 * subject itself refuses case citations. `stale` marks a result whose evidence generation
 * has moved on, and `truncated` says a list was cut at the page limit.
 */
export interface SubjectAnalyticsRecord {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly asOf: string;
  readonly stale: boolean;
  readonly evidenceGeneration: number;
  readonly handling: HandlingBucket | null;
  readonly assessment: QaAssessment | null;
  readonly reviews: readonly QaAssessmentReview[];
  readonly assignment: TopicAssignment | null;
  readonly overrides: readonly TopicOverride[];
  readonly effectiveOverrideId?: string;
  readonly holds: readonly ResolutionHold[];
  readonly dispositions: readonly HoldDisposition[];
  readonly entitlement: AnalyticsEntitlement | null;
  readonly ledger: readonly ShadowOutcomeDecision[];
  readonly versions: readonly VersionPinRecord[];
  readonly truncated: boolean;
}

/** One proposal revision with the evidence and review history that is bound to it. */
export interface ProposalRecord {
  readonly companyId: string;
  readonly proposal: CoachingProposal;
  readonly revision: CoachingProposalRevision;
  readonly history: readonly CoachingProposalReview[];
  readonly evidenceRevision?: string;
  readonly historySources?: ReadonlyMap<string, {
    readonly caseIds: readonly string[];
    readonly retained: boolean;
  }>;
  readonly driver: DriverRecord | null;
  readonly evidenceGeneration: number;
  readonly versions: readonly VersionPinRecord[];
}

/** A recorded decision, returned by a committed review command. */
export interface ReviewReceiptRecord {
  readonly kind:
    | 'qa_assessment_review'
    | 'topic_override'
    | 'coaching_proposal_review'
    | 'coaching_proposal_revision'
    | 'hold_disposition'
    | 'rubric_publication'
    | 'taxonomy_publication';
  readonly recordId: string;
  /** The revision the decision binds, or the version a publication made current. */
  readonly revision: number;
  readonly state: string;
  readonly decidedAt: string;
  readonly actorId: string;
  /** True when an identical request had already been recorded and nothing was appended. */
  readonly replayed: boolean;
}
