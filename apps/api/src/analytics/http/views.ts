import type {
  AnalyticsEvidencePointer,
  AnalyticsInterval,
  AnalyticsSubject,
  AnalyticsWindow,
  Channel,
  CoachingProposalState,
  CoachingReviewDecision,
  HandlingBucket,
  QaAssessmentKind,
  QaAssessmentState,
  QaCriterionFinding,
  QaAssessmentReview,
  QaReviewDisposition,
  QaUnscoredReason,
  ShadowDecisionState,
  ShadowGate,
  TopicAssignmentState,
  Workflow,
} from '@teekirol/shared-types';

import type { OperatorPrincipal } from '../../handoffs/domain/operator.js';
import type { AnalyticsCapabilities } from './capabilities.js';
import { caseReadAuthorized, hasAnalyticsCapability } from './capabilities.js';
import type {
  AnalyticsReadinessRecord,
  CoverageCountRecord,
  CoverageRecord,
  DriverExampleRecord,
  DriverRecord,
  OverviewRecord,
  ProposalRecord,
  ProposalSummaryRecord,
  ShadowLedgerEntryRecord,
  SubjectAnalyticsRecord,
  VersionPinRecord,
} from './read-models.js';

/**
 * The serialized console views, built after authorization.
 *
 * Nothing in this module reads a request body, and every identifier it emits has been
 * checked against the viewer's case authority first. Three rules decide the shape of what
 * the console can see:
 *
 * 1. Aggregate counts are tenant data and are returned to an aggregate reader, including
 *    the provisional panel's counts. Provisional *detail* is a separate grant and a
 *    separate route.
 * 2. A drill-down needs read authority over that case. An aggregate reader without it gets
 *    the cohort counts and only the examples from cases they may already read.
 * 3. Text that cannot be divided across several cases is withheld whole. A driver
 *    description that cites three cases, or a reviewer's rationale about a proposal with
 *    five supporting cases, is not published in part, and the case ids behind it are never
 *    named.
 */

/** The viewer, once the session and its explicit grants have been resolved. */
export interface AnalyticsViewer {
  readonly principal: OperatorPrincipal;
  readonly capabilities: AnalyticsCapabilities;
}

export function analyticsViewer(
  principal: OperatorPrincipal,
  capabilities: AnalyticsCapabilities,
): AnalyticsViewer {
  return { principal, capabilities };
}

function canReadCase(viewer: AnalyticsViewer, caseId: string): boolean {
  return caseReadAuthorized(viewer.principal, caseId);
}

/** True when every contributing case is readable, so indivisible text may be shown. */
function canReadEveryCase(viewer: AnalyticsViewer, caseIds: readonly string[]): boolean {
  return caseIds.every((caseId) => canReadCase(viewer, caseId));
}

/** The subset of case ids this viewer may read, in their original order. */
export function readableCaseIds(viewer: AnalyticsViewer, caseIds: readonly string[]): readonly string[] {
  return caseIds.filter((caseId) => canReadCase(viewer, caseId));
}

// ---------------------------------------------------------------------------
// Shared leaves
// ---------------------------------------------------------------------------

export interface VersionView {
  readonly kind: VersionPinRecord['kind'];
  readonly id: string;
  readonly version: string;
  readonly effectiveFrom: string;
}

export function toVersionView(pin: VersionPinRecord): VersionView {
  return { kind: pin.kind, id: pin.id, version: pin.version, effectiveFrom: pin.effectiveFrom };
}

/** A bounded citation: the source, the version read, and the span or fields compared. */
export interface ProofView {
  readonly source: AnalyticsEvidencePointer['source'];
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly span?: { readonly start: number; readonly end: number };
  readonly structured?: Readonly<Record<string, string | number | boolean>>;
}

function toProofView(pointer: AnalyticsEvidencePointer): ProofView {
  return {
    source: pointer.source,
    sourceId: pointer.sourceId,
    sourceVersion: pointer.sourceVersion,
    ...(pointer.caseId === undefined ? {} : { caseId: pointer.caseId }),
    ...(pointer.messageId === undefined ? {} : { messageId: pointer.messageId }),
    ...(pointer.span === undefined ? {} : { span: { start: pointer.span.start, end: pointer.span.end } }),
    ...(pointer.structured === undefined ? {} : { structured: pointer.structured }),
  };
}

