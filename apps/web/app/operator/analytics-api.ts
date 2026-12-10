/**
 * Server-side client for the Coach analytics endpoints.
 *
 * The view shapes mirror `apps/api/src/analytics/http/views.ts` field for field, so a change
 * on either side is a one-line diff. Only the fields these routes render are declared, and
 * every one of them was authorized by the API before it was serialized: a case id that
 * appears here is a case this session may read.
 *
 * Loaders and actions run on the server, so the bearer token from the operator cookie never
 * reaches the browser, and nothing here invents an identity or a company.
 */
import type { ApiResult } from './api';
import { request } from './api';
import type { Tone } from './format';

export type ReadinessState = 'ready' | 'stale' | 'incomplete' | 'paused';

export type ShadowState = 'excluded' | 'hold' | 'no_unit' | 'pending' | 'eligible' | 'retracted';

export type TopicState = 'assigned' | 'unknown' | 'ambiguous' | 'insufficient';

export interface VersionView {
  readonly kind: 'rubric' | 'taxonomy' | 'agreement' | 'projection';
  readonly id: string;
  readonly version: string;
  readonly effectiveFrom: string;
}

export interface ReadinessView {
  readonly asOf: string;
  readonly state: ReadinessState;
  readonly reasons: readonly string[];
  readonly inventoryComplete: boolean;
  readonly counts: {
    readonly cases: number;
    readonly provisional: number;
    readonly pendingWork: number;
    readonly unconsumedChanges: number;
  };
}

export interface CoverageCountView {
  readonly total: number;
  readonly scored: number;
  readonly pending: number;
  readonly unscored: readonly { readonly reason: string; readonly count: number }[];
}

export interface CoverageView {
  readonly interval: { readonly from: string; readonly to: string };
  readonly cases: CoverageCountView & {
    readonly byChannel: Readonly<Record<string, number>>;
    readonly handling: Readonly<Record<string, number>>;
    readonly touchedChannels: readonly { readonly channel: string; readonly count: number }[];
    readonly meanScore: {
      readonly score: number;
      readonly sampleSize: number;
      readonly rubricVersion: string;
    } | null;
  };
  readonly provisional: CoverageCountView;
  readonly combined: { readonly numerator: number; readonly denominator: number };
  readonly backfill: 'complete' | 'partial';
  readonly channels: readonly { readonly channel: string; readonly wired: boolean }[];
}

export interface WindowView {
  readonly label: 'prior' | 'current';
  readonly window: { readonly from: string; readonly to: string };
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

export interface ProofView {
  readonly source: string;
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly span?: { readonly start: number; readonly end: number };
  readonly structured?: Readonly<Record<string, string | number | boolean>>;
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
  readonly examples: readonly {
    readonly caseId: string;
    readonly channel: string;
    readonly workflow: string;
    readonly statement: string;
    readonly proof: readonly ProofView[];
  }[];
  readonly withheldExamples: number;
  readonly controls: readonly {
    readonly kind: 'comparable_without_finding' | 'excluded';
    readonly caseId: string;
    readonly detail: string;
  }[];
  readonly withheldControls: number;
}

export interface TrendView {
  readonly comparable: boolean;
  readonly suppressedBy?: string;
  readonly ready: boolean;
  readonly rankingAllowed: boolean;
  readonly rankingSuppressedBy?: string;
  readonly watermark: string;
  readonly cohortRevision: string;
  readonly thresholds: {
    readonly minCurrentCount: number;
    readonly minCountIncrease: number;
    readonly minShareGainPp: number;
  };
  readonly mapping: { readonly taxonomyId: string; readonly version: string };
  readonly prior: WindowView;
  readonly current: WindowView;
}

export interface ShadowLedgerEntryView {
  readonly caseId: string;
  readonly revision: number;
  readonly state: ShadowState;
  readonly unitCount: 0 | 1;
  readonly gates: readonly string[];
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
  readonly counts: Readonly<Record<ShadowState, number>>;
  readonly currentUnits: number;
  readonly ledger: readonly ShadowLedgerEntryView[];
  readonly withheldEntries: number;
  readonly nextCursor: string | null;
}

export interface ProposalSummaryView {
  readonly proposalId: string;
  readonly state: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly driverTopicId: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly revision: number;
  readonly updatedAt: string;
  readonly supportingCaseIds: readonly string[];
  readonly withheldSupportingCases: number;
  readonly reviewable: boolean;
}

export interface OverviewView {
  readonly asOf: string;
  readonly readiness: ReadinessView;
  readonly interval: { readonly from: string; readonly to: string };
  readonly versions: readonly VersionView[];
  readonly coverage: CoverageView;
  readonly trend: TrendView;
  readonly drivers: readonly DriverView[];
  readonly shadow: ShadowView;
  readonly proposals: readonly ProposalSummaryView[];
  readonly nextProposalCursor: string | null;
}

export interface CriterionView {
  readonly criterionId: string;
  readonly state: 'scored' | 'unknown' | 'inapplicable';
  readonly score?: 0 | 1 | 2;
  readonly reason: string;
  readonly messageId?: string;
  readonly evidence: readonly ProofView[];
}

export interface AssessmentView {
  readonly assessmentId: string;
  readonly revision: number;
  readonly reviewRevision: number;
  readonly kind: string;
  readonly state: string;
  readonly rubric: { readonly id: string; readonly version: string };
  readonly evaluator: { readonly build: string; readonly rulesVersion: string; readonly language: string; readonly projectionVersion?: string };
  readonly asOf: string;
  readonly evaluatedAt: string;
  readonly total:
    | { readonly kind: 'scored'; readonly score: number }
    | { readonly kind: 'unscored'; readonly reason: string };
  readonly findings: readonly CriterionView[];
}

export interface SubjectView {
  readonly subject:
    | { readonly kind: 'case'; readonly caseId: string }
    | { readonly kind: 'provisional'; readonly messageId: string };
  readonly asOf: string;
  readonly stale: boolean;
  readonly evidenceGeneration: number;
  readonly handling: string | null;
  readonly assessment: AssessmentView | null;
  readonly assignment: {
    readonly assignmentId: string;
    readonly revision: number;
    readonly state: TopicState;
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
  } | null;
  readonly overrides: readonly {
    readonly overrideId: string;
    readonly effective: boolean;
    readonly state: TopicState;
    readonly topicId?: string;
    readonly reason: string;
    readonly authorActorId: string;
    readonly createdAt: string;
  }[];
  readonly holds: readonly {
    readonly holdId: string;
    readonly messageId: string;
    readonly state: 'open' | 'cleared' | 'excluded';
    readonly openedAt: string;
    readonly dispositionRevision: number;
    readonly dispositionedAt?: string;
    readonly deliveryAuthenticated: boolean;
  }[];
  readonly entitlement: {
    readonly entitlementKey: string;
    readonly state: ShadowState;
    readonly unitCount: 0 | 1;
    readonly revision: number;
    readonly agreementVersion: string;
    readonly observationDeadline?: string;
    readonly updatedAt: string;
  } | null;
  readonly ledger: readonly ShadowLedgerEntryView[];
  readonly reviews: readonly {
    readonly reviewId: string;
    readonly revision: number;
    readonly disposition: string;
    readonly reason: string;
    readonly reviewerActorId: string;
    readonly evidenceGeneration: number;
    readonly decidedAt: string;
    readonly publication?:
      | { readonly state: 'published'; readonly assessmentId: string }
      | { readonly state: 'queued' | 'exhausted' | 'stale' };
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

export interface ProposalView {
  readonly proposalId: string;
  readonly state: string;
  readonly revision: number;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly evidenceGeneration: number;
  readonly evidenceRevision?: string;
  readonly driver: DriverView | null;
  readonly supportingCaseIds: readonly string[];
  readonly withheldSupportingCases: number;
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
    readonly decision: string;
    readonly reviewerActorId: string;
    readonly reason: string;
    readonly decidedAt: string;
  }[];
  readonly reviewable: boolean;
  readonly editable: boolean;
  readonly proposedOwnerActorId?: string;
  readonly versions: readonly VersionView[];
}

export interface ReviewReceiptView {
  readonly kind: string;
  readonly recordId: string;
  readonly revision: number;
  readonly state: string;
  readonly decidedAt: string;
  readonly actorId: string;
  readonly replayed: boolean;
}

/** A report interval the console asks for, as two UTC instants. */
export interface ReportInterval {
  readonly from: string;
  readonly to: string;
}

export function loadReadiness(token: string): Promise<ApiResult<ReadinessView>> {
  return request<ReadinessView>(token, '/analytics/readiness');
}

export function loadOverview(
  token: string,
  interval: ReportInterval,
  cursor?: string,
): Promise<ApiResult<OverviewView>> {
  const query = new URLSearchParams({ from: interval.from, to: interval.to });
  if (cursor !== undefined) query.set('cursor', cursor);
  return request<OverviewView>(token, `/analytics/overview?${query.toString()}`);
}

export function loadSubject(token: string, caseId: string): Promise<ApiResult<SubjectView>> {
  return request<SubjectView>(token, `/analytics/cases/${encodeURIComponent(caseId)}`);
}

export function loadProvisional(token: string, messageId: string): Promise<ApiResult<SubjectView>> {
  return request<SubjectView>(token, `/analytics/provisional/${encodeURIComponent(messageId)}`);
}

export function loadProposal(token: string, proposalId: string): Promise<ApiResult<ProposalView>> {
  return request<ProposalView>(token, `/analytics/proposals/${encodeURIComponent(proposalId)}`);
}

/** The fields every review command binds: exact revision, generation, and a request key. */
export interface ReviewBinding {
  readonly revision: number;
  readonly evidenceGeneration: number;
  readonly requestKey: string;
  readonly reason: string;
}

export function reviewAssessment(
  token: string,
  caseId: string,
  binding: ReviewBinding & {
    readonly assessmentId: string;
    readonly disposition: 'affirmed' | 'corrected' | 'insufficient_evidence' | 'disputed' | 'regrade_requested';
    readonly correction?: {
      readonly kind: 'customer_deadline_reversed';
      readonly messageId: string;
      readonly sourceVersion: string;
    };
    readonly targetRubric?: { readonly id: string; readonly version: string };
  },
): Promise<ApiResult<ReviewReceiptView>> {
  return request<ReviewReceiptView>(token, `/analytics/cases/${encodeURIComponent(caseId)}/assessment-reviews`, {
    method: 'POST',
    body: JSON.stringify(binding),
  });
}

export function overrideTopic(
  token: string,
  caseId: string,
  binding: ReviewBinding & { readonly state: TopicState; readonly topicId?: string },
): Promise<ApiResult<ReviewReceiptView>> {
  return request<ReviewReceiptView>(token, `/analytics/cases/${encodeURIComponent(caseId)}/topic-overrides`, {
    method: 'POST',
    body: JSON.stringify(binding),
  });
}

export function disposeHold(
  token: string,
  caseId: string,
  holdId: string,
  binding: ReviewBinding & {
    readonly disposition:
      | 'clear_harmless'
      | 'clear_corroborated'
      | 'exclude_transfer_request'
      | 'exclude_wrong_effect'
      | 'remain_disputed';
  },
): Promise<ApiResult<ReviewReceiptView>> {
  return request<ReviewReceiptView>(
    token,
    `/analytics/cases/${encodeURIComponent(caseId)}/holds/${encodeURIComponent(holdId)}/dispositions`,
    { method: 'POST', body: JSON.stringify(binding) },
  );
}

export function reviseProposal(
  token: string,
  proposalId: string,
  binding: Omit<ReviewBinding, 'reason'> & {
    readonly evidenceRevision: string; readonly recommendation: string; readonly trialMetric: string;
  },
): Promise<ApiResult<ReviewReceiptView>> {
  return request<ReviewReceiptView>(token, `/analytics/proposals/${encodeURIComponent(proposalId)}/revisions`, {
    method: 'POST',
    body: JSON.stringify(binding),
  });
}

export function reviewProposal(
  token: string,
  proposalId: string,
  binding: ReviewBinding & { readonly decision: 'accept' | 'reject' | 'request_edits'; readonly evidenceRevision: string },
): Promise<ApiResult<ReviewReceiptView>> {
  return request<ReviewReceiptView>(token, `/analytics/proposals/${encodeURIComponent(proposalId)}/reviews`, {
    method: 'POST',
    body: JSON.stringify(binding),
  });
}

/** Wording for a refused review, so the console never reports an uncommitted decision as done. */
export function reviewFailureTone(result: Extract<ApiResult<unknown>, { readonly ok: false }>): Tone {
  if (result.status === 409) return 'warning';
  return 'danger';
}