export interface ReadinessView {
  readonly asOf: string;
  readonly state: AnalyticsReadinessRecord['state'];
  readonly reasons: readonly string[];
  readonly inventoryComplete: boolean;
  readonly counts: AnalyticsReadinessRecord['counts'];
}

export function toReadinessView(record: AnalyticsReadinessRecord): ReadinessView {
  return {
    asOf: record.asOf,
    state: record.state,
    reasons: [...record.reasons],
    inventoryComplete: record.inventoryComplete,
    counts: {
      cases: record.counts.cases,
      provisional: record.counts.provisional,
      pendingWork: record.counts.pendingWork,
      unconsumedChanges: record.counts.unconsumedChanges,
    },
  };
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

export interface CoverageCountView {
  readonly total: number;
  readonly scored: number;
  readonly pending: number;
  readonly unscored: readonly { readonly reason: QaUnscoredReason; readonly count: number }[];
}

function toCoverageCountView(counts: CoverageCountRecord): CoverageCountView {
  return {
    total: counts.total,
    scored: counts.scored,
    pending: counts.pending,
    unscored: counts.unscored.map((entry) => ({ reason: entry.reason, count: entry.count })),
  };
}

export interface CoverageView {
  readonly interval: AnalyticsInterval;
  readonly cases: CoverageCountView & {
    readonly byChannel: Readonly<Record<Channel, number>>;
    readonly handling: Readonly<Record<HandlingBucket, number>>;
    readonly touchedChannels: readonly { readonly channel: Channel; readonly count: number }[];
    readonly meanScore: CoverageRecord['cases']['meanScore'];
  };
  readonly provisional: CoverageCountView;
  readonly combined: { readonly numerator: number; readonly denominator: number };
  readonly backfill: 'complete' | 'partial';
  readonly channels: readonly { readonly channel: Channel; readonly wired: boolean }[];
}

function toCoverageView(record: CoverageRecord): CoverageView {
  return {
    interval: { from: record.interval.from, to: record.interval.to },
    cases: {
      ...toCoverageCountView(record.cases),
      byChannel: { ...record.cases.byChannel },
      handling: { ...record.cases.handling },
      touchedChannels: record.cases.touchedChannels.map((entry) => ({ channel: entry.channel, count: entry.count })),
      meanScore:
        record.cases.meanScore === null
          ? null
          : {
              score: record.cases.meanScore.score,
              sampleSize: record.cases.meanScore.sampleSize,
              rubricVersion: record.cases.meanScore.rubricVersion,
            },
    },
    provisional: toCoverageCountView(record.provisional),
    combined: { numerator: record.combined.numerator, denominator: record.combined.denominator },
    backfill: record.backfill,
    channels: record.channels.map((entry) => ({ channel: entry.channel, wired: entry.wired })),
  };
}

// ---------------------------------------------------------------------------
// Trend comparison
// ---------------------------------------------------------------------------

export interface WindowView {
  readonly label: 'prior' | 'current';
  readonly window: AnalyticsWindow;
  readonly total: number;
  readonly terminal: number;
  readonly pending: number;
  readonly stale: number;
  readonly missing: number;
  readonly unknown: number;
  readonly ambiguous: number;
  readonly insufficient: number;
  readonly denominator: number | null;
  readonly empty: boolean;
  readonly ready: boolean;
  readonly blocking: readonly string[];
  readonly mapping: { readonly taxonomyId: string; readonly version: string };
}

function toWindowView(
  label: 'prior' | 'current',
  summary: OverviewRecord['trend']['prior'],
  readiness: OverviewRecord['trend']['readiness']['prior'],
): WindowView {
  return {
    label,
    window: summary.window,
    total: summary.total,
    terminal: summary.terminal,
    pending: summary.pending,
    stale: summary.stale,
    missing: summary.missing,
    unknown: summary.unknown,
    ambiguous: summary.ambiguous,
    insufficient: summary.insufficient,
    denominator: readiness.ready ? summary.denominator : null,
    empty: summary.empty,
    ready: readiness.ready,
    blocking: [...readiness.blocking],
    mapping: { taxonomyId: summary.mapping.taxonomyId, version: summary.mapping.version },
  };
}

export interface DriverExampleView {
  readonly caseId: string;
  readonly channel: Channel;
  readonly workflow: Workflow;
  readonly statement: string;
  readonly proof: readonly ProofView[];
}

export interface DriverControlView {
  readonly kind: 'comparable_without_finding' | 'excluded';
  readonly caseId: string;
  readonly detail: string;
}

export interface DriverView {
  readonly topicId: string;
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
  readonly examples: readonly DriverExampleView[];
  /** Examples over cases this viewer may not read: counted, never named. */
  readonly withheldExamples: number;
  readonly controls: readonly DriverControlView[];
  readonly withheldControls: number;
}

function toDriverView(viewer: AnalyticsViewer, record: DriverRecord): DriverView {
  const examples: DriverExampleView[] = [];
  let withheldExamples = 0;
  for (const example of record.examples) {
    if (!canReadCase(viewer, example.caseId)) {
      withheldExamples += 1;
      continue;
    }
    examples.push({
      caseId: example.caseId,
      channel: example.channel,
      workflow: example.workflow,
      statement: example.statement,
      proof: example.proof.map(toProofView),
    });
  }

  const controls: DriverControlView[] = [];
  let withheldControls = 0;
  for (const control of record.controls) {
    if (!canReadCase(viewer, control.caseId)) {
      withheldControls += 1;
      continue;
    }
    controls.push({ kind: control.kind, caseId: control.caseId, detail: control.detail });
  }

  const indivisible = record.examples.map((example: DriverExampleRecord) => example.caseId);
  const descriptionReadable = canReadEveryCase(viewer, indivisible);

  return {
    topicId: record.topicId,
    // The observation, the suggested investigation and the uncertainty list describe the
    // whole set of cited cases, so they are published only when every one of them is readable.
    observation: descriptionReadable ? record.observation : '',
    investigation: descriptionReadable ? record.investigation : '',
    uncertainty: descriptionReadable ? [...record.uncertainty] : [],
    priorCount: record.priorCount,
    currentCount: record.currentCount,
    countChange: record.countChange,
    ...(record.priorSharePp === undefined ? {} : { priorSharePp: record.priorSharePp }),
    ...(record.currentSharePp === undefined ? {} : { currentSharePp: record.currentSharePp }),
    ...(record.shareGainPp === undefined ? {} : { shareGainPp: record.shareGainPp }),
    isNew: record.isNew,
    flagged: record.flagged,
    examples,
    withheldExamples,
    controls,
    withheldControls,
  };
}

export interface TrendView {
  readonly comparable: boolean;
  readonly suppressedBy?: string;
  readonly ready: boolean;
  readonly rankingAllowed: boolean;
  readonly rankingSuppressedBy?: string;
  readonly watermark: string;
  readonly cohortRevision: string;
  readonly thresholds: { readonly minCurrentCount: number; readonly minCountIncrease: number; readonly minShareGainPp: number };
  readonly mapping: { readonly taxonomyId: string; readonly version: string };
  readonly prior: WindowView;
  readonly current: WindowView;
}

function toTrendView(trend: OverviewRecord['trend']): TrendView {
  return {
    comparable: trend.comparable,
    ...(trend.suppressedBy === undefined ? {} : { suppressedBy: trend.suppressedBy }),
    ready: trend.ready,
    rankingAllowed: trend.rankingAllowed,
    ...(trend.rankingSuppressedBy === undefined ? {} : { rankingSuppressedBy: trend.rankingSuppressedBy }),
    watermark: trend.watermark,
    cohortRevision: trend.inputDigest,
    thresholds: {
      minCurrentCount: trend.thresholds.minCurrentCount,
      minCountIncrease: trend.thresholds.minCountIncrease,
      minShareGainPp: trend.thresholds.minShareGainPp,
    },
    mapping: { taxonomyId: trend.mapping.taxonomyId, version: trend.mapping.version },
    prior: toWindowView('prior', trend.prior, trend.readiness.prior),
    current: toWindowView('current', trend.current, trend.readiness.current),
  };
}

/** The comparison drivers that carry evidence, the ones the console shows with proof. */
function toDriverViews(viewer: AnalyticsViewer, drivers: readonly DriverRecord[]): readonly DriverView[] {
  return drivers.map((driver) => toDriverView(viewer, driver));
}

// ---------------------------------------------------------------------------
// Shadow ledger
// ---------------------------------------------------------------------------

export interface ShadowLedgerEntryView {
  readonly caseId: string;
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

export interface ShadowView {
  readonly asOf: string;
  readonly counts: Readonly<Record<ShadowDecisionState, number>>;
  readonly currentUnits: number;
  readonly ledger: readonly ShadowLedgerEntryView[];
  readonly withheldEntries: number;
  readonly nextCursor: string | null;
}

function toShadowLedgerEntryView(entry: ShadowLedgerEntryRecord): ShadowLedgerEntryView {
  return {
    caseId: entry.caseId,
    revision: entry.revision,
    state: entry.state,
    unitCount: entry.unitCount,
    gates: [...entry.gates],
    reasons: [...entry.reasons],
    agreementVersion: entry.agreementVersion,
    ruleVersion: entry.ruleVersion,
    ...(entry.observationDeadline === undefined ? {} : { observationDeadline: entry.observationDeadline }),
    ...(entry.retractionReason === undefined ? {} : { retractionReason: entry.retractionReason }),
    ...(entry.supersedesDecisionId === undefined ? {} : { supersedesDecisionId: entry.supersedesDecisionId }),
    asOf: entry.asOf,
    evaluatedAt: entry.evaluatedAt,
  };
}

function toShadowView(viewer: AnalyticsViewer, record: OverviewRecord['shadow']): ShadowView {
  const ledger: ShadowLedgerEntryView[] = [];
  let withheldEntries = 0;
  for (const entry of record.ledger) {
    if (!canReadCase(viewer, entry.caseId)) {
      withheldEntries += 1;
      continue;
    }
    ledger.push(toShadowLedgerEntryView(entry));
  }
  return {
    asOf: record.asOf,
    counts: { ...record.counts },
    currentUnits: record.currentUnits,
    ledger,
    withheldEntries,
    nextCursor: record.nextCursor,
  };
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

export interface ProposalSummaryView {
  readonly proposalId: string;
  readonly state: CoachingProposalState;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly driverTopicId: string;
  readonly window: AnalyticsWindow;
  readonly revision: number;
  readonly updatedAt: string;
  readonly supportingCaseIds: readonly string[];
  readonly withheldSupportingCases: number;
  /** False when the viewer cannot review, or when any supporting case is unreadable. */
  readonly reviewable: boolean;
}

function toProposalSummaryView(
  viewer: AnalyticsViewer,
  record: ProposalSummaryRecord,
): ProposalSummaryView {
  const supportingCaseIds = readableCaseIds(viewer, record.supportingCaseIds);
  const withheldSupportingCases = record.supportingCaseIds.length - supportingCaseIds.length;
  return {
    proposalId: record.proposalId,
    state: record.state,
    patternId: record.patternId,
    patternVersion: record.patternVersion,
    reasonCode: record.reasonCode,
    driverTopicId: record.driverTopicId,
    window: record.window,
    revision: record.revision,
    updatedAt: record.updatedAt,
    supportingCaseIds,
    withheldSupportingCases,
    reviewable:
      hasAnalyticsCapability(viewer.capabilities, 'coaching_review') &&
      withheldSupportingCases === 0 &&
      record.state !== 'accepted' &&
      record.state !== 'rejected',
  };
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export interface OverviewView {
  readonly asOf: string;
  readonly readiness: ReadinessView;
  readonly interval: AnalyticsInterval;
  readonly versions: readonly VersionView[];
  readonly coverage: CoverageView;
  readonly trend: TrendView;
  readonly drivers: readonly DriverView[];
  readonly shadow: ShadowView;
  readonly proposals: readonly ProposalSummaryView[];
  readonly nextProposalCursor: string | null;
}

/**
 * The overview, with every embedded example authorized first.
 *
 * Counts are cohort data and stay whole. Examples, proposal references and ledger rows are
 * case-scoped and are filtered; text that spans several cases is withheld rather than
 * trimmed, and the counts of what was withheld are reported so the console can say so.
 */
export function toOverviewView(viewer: AnalyticsViewer, record: OverviewRecord): OverviewView {
  return {
    asOf: record.asOf,
    readiness: toReadinessView(record.readiness),
    interval: { from: record.interval.from, to: record.interval.to },
    versions: record.versions.map(toVersionView),
    coverage: toCoverageView(record.coverage),
    trend: toTrendView(record.trend),
    drivers: toDriverViews(viewer, record.drivers),
    shadow: toShadowView(viewer, record.shadow),
    proposals: record.proposals.map((proposal) => toProposalSummaryView(viewer, proposal)),
    nextProposalCursor: record.nextProposalCursor,
  };
}

// ---------------------------------------------------------------------------
// One subject
// ---------------------------------------------------------------------------

export interface CriterionView {
  readonly criterionId: string;
  readonly state: QaCriterionFinding['state'];
  readonly score?: 0 | 1 | 2;
  readonly reason: string;
  readonly messageId?: string;
  readonly evidence: readonly ProofView[];
}

function toCriterionView(finding: QaCriterionFinding): CriterionView {
  return {
    criterionId: finding.criterionId,
    state: finding.state,
    ...(finding.state === 'scored' ? { score: finding.score } : {}),
    reason: finding.reason,
    ...(finding.state === 'inapplicable' || finding.messageId === undefined
      ? {}
      : { messageId: finding.messageId }),
    evidence: finding.evidence.map(toProofView),
  };
}

export interface AssessmentView {
  readonly assessmentId: string;
  readonly revision: number;
  readonly reviewRevision: number;
  readonly kind: QaAssessmentKind;
  readonly state: QaAssessmentState;
  readonly rubric: { readonly id: string; readonly version: string };
  readonly evaluator: { readonly build: string; readonly rulesVersion: string; readonly language: string; readonly projectionVersion?: string };
  readonly asOf: string;
  readonly evaluatedAt: string;
  readonly total:
    | { readonly kind: 'scored'; readonly score: number }
    | { readonly kind: 'unscored'; readonly reason: QaUnscoredReason };
  readonly findings: readonly CriterionView[];
}

export interface AssignmentView {
  readonly assignmentId: string;
  readonly revision: number;
  readonly state: TopicAssignmentState;
  readonly primaryTopicId?: string;
  readonly secondaryTopicIds?: readonly string[];
  readonly unknownReason?: string;
  readonly taxonomy: { readonly id: string; readonly version: string };
  readonly candidates: readonly {
    readonly topicId: string;
    readonly phrase?: string;
    readonly span?: { readonly start: number; readonly end: number };
  }[];
  readonly assignedAt: string;
}

export interface HoldView {
  readonly holdId: string;
  readonly messageId: string;
  readonly state: 'open' | 'cleared' | 'excluded';
  readonly openedAt: string;
  readonly dispositionRevision: number;
  readonly dispositionedAt?: string;
  readonly deliveryAuthenticated: boolean;
}

export interface EntitlementView {
  readonly entitlementKey: string;
  readonly state: ShadowDecisionState;
  readonly unitCount: 0 | 1;
  readonly revision: number;
  readonly agreementVersion: string;
  readonly observationDeadline?: string;
  readonly updatedAt: string;
}

export interface SubjectView {
  readonly subject: { readonly kind: 'case'; readonly caseId: string } | { readonly kind: 'provisional'; readonly messageId: string };
  readonly asOf: string;
  readonly stale: boolean;
  readonly evidenceGeneration: number;
  readonly handling: HandlingBucket | null;
  readonly assessment: AssessmentView | null;
  readonly assignment: AssignmentView | null;
  readonly overrides: readonly {
    readonly overrideId: string;
    readonly effective: boolean;
    readonly state: TopicAssignmentState;
    readonly topicId?: string;
    readonly reason: string;
    readonly authorActorId: string;
    readonly createdAt: string;
  }[];
  readonly holds: readonly HoldView[];
  readonly entitlement: EntitlementView | null;
  readonly ledger: readonly ShadowLedgerEntryView[];
  readonly reviews: readonly {
    readonly reviewId: string;
    readonly revision: number;
    readonly disposition: QaReviewDisposition;
    readonly reason: string;
    readonly reviewerActorId: string;
    readonly evidenceGeneration: number;
    readonly decidedAt: string;
    readonly publication?: QaAssessmentReview['publication'];
  }[];
  readonly versions: readonly VersionView[];
  readonly truncated: boolean;
  readonly capabilities: {
    readonly canReviewAssessment: boolean;
    readonly canDisputeAssessment: boolean;
    readonly canRegradeAssessment: boolean;
    readonly canOverrideTopic: boolean;
    readonly canDisposeHold: boolean;
  };
}

function toLedgerEntry(decision: SubjectAnalyticsRecord['ledger'][number]): ShadowLedgerEntryView {
  return {
    caseId: decision.caseId,
    revision: decision.revision,
    state: decision.state,
    unitCount: decision.unitCount,
    gates: [...decision.gates],
    reasons: [...decision.reasons],
    agreementVersion: decision.agreementVersion,
    ruleVersion: decision.ruleVersion,
    ...(decision.observation === undefined ? {} : { observationDeadline: decision.observation.deadline }),
    ...(decision.retractionReason === undefined ? {} : { retractionReason: decision.retractionReason }),
    ...(decision.supersedesDecisionId === undefined ? {} : { supersedesDecisionId: decision.supersedesDecisionId }),
    asOf: decision.asOf,
    evaluatedAt: decision.evaluatedAt,
  };
}

/**
 * One subject's analytics for a viewer who may already read that subject.
 *
 * The caller has checked case authority (or the provisional grant) before this runs. A
 * provisional subject's citations are filtered to its own message id anyway, so the panel
 * cannot carry case evidence even if a record were written wrongly.
 */
export function toSubjectView(viewer: AnalyticsViewer, record: SubjectAnalyticsRecord): SubjectView {
  const provisionalMessageId = record.subject.kind === 'provisional' ? record.subject.messageId : null;
  const provisional = provisionalMessageId !== null;
  const onlyOwnMessage = (pointer: ProofView): boolean =>
    provisionalMessageId === null || (pointer.caseId === undefined && pointer.messageId === provisionalMessageId);

  const findings = record.assessment === null
    ? []
    : record.assessment.findings
        .map(toCriterionView)
        .map((criterion) => ({
          ...criterion,
          evidence: criterion.evidence.filter(onlyOwnMessage),
        }));

  return {
    subject:
      record.subject.kind === 'case'
        ? { kind: 'case', caseId: record.subject.caseId }
        : { kind: 'provisional', messageId: record.subject.messageId },
    asOf: record.asOf,
    stale: record.stale,
    evidenceGeneration: record.evidenceGeneration,
    handling: record.handling,
    assessment:
      record.assessment === null
        ? null
        : {
            assessmentId: record.assessment.assessmentId,
            revision: record.assessment.revision,
            reviewRevision: record.assessment.reviewRevision,
            kind: record.assessment.kind,
            state: record.assessment.state,
            rubric: {
              id: record.assessment.definitions.rubricId ?? '',
              version: record.assessment.definitions.rubricVersion ?? '',
            },
            evaluator: {
              build: record.assessment.evaluator.build,
              rulesVersion: record.assessment.evaluator.rulesVersion,
              ...(record.assessment.evaluator.projectionVersion === undefined ? {} : { projectionVersion: record.assessment.evaluator.projectionVersion }),
              language: record.assessment.evaluator.language,
            },
            asOf: record.assessment.asOf,
            evaluatedAt: record.assessment.evaluatedAt,
            total:
              record.assessment.total.kind === 'scored'
                ? { kind: 'scored', score: record.assessment.total.score }
                : { kind: 'unscored', reason: record.assessment.total.reason },
            findings,
          },
    assignment:
      record.assignment === null
        ? null
        : {
            assignmentId: record.assignment.assignmentId,
            secondaryTopicIds: record.assignment.secondaryTopicIds ?? [],
            revision: record.assignment.revision,
            state: record.assignment.state,
            ...(record.assignment.primaryTopicId === undefined
              ? {}
              : { primaryTopicId: record.assignment.primaryTopicId }),
            ...(record.assignment.unknownReason === undefined
              ? {}
              : { unknownReason: record.assignment.unknownReason }),
            taxonomy: {
              id: record.assignment.definitions.taxonomyId ?? '',
              version: record.assignment.definitions.taxonomyVersion ?? '',
            },
            candidates: record.assignment.candidates.map((candidate) => ({
              topicId: candidate.topicId,
              ...(candidate.phrase === undefined ? {} : { phrase: candidate.phrase }),
              ...(candidate.span === undefined ? {} : { span: { start: candidate.span.start, end: candidate.span.end } }),
            })),
            assignedAt: record.assignment.assignedAt,
          },
    overrides: record.overrides.map((override) => ({
      overrideId: override.overrideId,
      effective: override.overrideId === record.effectiveOverrideId,
      state: override.state,
      ...(override.topicId === undefined ? {} : { topicId: override.topicId }),
      reason: override.reason,
      authorActorId: override.authorActorId,
      createdAt: override.createdAt,
    })),
    // Holds, the entitlement and the shadow ledger are keyed by case. An unclaimed message
    // has no case, so none of them is readable through it.
    holds: provisional
      ? []
      : record.holds.map((hold) => ({
          holdId: hold.holdId,
          messageId: hold.messageId,
          state: hold.state,
          openedAt: hold.openedAt,
          dispositionRevision: hold.dispositionRevision,
          ...(hold.dispositionedAt === undefined ? {} : { dispositionedAt: hold.dispositionedAt }),
          deliveryAuthenticated: hold.deliveryAuthenticated,
        })),
    entitlement:
      provisional || record.entitlement === null
        ? null
        : {
            entitlementKey: record.entitlement.entitlementKey,
            state: record.entitlement.state,
            unitCount: record.entitlement.unitCount,
            revision: record.entitlement.revision,
            agreementVersion: record.entitlement.agreementVersion,
            ...(record.entitlement.observationDeadline === undefined
              ? {}
              : { observationDeadline: record.entitlement.observationDeadline }),
            updatedAt: record.entitlement.updatedAt,
          },
    ledger: provisional ? [] : record.ledger.map(toLedgerEntry),
    reviews: record.reviews.map((review) => ({
      reviewId: review.reviewId,
      revision: review.revision,
      disposition: review.disposition,
      reason: review.reason,
      reviewerActorId: review.reviewerActorId,
      evidenceGeneration: review.evidenceGeneration,
      decidedAt: review.decidedAt,
      ...(review.publication === undefined ? {} : { publication: review.publication }),
    })),
    versions: record.versions.map(toVersionView),
    truncated: record.truncated,
    capabilities: {
      canReviewAssessment: hasAnalyticsCapability(viewer.capabilities, 'qa_adjudication'),
      canDisputeAssessment: !provisional && hasAnalyticsCapability(viewer.capabilities, 'qa_dispute'),
      canRegradeAssessment: !provisional && hasAnalyticsCapability(viewer.capabilities, 'qa_regrade'),
      canOverrideTopic: hasAnalyticsCapability(viewer.capabilities, 'taxonomy_adjudication'),
      canDisposeHold: !provisional && hasAnalyticsCapability(viewer.capabilities, 'billing_review'),
    },
  };
}

// ---------------------------------------------------------------------------
// One proposal
// ---------------------------------------------------------------------------

export interface ProposalView {
  readonly proposalId: string;
  readonly state: CoachingProposalState;
  readonly revision: number;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly window: AnalyticsWindow;
  readonly evidenceGeneration: number;
  readonly evidenceRevision?: string;
  readonly driver: DriverView | null;
  readonly supportingCaseIds: readonly string[];
  readonly withheldSupportingCases: number;
  /** The draft text, or null when it cites a case this viewer may not read. */
  readonly text: {
    readonly observedPattern: string;
    readonly baseline: string;
    readonly recommendation: string;
    readonly trialMetric: string;
    readonly limitations: string;
  } | null;
  readonly evidence: readonly ProofView[];
  readonly history: readonly {
    readonly reviewId: string;
    readonly revision: number;
    readonly decision: CoachingReviewDecision;
    readonly reviewerActorId: string;
    readonly reason: string;
    readonly decidedAt: string;
  }[];
  readonly reviewable: boolean;
  readonly editable: boolean;
  readonly proposedOwnerActorId?: string;
  readonly versions: readonly VersionView[];
}

/**
 * One proposal revision, or a redacted shell of it.
 *
 * The draft is one text citing several cases, so it is published whole or not at all. When
 * any supporting case is unreadable the console still shows the proposal's state, pattern
 * and revision — the facts a reviewer needs to know it exists — and no draft text, no
 * evidence and no review action.
 */
export function toProposalView(viewer: AnalyticsViewer, record: ProposalRecord): ProposalView {
  const supportingCaseIds = readableCaseIds(viewer, record.revision.supportingCases);
  const withheldSupportingCases = record.revision.supportingCases.length - supportingCaseIds.length;
  const readable = withheldSupportingCases === 0 && supportingCaseIds.length > 0 &&
    record.revision.evidence.length > 0 &&
    record.revision.evidence.every((pointer) => pointer.sourceVersion !== 'restricted');
  const isAuthor = viewer.principal.actor.actorId === record.proposal.submitterActorId;
  const canReview = !isAuthor && hasAnalyticsCapability(viewer.capabilities, 'coaching_review');

  return {
    proposalId: record.proposal.proposalId,
    state: record.proposal.state,
    revision: record.proposal.revision,
    patternId: record.proposal.patternId,
    patternVersion: record.proposal.patternVersion,
    reasonCode: record.proposal.reasonCode,
    window: record.proposal.window,
    evidenceGeneration: record.evidenceGeneration,
    ...(readable && record.evidenceRevision !== undefined ? { evidenceRevision: record.evidenceRevision } : {}),
    driver: record.driver === null ? null : toDriverView(viewer, record.driver),
    supportingCaseIds,
    withheldSupportingCases,
    text: readable
      ? {
          observedPattern: record.revision.observedPattern,
          baseline: record.revision.baseline,
          recommendation: record.revision.recommendation,
          trialMetric: record.revision.trialMetric,
          limitations: record.revision.limitations,
        }
      : null,
    evidence: readable ? record.revision.evidence.map(toProofView) : [],
    history: record.history.map((review) => ({
      reviewId: review.reviewId,
      revision: review.revision,
      decision: review.decision,
      reviewerActorId: review.reviewerActorId,
      reason: canReadReviewRationale(viewer, record.historySources?.get(review.reviewId)) ? review.reason : '',
      decidedAt: review.decidedAt,
    })),
    ...(readable && record.revision.proposedOwnerActorId !== undefined
      ? { proposedOwnerActorId: record.revision.proposedOwnerActorId } : {}),
    editable: readable && record.evidenceRevision !== undefined && isAuthor &&
      hasAnalyticsCapability(viewer.capabilities, 'coaching_author') && record.proposal.state === 'edits_requested',
    reviewable:
      canReview &&
      readable &&
      record.evidenceRevision !== undefined &&
      record.proposal.state !== 'accepted' &&
      record.proposal.state !== 'rejected' &&
      record.proposal.state !== 'superseded' &&
      record.proposal.revision === record.revision.revision,
    versions: record.versions.map(toVersionView),
  };
}

function canReadReviewRationale(
  viewer: AnalyticsViewer,
  sources: { readonly caseIds: readonly string[]; readonly retained: boolean } | undefined,
): boolean {
  return sources?.retained === true && sources.caseIds.length > 0 &&
    readableCaseIds(viewer, sources.caseIds).length === sources.caseIds.length;
}

/** The subject of a detail route, as the service resolves it from the path. */
export type SubjectRef =
  | { readonly kind: 'case'; readonly caseId: string }
  | { readonly kind: 'provisional'; readonly messageId: string };

export function subjectOf(ref: SubjectRef, companyId: string): AnalyticsSubject {
  return ref.kind === 'case'
    ? { kind: 'case', companyId, caseId: ref.caseId }
    : { kind: 'provisional', companyId, messageId: ref.messageId };
}
