/**
 * The evaluator's publication store: claim, read, publish.
 *
 * Every method runs in one caller-opened PostgreSQL transaction and answers one question,
 * so the worker that drives it has a legible lifecycle:
 *
 *   1. `claim` — one write transaction takes the next due work item with a lease, a
 *      generation and an attempt. It commits before anything is read.
 *   2. `readSnapshot` — one repeatable-read transaction takes the ServiceCase write lock the
 *      coordination writers take, then reads everything the evaluation needs from that
 *      instant. The case-wide merchant-effect check runs through the injected
 *      `merchantEffect` port, so it runs inside this transaction and under that lock, for
 *      every run of the case, even when Team processing is disabled.
 *   3. the worker evaluates outside every transaction, from the snapshot alone.
 *   4. `publish*` — one write transaction inserts the result revision, its bounded
 *      citations, the audit revision and the entitlement projection, and settles the work
 *      item. Settling is a compare-and-swap on the lease token, the work generation and the
 *      subject's deletion epoch, so a worker whose input changed, or whose sources were
 *      deleted, loses publication rights and the whole transaction rolls back.
 *
 * The store checks publication contracts and fences worker results. An adjudicated QA
 * correction also re-derives the bound change from the parent and retained evidence at
 * snapshot and publication.
 */
import { randomUUID } from 'node:crypto';

import { Prisma, type PrismaClient } from '@prisma/client';

import type {
  AnalyticsComponent,
  AnalyticsDefinitionPin,
  AnalyticsEvidencePointer,
  AnalyticsEvaluator,
  AnalyticsLifecycleEvent,
  AnalyticsReasonCode,
  AnalyticsRetention,
  AnalyticsSubject,
  BookingAgreementVersion,
  CoachingProposalRevision,
  DispatchAuthorization,
  ObservationClock,
  QaAssessmentTotal,
  QaCriterionFinding,
  ReplyBasis,
  ResolutionHold,
  RubricVersion,
  ShadowAuthority,
  ShadowDecisionState,
  ShadowGate,
  TaxonomyVersion,
  TopicAssignment,
  TurnProvenance,
} from '@teekirol/shared-types';
import {
  analyticsEvidencePointerSchema,
  bookingAgreementVersionSchema,
  coachingProposalRevisionSchema,
  parametersDigest,
  qaAssessmentSchema,
  qaCorrectionPayloadSchema,
  rubricVersionSchema,
  shadowEntitlementKey,
  shadowOutcomeDecisionSchema,
  taxonomyVersionSchema,
  topicAssignmentSchema,
  verifyAssessmentTotal,
} from '@teekirol/shared-types';

import { DEFAULT_CLAIM_LEASE_MS, assertCompany, type RepositoryContext } from '../context.js';
import { toIso } from '../contract.js';
import { ConciergePersistenceError, contractViolation, notFound, stale } from '../errors.js';
import { createCoordinationCaseRepository } from '../coordination/case.js';
import { createCoordinationRepositories, type CoordinationRepositories } from '../coordination/scope.js';
import {
  appendLifecycleEvent,
  findDispatchAuthorizationForOperation,
  listLifecycleEvents,
  listOpenHolds,
  listTurnProvenance,
} from './capture.js';
import { deriveQaCorrection, type QaCorrectionResult } from './qa-correction.js';
import { createQueries } from './queries.js';
import { toReplyBasis, type ReplyBasisRow } from './records.js';
import { createRetention } from './retention.js';

// ---------------------------------------------------------------------------
// Merchant effect
// ---------------------------------------------------------------------------

/**
 * The case-wide merchant-effect check, injected.
 *
 * The rule that decides what still counts as a potentially effective send lives beside the
 * coordinator that takes the same lock (`merchantEffectBlocker` in
 * `apps/api/src/coordination/service.ts`). This package cannot import it — that would point
 * the database layer at the API — so the composition hands it in. Its shape is structurally
 * identical, so the wiring is `{ read: merchantEffectBlocker }` and nothing else.
 *
 * A store without the port reports an unreadable delivery history, which holds eligibility
 * instead of releasing it.
 */
export interface EvaluationMerchantEffectPort {
  read(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly coordination: CoordinationRepositories;
  }): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/** One work item, claimed with a lease the publisher must still hold. */
export interface EvaluationClaim {
  readonly companyId: string;
  readonly workItemId: string;
  readonly subjectId: string;
  readonly subject: AnalyticsSubject;
  readonly component: AnalyticsComponent;
  /** The input generation the claimant must still hold when it publishes. */
  readonly generation: number;
  /** The deletion epoch the claimant read; a later epoch fences the publication. */
  readonly deletionEpoch: number;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
  readonly claimedAt: string;
  readonly authorizationReviewId?: string;
}

export interface ClaimWorkInput {
  readonly component: AnalyticsComponent;
  readonly claimedBy: string;
  readonly leaseMs: number;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/** One message of the ticket, in canonical `(createdAt, messageId)` order. */
export interface SnapshotTurn {
  readonly messageId: string;
  readonly inReplyToMessageId?: string;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: string;
  readonly contentKind: string;
  readonly createdAt: string;
  /** Canonical rank; page order breaks ties by id, so two turns never share one. */
  readonly sequence: number;
  readonly resolutionClaimKind: string | null;
  /**
   * The structured claim the reply was written with, when it carried one. It is claim
   * metadata, not a transcript: the reference a reply named is compared against what its
   * producer had observed, and the comparison is what the accuracy criterion grades.
   */
  readonly resolutionClaim: unknown;
  /**
   * The stored body, read only so the evaluator can derive a bounded citation from it. It
   * is never written to a derived table: a publication cites a span or structured fields.
   */
  readonly text: string;
  /** False when a voice transcript withheld or truncated this turn. */
  readonly contentComplete: boolean;
  readonly provenance: TurnProvenance | null;
  readonly replyBasis: ReplyBasis | null;
}

/** One business operation of the case, with the proposal and confirmation it belongs to. */
export interface SnapshotOperation {
  readonly operationId: string;
  readonly operationKey: string;
  readonly parametersDigest: string;
  readonly action: string;
  readonly proposalId: string;
  readonly workflow: string;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly lastReconciledAt: string | null;
  readonly status: string;
  readonly statusDetail: string;
  readonly externalReference: string | null;
  readonly requiresReconciliation: boolean;
  /** The confirmed proposal parameters as stored. Booking values, never transcript text. */
  readonly proposalParameters: unknown;
  readonly confirmation: {
    readonly confirmationId: string;
    readonly confirmedByActorId: string;
    readonly confirmedByKind: string;
    readonly parametersDigest: string;
    readonly confirmedAt: string;
  } | null;
  readonly attempts: readonly {
    readonly attemptNumber: number;
    readonly startedAt: string;
    readonly finishedAt: string | null;
    readonly outcome: string;
  }[];
  /** The binding the dispatch guard proved, or null when the deployment never wrote one. */
  readonly dispatchAuthorization: DispatchAuthorization | null;
}

/** The case gate state, read under the lock the coordination writers take. */
export interface SnapshotCase {
  readonly caseId: string;
  readonly status: string;
  readonly workflow: string;
  readonly primaryChannel: string;
  readonly ownerKind: 'automation' | 'operator';
  readonly ownerId: string | null;
  readonly automationPaused: boolean;
  readonly verificationStatus: string;
  readonly verificationExpiresAt: string;
  readonly handoffOwnsCase: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SnapshotHandoff {
  readonly handoffId: string;
  readonly status: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly acceptedAt: string | null;
  readonly completedAt: string | null;
}

/** One post-resolution hold, with the disposition an authorized reviewer recorded. */
export interface SnapshotHold extends ResolutionHold {
  /** The disposition kind of the deciding revision, or null while nothing was decided. */
  readonly dispositionKind: string | null;
  readonly dispositionRecordedAt?: string;
}

/** The current entitlement projection and the decision it points at. */
export interface SnapshotEntitlement {
  readonly entitlementKey: string;
  readonly state: string;
  readonly unitCount: number;
  readonly revision: number;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly observationDeadline: string | null;
  readonly currentDecisionId: string | null;
  /** The current decision's own state and clock, so a retraction is decided from it. */
  readonly decisionState: string | null;
  readonly decisionUnitCount: number | null;
  readonly decisionInputDigest: string | null;
  readonly observationStartsAt: string | null;
}

/** The policy decision and any approval the contemporaneous policy required. */
export interface SnapshotPolicyDecision {
  readonly decisionId: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly outcome: string;
  readonly approvalRequired: boolean;
}

export interface SnapshotApproval {
  readonly approvalId: string;
  readonly decisionId: string;
  readonly status: string;
}

/** Why a snapshot cannot support a decision, in the vocabulary the report prints. */
export type SnapshotIncomplete =
  | 'transcript_truncated'
  | 'lifecycle_over_limit'
  | 'source_expired'
  | 'reply_source_expired'
  | 'merchant_history_unreadable'
  | 'retention_unscheduled'
  | 'subject_retired'
  | 'subject_moved_while_reading';

export interface EvaluationSnapshot {
  readonly subjectId: string;
  readonly subject: AnalyticsSubject;
  readonly caseId: string | null;
  readonly messageId: string | null;
  readonly channel: string;
  readonly firstSeenAt: string;
  readonly generation: number;
  readonly deletionEpoch: number;
  readonly retired: boolean;
  readonly caseCreatedAt: string | null;
  readonly asOf: string;
  readonly case: SnapshotCase | null;
  readonly turns: readonly SnapshotTurn[];
  readonly operations: readonly SnapshotOperation[];
  readonly handoffs: readonly SnapshotHandoff[];
  readonly openHolds: readonly ResolutionHold[];
  /** Every hold of the case, with the disposition that closed it, when one did. */
  readonly holds: readonly SnapshotHold[];
  readonly lifecycle: readonly AnalyticsLifecycleEvent[];
  /** How many turns carry recorded authorship; zero means a pre-capture ticket. */
  readonly provenanceTurns: number;
  readonly entitlement: SnapshotEntitlement | null;
  readonly policyDecisions: readonly SnapshotPolicyDecision[];
  readonly approvals: readonly SnapshotApproval[];
  /** Sends of any run that may still reach the merchant; null when unreadable. */
  readonly merchantOutstanding: number | null;
  /** The coordination module's own refusal sentence, when it named one. */
  readonly merchantBlocker: string | null;
  readonly incomplete: readonly SnapshotIncomplete[];
  readonly qaRubricPin?: {
    readonly id: string;
    readonly version: string;
    readonly digest: string;
    readonly authorization?:
      | { readonly reviewId: string; readonly parentAssessmentId: string; readonly kind: 'regrade' }
      | { readonly reviewId: string; readonly parentAssessmentId: string; readonly kind: 'correction'; readonly result: QaCorrectionResult };
  };
  readonly definitions: {
    readonly rubrics: readonly RubricVersion[];
    readonly taxonomies: readonly TaxonomyVersion[];
    readonly agreements: readonly BookingAgreementVersion[];
  };
  readonly retention: AnalyticsRetention | null;
}

export interface EvaluationSnapshotLimits {
  readonly pageSize?: number;
  readonly maxMessages?: number;
  readonly maxPages?: number;
}

const DEFAULT_SNAPSHOT_LIMITS: Required<EvaluationSnapshotLimits> = {
  pageSize: 500,
  maxMessages: 5_000,
  maxPages: 40,
};

// ---------------------------------------------------------------------------
// Publication inputs
// ---------------------------------------------------------------------------

/** Who established a published revision, and why. It is carried into the audit row. */
export interface PublicationAudit {
  readonly authority: string;
  readonly actorId?: string;
  readonly reasonCode: string;
  readonly reason?: string;
}

export interface AssessmentPublicationInput {
  readonly claim: EvaluationClaim;
  readonly language: string;
  readonly evaluator: AnalyticsEvaluator;
  readonly definitions: AnalyticsDefinitionPin;
  /** The rubric weights the total was computed with; the store re-checks the total. */
  readonly weights: Readonly<Record<string, number>>;
  readonly findings: readonly QaCriterionFinding[];
  readonly total: QaAssessmentTotal;
  readonly inputDigest: string;
  readonly asOf: string;
  readonly evaluatedAt: string;
  readonly citations: readonly AnalyticsEvidencePointer[];
  readonly audit: PublicationAudit;
}

export interface TopicPublicationInput {
  readonly claim: EvaluationClaim;
  readonly definitions: AnalyticsDefinitionPin;
  readonly rulesVersion: string;
  readonly inputDigest: string;
  readonly state: TopicAssignment['state'];
  readonly primaryTopicId?: string;
  readonly unknownReason?: TopicAssignment['unknownReason'];
  readonly candidates: TopicAssignment['candidates'];
  readonly secondaryTopicIds?: readonly string[];
  readonly assignedAt: string;
  readonly citations: readonly AnalyticsEvidencePointer[];
  readonly audit: PublicationAudit;
}

export interface ShadowDecisionPublicationInput {
  readonly claim: EvaluationClaim;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly ruleVersion: string;
  readonly configVersion: string;
  readonly inputDigest: string;
  readonly state: ShadowDecisionState;
  readonly unitCount: 0 | 1;
  readonly gates: readonly ShadowGate[];
  readonly reasons: readonly AnalyticsReasonCode[];
  readonly observation?: ObservationClock;
  readonly observationHours?: number;
  readonly authority?: ShadowAuthority;
  readonly asOf: string;
  readonly evaluatedAt: string;
  readonly recordedAt: string;
  readonly citations: readonly AnalyticsEvidencePointer[];
  readonly audit: PublicationAudit;
}

/**
 * One fee-pattern proposal revision, as the producer knows it.
 *
 * The proposal id, its revision number and the creation instant are assigned by the store,
 * not by the caller: a second submission for the same pattern, window and version therefore
 * arrives as a new revision of the same proposal instead of a second proposal.
 */
export type PatternEvidenceRevisionDraft = Omit<
  CoachingProposalRevision,
  'companyId' | 'proposalId' | 'revision' | 'createdAt'
>;

/** One fee-pattern proposal revision, with the cases and evidence it cites. */
export interface PatternEvidenceInput {
  readonly companyId: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly definitions: AnalyticsDefinitionPin;
  readonly submitterActorId: string;
  readonly revision: PatternEvidenceRevisionDraft;
  readonly audit: PublicationAudit;
}

export interface SettleFailureInput {
  readonly claim: EvaluationClaim;
  readonly error: string;
}

export interface SettleWithoutResultInput {
  readonly claim: EvaluationClaim;
  readonly outcome: 'unscored' | 'exhausted';
  readonly reason: string;
}

export interface RedriveInput {
  readonly workItemId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly at: string;
}

/** Counts a report prints per component, split by the state the work is really in. */
export interface EvaluationComponentCounts {
  readonly component: AnalyticsComponent;
  readonly total: number;
  /** Due now: `pending` and `retrying` past their `nextEligibleAt`. */
  readonly pending: number;
  /** Queued for later: an observation deadline or a retry backoff. */
  readonly scheduled: number;
  /** Claimed and still inside its lease. */
  readonly claimed: number;
  /** Claimed but the lease expired: a worker is gone. */
  readonly stale: number;
  /** The subject generation moved past the generation this item pins. */
  readonly dirty: number;
  readonly done: number;
  readonly unscored: number;
  readonly exhausted: number;
}

export interface EvaluationCounts {
  readonly at: string;
  readonly components: readonly EvaluationComponentCounts[];
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export interface AnalyticsEvaluationStore {
  claim(input: ClaimWorkInput): Promise<EvaluationClaim | null>;
  readSnapshot(input: { readonly claim: EvaluationClaim }): Promise<EvaluationSnapshot>;
  publishAssessment(input: AssessmentPublicationInput): Promise<{ assessmentId: string; revision: number }>;
  publishTopicAssignment(input: TopicPublicationInput): Promise<{ assignmentId: string; revision: number }>;
  publishShadowDecision(input: ShadowDecisionPublicationInput): Promise<{
    decisionId: string;
    revision: number;
    state: ShadowDecisionState;
  }>;
  recordPatternEvidence(input: PatternEvidenceInput): Promise<{
    proposalId: string;
    revision: number;
    created: boolean;
  }>;
  settleFailure(input: SettleFailureInput): Promise<{ state: 'retrying' | 'exhausted' }>;
  discardStaleQaAuthorization(claim: EvaluationClaim): Promise<void>;
  settleWithoutResult(input: SettleWithoutResultInput): Promise<void>;
  sweepExpiredLeases(input?: { readonly at?: string; readonly limit?: number }): Promise<{
    retrying: number;
    exhausted: number;
  }>;
  sweepDueDeadlines(input?: { readonly at?: string; readonly limit?: number }): Promise<{ requeued: number }>;
  counts(input?: { readonly at?: string }): Promise<EvaluationCounts>;
  redrive(input: RedriveInput): Promise<void>;
  recordLifecycle(input: RecordLifecycleInput): Promise<{ eventId: string; created: boolean }>;
}

export interface RecordLifecycleInput {
  readonly eventId: string;
  readonly caseId: string;
  readonly kind: AnalyticsLifecycleEvent['kind'];
  readonly authority: string;
  readonly actorId?: string;
  readonly reasonCode: string;
  readonly reason?: string;
  readonly effectiveAt: string;
  readonly recordedAt: string;
  readonly citations?: readonly AnalyticsEvidencePointer[];
}

export interface CreateAnalyticsEvaluationStoreOptions {
  readonly merchantEffect?: EvaluationMerchantEffectPort;
  readonly snapshot?: EvaluationSnapshotLimits;
}

/** Retry delays after the initial failure: one, two and four minutes. */
export const EVALUATION_RETRY_DELAYS_MS: readonly number[] = [60_000, 120_000, 240_000];

/** The delay before the next attempt, or null when the attempt budget is spent. */
export function evaluationRetryDelayMs(attemptCount: number): number | null {
  return EVALUATION_RETRY_DELAYS_MS[attemptCount - 1] ?? null;
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

interface SubjectRow {
  readonly subjectId: string;
  readonly subjectKind: 'case' | 'provisional';
  readonly caseId: string | null;
  readonly messageId: string | null;
  readonly channel: string;
  readonly caseCreatedAt: Date | null;
  readonly firstSeenAt: Date;
  readonly sourceGeneration: number;
  readonly deletionEpoch: number;
  readonly retiredAt: Date | null;
}

interface MessageRow {
  readonly messageId: string;
  readonly inReplyToMessageId: string | null;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: string;
  readonly contentKind: string;
  readonly createdAt: Date;
  readonly resolutionClaimKind: string | null;
  readonly resolutionClaim: unknown;
  readonly text: string;
}

interface OperationRow {
  readonly operationId: string;
  readonly operationKey: string;
  readonly parametersDigest: string;
  readonly status: string;
  readonly statusDetail: string;
  readonly externalReference: string | null;
  readonly requiresReconciliation: boolean;
  readonly action: string;
  readonly proposalId: string;
  readonly workflow: string;
  readonly requestedAt: Date;
  readonly updatedAt: Date;
  readonly lastReconciledAt: Date | null;
  readonly proposalParameters: unknown;
  readonly confirmationId: string | null;
  readonly confirmationActorId: string | null;
  readonly confirmationKind: string | null;
  readonly confirmationDigest: string | null;
  readonly confirmedAt: Date | null;
}

interface AttemptRow {
  readonly operationId: string;
  readonly attemptNumber: number;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly outcome: string;
}

interface HandoffRow {
  readonly handoffId: string;
  readonly status: string;
  readonly reason: string;
  readonly createdAt: Date;
  readonly acceptedAt: Date | null;
  readonly completedAt: Date | null;
}

interface RubricRow {
  readonly companyId: string;
  readonly rubricId: string;
  readonly version: string;
  readonly status: string;
  readonly ownerActorId: string;
  readonly languages: string[] | null;
  readonly workflows: string[] | null;
  readonly criteria: unknown;
  readonly definitionDigest: string;
  readonly effectiveFrom: Date;
  readonly effectiveTo: Date | null;
  readonly publishedAt: Date | null;
  readonly createdAt: Date;
}

interface TaxonomyRow {
  readonly companyId: string;
  readonly taxonomyId: string;
  readonly version: string;
  readonly status: string;
  readonly ownerActorId: string;
  readonly languages: string[] | null;
  readonly topics: unknown;
  readonly definitionDigest: string;
  readonly effectiveFrom: Date;
  readonly effectiveTo: Date | null;
  readonly publishedAt: Date | null;
  readonly createdAt: Date;
}

interface AgreementRow {
  readonly companyId: string;
  readonly agreementId: string;
  readonly version: string;
  readonly status: string;
  readonly ownerActorId: string;
  readonly coveredOutcomes: string[] | null;
  readonly observationHours: number;
  readonly requiresHistoricalAuthority: boolean;
  readonly definitionDigest: string;
  readonly effectiveFrom: Date;
  readonly effectiveTo: Date | null;
  readonly publishedAt: Date | null;
  readonly createdAt: Date;
}

interface CaseRow {
  readonly caseId: string;
  readonly status: string;
  readonly workflow: string;
  readonly primaryChannel: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A publication reason, narrowed to the lower_snake_case vocabulary the audit stores. */
function publicationReason(reason: string): string {
  const normalized = reason
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[a-z][a-z0-9_]{2,63}$/.test(normalized) ? normalized : 'evaluation_published';
}

/** A stable, opaque event id derived from what the fact is about. */
function lifecycleEventId(kind: string, parts: Readonly<Record<string, string>>): string {
  const hex = parametersDigest({ kind, ...parts }).replace('sha256:', '');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ---------------------------------------------------------------------------
// The store implementation
// ---------------------------------------------------------------------------

export function createAnalyticsEvaluationStore(
  context: RepositoryContext,
  options: CreateAnalyticsEvaluationStoreOptions = {},
): AnalyticsEvaluationStore {
  const companyId = context.companyId;
  const limits = { ...DEFAULT_SNAPSHOT_LIMITS, ...options.snapshot };
  const queries = createQueries(context);
  const retention = createRetention(context);

  const SUBJECT_COLUMNS = `
    "subjectId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
    "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt", "sourceGeneration",
    "deletionEpoch", "retiredAt"
  `;

  async function readSubjectRow(subjectId: string): Promise<SubjectRow | null> {
    const rows = await context.tx.$queryRawUnsafe<SubjectRow[]>(
      `SELECT ${SUBJECT_COLUMNS} FROM "AnalyticsSubject"
       WHERE "companyId" = $1::uuid AND "subjectId" = $2::uuid`,
      companyId,
      subjectId,
    );
    return rows[0] ?? null;
  }

  async function readSubjectFor(subject: AnalyticsSubject): Promise<SubjectRow | null> {
    const rows = await context.tx.$queryRawUnsafe<SubjectRow[]>(
      `SELECT ${SUBJECT_COLUMNS} FROM "AnalyticsSubject"
       WHERE "companyId" = $1::uuid
         AND ${subject.kind === 'case' ? '"caseId"' : '"messageId"'} = $2::uuid`,
      companyId,
      subject.kind === 'case' ? subject.caseId : subject.messageId,
    );
    return rows[0] ?? null;
  }

  /**
   * Settle a claimed work item, or lose the right to.
   *
   * The update matches only while the caller still holds the lease token it was given, the
   * work generation still equals the subject's current generation, the subject's deletion
   * epoch is the one the caller read, the subject has not been retired, and no explicit deletion
   * epoch covers the subject. A source change, a deletion sweep, an attachment or a deletion
   * therefore rolls the entire publication back.
   *
   * The last clause is what an epoch equality check cannot do: a claimant that started after the
   * deletion holds the new epoch and every number matches, so the tombstone itself has to be
   * tested here, inside the same statement that settles the item.
   */
  async function settleClaim(input: {
    readonly claim: EvaluationClaim;
    readonly outcome: 'done' | 'unscored' | 'exhausted' | 'pending' | 'retrying';
    readonly error: string | null;
    readonly nextEligibleAt: string | null;
    readonly at: string;
    readonly releaseAuthorization?: boolean;
    readonly resetAttempts?: boolean;
  }): Promise<void> {
    const at = new Date(input.at);
    const rows = await context.tx.$queryRaw<{ workItemId: string }[]>`
      UPDATE "AnalyticsWorkItem" w
      SET "state" = ${input.outcome}::"AnalyticsWorkState",
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "claimedBy" = NULL,
          "authorizationReviewId" = CASE WHEN ${input.releaseAuthorization ?? false}
            THEN NULL ELSE w."authorizationReviewId" END,
          "attemptCount" = CASE WHEN ${input.resetAttempts ?? false} THEN 0 ELSE w."attemptCount" END,
          "lastError" = ${input.error},
          "nextEligibleAt" = ${input.nextEligibleAt === null ? null : new Date(input.nextEligibleAt)}::timestamptz,
          "completedAt" = ${input.outcome === 'done' || input.outcome === 'unscored' || input.outcome === 'exhausted' ? at : null}::timestamptz,
          "updatedAt" = ${at}::timestamptz
      FROM "AnalyticsSubject" s
      WHERE w."companyId" = ${companyId}::uuid
        AND w."workItemId" = ${input.claim.workItemId}::uuid
        AND w."leaseToken" = ${input.claim.leaseToken}::uuid
        AND w."leaseExpiresAt" > ${context.clock()}::timestamptz
        AND w."generation" = ${input.claim.generation}
        AND w."authorizationReviewId" IS NOT DISTINCT FROM ${input.claim.authorizationReviewId ?? null}::uuid
        AND w."subjectId" = ${input.claim.subjectId}::uuid
        AND w."component" = ${input.claim.component}::"AnalyticsComponent"
        AND w."state" = 'claimed'
        AND s."companyId" = w."companyId"
        AND s."subjectId" = w."subjectId"
        AND s."sourceGeneration" = w."generation"
        AND s."deletionEpoch" = ${input.claim.deletionEpoch}
        AND s."retiredAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "AnalyticsDeletionFence" d
          WHERE d."companyId" = s."companyId"
            AND d."scope" <> 'expired_sources'
            AND (
              d."scope" = 'company'
              OR (d."scope" = 'case' AND lower(d."scopeId") = lower(s."caseId"::text))
              OR (d."scope" = 'subject' AND lower(d."scopeId") = lower(s."subjectId"::text))
            )
        )
      RETURNING w."workItemId"
    `;
    if (rows.length === 0) {
      const fence = await retention.readSubjectFence({ subjectId: input.claim.subjectId });
      if (fence !== null && fence.tombstoneEpoch !== null) {
        throw stale(
          'the source of this subject was deleted, so nothing derived from it may be published',
          {
            subjectId: input.claim.subjectId,
            deletionEpoch: fence.tombstoneEpoch,
            scope: fence.tombstoneScope,
          },
        );
      }
      throw stale('the lease, generation or deletion epoch this publication held is stale', {
        workItemId: input.claim.workItemId,
        generation: input.claim.generation,
        deletionEpoch: input.claim.deletionEpoch,
      });
    }
  }

  /**
   * Store the bounded citations a revision rests on.
   *
   * A citation is a pointer, never a copy of the text: source kind, source id, the version
   * that was read, and either a span or the structured fields that were compared. Its expiry
   * comes from the tenant's retention schedule, so a finding never outlives its source. A
   * citation with no schedule fails closed.
   *
   * The insert is conditional on the source still being holdable. A source that is already
   * deleted, or a subject under an explicit tombstone, cannot become evidence again — otherwise a
   * scan that starts after the deletion would recreate the very finding the deletion removed.
   */
  async function persistCitations(input: {
    readonly subjectId: string;
    readonly citations: readonly AnalyticsEvidencePointer[];
    readonly at: string;
    readonly schedule: AnalyticsRetention | null;
    /**
     * What a deleted source means to this caller.
     *
     * A finding may not be published on one (`refuse`): a score whose evidence is gone is not a
     * result. A draft keeps its pointer and stores no link (`skip`), and the read withholds the
     * text, which is how a cached proposal revision is blocked until it is recomputed.
     */
    readonly onDeleted: 'refuse' | 'skip';
  }): Promise<number> {
    if (input.citations.length === 0) return 0;
    if (input.schedule === null) {
      throw contractViolation(
        'the tenant has no retention schedule, so a finding with citations cannot be published',
        { subjectId: input.subjectId },
      );
    }
    const at = new Date(input.at);
    let stored = 0;
    // One source cited by several findings is one link: the second citation names the same row, and
    // writing it twice would give one loss two lifetimes to expire on.
    const seen = new Set<string>();
    for (const candidate of input.citations) {
      const pointer = analyticsEvidencePointerSchema.parse(candidate);
      const key = `${pointer.source}:${pointer.sourceId.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const days =
        pointer.source === 'case_message' ? input.schedule.sourceDays : input.schedule.derivedDays;
      const retentionMs = days * 24 * 60 * 60 * 1000;
      /*
       * A lifetime is counted from the source's own instant, never from when this publication
       * happened to run. A message is dated by the version it cites; a dispatch is dated by the
       * immutable `dispatchAt` the guard proved, so replaying the same proof cannot extend it. Any
       * other derived source is dated by this run, which is the only instant it carries.
       */
      const dispatchAt = (pointer.structured as { dispatchAt?: unknown } | undefined)?.dispatchAt;
      const sourceDate =
        pointer.source === 'case_message'
          ? Date.parse(pointer.sourceVersion)
          : (pointer.source === 'dispatch_authorization' || pointer.source === 'confirmation') && typeof dispatchAt === 'string'
            ? Date.parse(dispatchAt)
            : Number.NaN;
      const expiresAt = new Date((Number.isFinite(sourceDate) ? Math.min(sourceDate, at.getTime()) : at.getTime()) + retentionMs);
      if (expiresAt <= context.clock() && input.onDeleted === 'skip') continue;
      if (expiresAt <= context.clock()) {
        throw stale('the source expired before publication', { subjectId: input.subjectId, sourceId: pointer.sourceId });
      }
      // The two predicates are the fence, evaluated by the statement that writes the row: the
      // source this pointer names has no deletion, and the subject it belongs to is not under an
      // explicit tombstone. Either one makes the insert a no-op.
      const inserted = await context.tx.$queryRaw<{ evidenceId: string }[]>`
        INSERT INTO "AnalyticsEvidenceLink" (
          "evidenceId", "companyId", "subjectId", "source", "sourceId", "sourceVersion",
          "digest", "spanStart", "spanEnd", "structured", "createdAt", "expiresAt"
        )
        SELECT ${randomUUID()}::uuid, ${companyId}::uuid, ${input.subjectId}::uuid,
               ${pointer.source}, ${pointer.sourceId}, ${pointer.sourceVersion},
               ${pointer.digest ?? null},
               ${pointer.span === undefined ? null : pointer.span.start},
               ${pointer.span === undefined ? null : pointer.span.end},
               ${pointer.structured === undefined ? null : JSON.stringify(pointer.structured)}::jsonb,
               ${at}::timestamptz, ${expiresAt}::timestamptz
        WHERE NOT EXISTS (
          SELECT 1 FROM "AnalyticsEvidenceLink" d
          WHERE d."companyId" = ${companyId}::uuid
            AND d."subjectId" = ${input.subjectId}::uuid
            AND (d."deletedAt" IS NOT NULL OR d."expiresAt" <= ${context.clock()}::timestamptz)
            AND d."source" = ${pointer.source}
            AND lower(d."sourceId") = lower(${pointer.sourceId})
        )
          AND NOT EXISTS (
            SELECT 1 FROM "AnalyticsDeletionFence" t
            WHERE t."companyId" = ${companyId}::uuid
              AND t."scope" <> 'expired_sources'
              AND (
                t."scope" = 'company'
                OR (t."scope" = 'case' AND lower(t."scopeId") = (
                  SELECT lower(s."caseId"::text) FROM "AnalyticsSubject" s
                  WHERE s."companyId" = ${companyId}::uuid
                    AND s."subjectId" = ${input.subjectId}::uuid
                ))
                OR (t."scope" = 'subject' AND lower(t."scopeId") = lower(${input.subjectId}))
              )
          )
        RETURNING "evidenceId"
      `;
      if (inserted.length === 0) {
        if (input.onDeleted === 'skip') continue;
        throw stale(
          'the source this citation names was deleted, so the finding that cites it cannot be published',
          {
            subjectId: input.subjectId,
            source: pointer.source,
            sourceId: pointer.sourceId,
          },
        );
      }
      stored += 1;
    }
    return stored;
  }

  /** Append one durable lifecycle fact, idempotent on the caller's event id. */
  async function appendLifecycle(input: RecordLifecycleInput & { readonly generation: number }): Promise<boolean> {
    const existing = await context.tx.$queryRaw<{ eventId: string }[]>`
      SELECT "eventId" FROM "AnalyticsLifecycleEvent"
      WHERE "companyId" = ${companyId}::uuid AND "eventId" = ${input.eventId}::uuid
    `;
    if (existing.length > 0) return false;
    await appendLifecycleEvent(context, {
      companyId,
      eventId: input.eventId,
      kind: input.kind,
      subject: { kind: 'case', companyId, caseId: input.caseId },
      authority: input.authority,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      reasonCode: input.reasonCode,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      evidence: [...(input.citations ?? [])],
      effectiveAt: input.effectiveAt,
      recordedAt: input.recordedAt,
      sourceGeneration: input.generation,
    });
    return true;
  }

  async function readMessage(messageId: string): Promise<MessageRow | null> {
    const rows = await context.tx.$queryRaw<MessageRow[]>`
      SELECT "messageId", "direction"::text AS "direction", "channel"::text AS "channel",
             "contentKind", "createdAt", "resolutionClaimKind"::text AS "resolutionClaimKind",
             "resolutionClaim", "text", "inReplyToMessageId"
      FROM "CaseMessage"
      WHERE "companyId" = ${companyId}::uuid AND "messageId" = ${messageId}::uuid
    `;
    return rows[0] ?? null;
  }

  async function messageProvenance(messageId: string): Promise<TurnProvenance | null> {
    const rows = await context.tx.$queryRaw<TurnProvenance[]>`
      SELECT "companyId", "messageId", "caseId", "direction"::text AS "direction",
             "authorKind"::text AS "authorKind", "authorActorId", "handling"::text AS "handling",
             "authenticated", "recordedAt", "sourceGeneration"
      FROM "AnalyticsTurnProvenance"
      WHERE "companyId" = ${companyId}::uuid AND "messageId" = ${messageId}::uuid
    `;
    return rows[0] ?? null;
  }

  /**
   * Complete keyset pagination of the transcript, bounded by the caller's limits.
   *
   * It pages on `(createdAt, messageId)` itself rather than through the case read, because
   * the evaluator needs the structured claim a reply was written with — the reference it
   * named — and that column is not part of the reader's projection. Order, exclusivity and
   * the page cap are the same, and a page that fills the cap is reported as truncated
   * instead of being served as whole.
   */
  async function readTranscript(caseId: string): Promise<{ turns: SnapshotTurn[]; truncated: boolean }> {
    const turns: SnapshotTurn[] = [];
    let after: { createdAt: string; messageId: string } | undefined;
    let pages = 0;
    for (;;) {
      if (pages >= limits.maxPages) return { turns, truncated: true };
      const pageLimit = Math.min(limits.pageSize, limits.maxMessages + 1 - turns.length);
      const rows =
        after === undefined
          ? await context.tx.$queryRaw<MessageRow[]>`
              SELECT "messageId", "direction"::text AS "direction", "channel"::text AS "channel",
                     "contentKind", "createdAt", "resolutionClaimKind"::text AS "resolutionClaimKind",
                     "resolutionClaim", "text", "inReplyToMessageId"
              FROM "CaseMessage"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
              ORDER BY "createdAt", "messageId"
              LIMIT ${pageLimit}
            `
          : await context.tx.$queryRaw<MessageRow[]>`
              SELECT "messageId", "direction"::text AS "direction", "channel"::text AS "channel",
                     "contentKind", "createdAt", "resolutionClaimKind"::text AS "resolutionClaimKind",
                     "resolutionClaim", "text", "inReplyToMessageId"
              FROM "CaseMessage"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
                AND ("createdAt", "messageId") > (${new Date(after.createdAt)}::timestamptz, ${after.messageId}::uuid)
              ORDER BY "createdAt", "messageId"
              LIMIT ${pageLimit}
            `;
      pages += 1;
      for (const row of rows) {
        turns.push({
          messageId: row.messageId,
          ...(row.inReplyToMessageId === null ? {} : { inReplyToMessageId: row.inReplyToMessageId }),
          direction: row.direction,
          channel: row.channel,
          contentKind: row.contentKind,
          createdAt: toIso(row.createdAt),
          sequence: turns.length,
          resolutionClaimKind: row.resolutionClaimKind,
          resolutionClaim: row.resolutionClaim,
          text: row.text,
          // A voice transcript may be withheld or truncated; a text turn is as stored.
          contentComplete: row.contentKind !== 'audio_transcript',
          provenance: null,
          replyBasis: null,
        });
      }
      if (turns.length > limits.maxMessages) return { turns: turns.slice(0, limits.maxMessages), truncated: true };
      if (rows.length < pageLimit) return { turns, truncated: false };
      const last = rows[rows.length - 1];
      after = last === undefined ? undefined : { createdAt: toIso(last.createdAt), messageId: last.messageId };
      if (after === undefined) return { turns, truncated: false };
    }
  }

  async function readOperations(caseId: string): Promise<SnapshotOperation[]> {
    const rows = await context.tx.$queryRaw<OperationRow[]>`
      SELECT o."operationId", o."operationKey", o."parametersDigest", o."status"::text AS "status",
             o."statusDetail"::text AS "statusDetail", o."externalReference",
             o."requiresReconciliation", o."action"::text AS "action", o."proposalId",
             p."workflow"::text AS "workflow", o."requestedAt", o."updatedAt",
             o."lastReconciledAt", p."parameters" AS "proposalParameters",
             c."confirmationId", c."confirmedByActorId" AS "confirmationActorId",
             c."confirmedByKind" AS "confirmationKind", c."parametersDigest" AS "confirmationDigest",
             c."confirmedAt"
      FROM "Operation" o
      JOIN "ActionProposalRecord" p
        ON p."companyId" = o."companyId" AND p."proposalId" = o."proposalId"
      LEFT JOIN "ConfirmationRecord" c
        ON c."companyId" = p."companyId"
       AND c."proposalId" = p."proposalId"
       AND c."parametersDigest" = p."parametersDigest"
      WHERE o."companyId" = ${companyId}::uuid AND o."caseId" = ${caseId}::uuid
      ORDER BY o."requestedAt", o."operationId"
    `;
    const attemptRows = await context.tx.$queryRaw<AttemptRow[]>`
      SELECT a."operationId", a."attemptNumber", a."startedAt", a."finishedAt", a."outcome"::text AS "outcome"
      FROM "OperationAttempt" a
      JOIN "Operation" o
        ON o."operationId" = a."operationId" AND o."companyId" = ${companyId}::uuid
      WHERE o."caseId" = ${caseId}::uuid
      ORDER BY a."operationId", a."attemptNumber"
    `;
    const byOperation = new Map<string, AttemptRow[]>();
    for (const attempt of attemptRows) {
      const list = byOperation.get(attempt.operationId) ?? [];
      list.push(attempt);
      byOperation.set(attempt.operationId, list);
    }

    const operations: SnapshotOperation[] = [];
    for (const row of rows) {
      const authorization = await findDispatchAuthorizationForOperation(context, companyId, row.operationId);
      operations.push({
        operationId: row.operationId,
        operationKey: row.operationKey,
        parametersDigest: row.parametersDigest,
        action: row.action,
        proposalId: row.proposalId,
        workflow: row.workflow,
        requestedAt: toIso(row.requestedAt),
        updatedAt: toIso(row.updatedAt),
        lastReconciledAt: row.lastReconciledAt === null ? null : toIso(row.lastReconciledAt),
        status: row.status,
        statusDetail: row.statusDetail,
        externalReference: row.externalReference,
        requiresReconciliation: row.requiresReconciliation,
        proposalParameters: row.proposalParameters,
        confirmation:
          row.confirmationId === null ||
          row.confirmationActorId === null ||
          row.confirmationKind === null ||
          row.confirmationDigest === null ||
          row.confirmedAt === null
            ? null
            : {
                confirmationId: row.confirmationId,
                confirmedByActorId: row.confirmationActorId,
                confirmedByKind: row.confirmationKind,
                parametersDigest: row.confirmationDigest,
                confirmedAt: toIso(row.confirmedAt),
              },
        attempts: (byOperation.get(row.operationId) ?? []).map((attempt) => ({
          attemptNumber: attempt.attemptNumber,
          startedAt: toIso(attempt.startedAt),
          finishedAt: attempt.finishedAt === null ? null : toIso(attempt.finishedAt),
          outcome: attempt.outcome,
        })),
        dispatchAuthorization: authorization,
      });
    }
    return operations;
  }

  /**
   * Every hold of the case, with the disposition that closed it.
   *
   * A hold is what a fresh post-resolution customer turn opened; the disposition is what an
   * authorized reviewer decided about it. Both are read here, because a transfer request or
   * a confirmed wrong effect is an escalation or an exclusion that outlives the hold.
   */
  async function readHolds(caseId: string): Promise<SnapshotHold[]> {
    const rows = await context.tx.$queryRaw<
      {
        companyId: string;
        holdId: string;
        caseId: string;
        messageId: string;
        canonicalMessageId: string;
        deliveryId: string | null;
        deliveryAuthenticated: boolean;
        state: 'open' | 'cleared' | 'excluded';
        openedAt: Date;
        dispositionRevision: number;
        dispositionedAt: Date | null;
        dispositionId: string | null;
        sourceGeneration: number;
        dispositionKind: string | null;
        dispositionRecordedAt: Date | null;
      }[]
    >`
      SELECT h."companyId", h."holdId", h."caseId", h."messageId", h."canonicalMessageId",
             h."deliveryId", h."deliveryAuthenticated", h."state"::text AS "state",
             h."openedAt", h."dispositionRevision", h."dispositionedAt", h."dispositionId",
             h."sourceGeneration", d."kind"::text AS "dispositionKind", d."decidedAt" AS "dispositionRecordedAt"
      FROM "AnalyticsResolutionHold" h
      LEFT JOIN "AnalyticsHoldDisposition" d
        ON d."companyId" = h."companyId" AND d."caseId" = h."caseId" AND d."holdId" = h."holdId"
        AND d."revision" = h."dispositionRevision"
        AND (d."dispositionId" = h."dispositionId" OR (h."state" = 'open' AND d."kind" = 'remain_disputed'))
      WHERE h."companyId" = ${companyId}::uuid AND h."caseId" = ${caseId}::uuid
      ORDER BY h."openedAt", h."holdId"
    `;
    return rows.map((row) => ({
      companyId: row.companyId,
      holdId: row.holdId,
      caseId: row.caseId,
      messageId: row.messageId,
      canonicalMessageId: row.canonicalMessageId,
      ...(row.deliveryId === null ? {} : { deliveryId: row.deliveryId }),
      deliveryAuthenticated: row.deliveryAuthenticated,
      state: row.state,
      openedAt: toIso(row.openedAt),
      dispositionRevision: row.dispositionRevision,
      ...(row.dispositionedAt === null ? {} : { dispositionedAt: toIso(row.dispositionedAt) }),
      ...(row.dispositionId === null ? {} : { dispositionId: row.dispositionId }),
      sourceGeneration: row.sourceGeneration,
      dispositionKind: row.dispositionKind,
      ...(row.dispositionRecordedAt === null ? {} : { dispositionRecordedAt: toIso(row.dispositionRecordedAt) }),
    }));
  }

  async function readPolicyDecisions(caseId: string): Promise<SnapshotPolicyDecision[]> {
    const rows = await context.tx.$queryRaw<
      {
        decisionId: string;
        policyId: string;
        policyVersion: string;
        outcome: string;
        approvalRequirement: unknown;
      }[]
    >`
      SELECT "decisionId", "policyId", "policyVersion", "outcome"::text AS "outcome",
             "approvalRequirement"
      FROM "PolicyDecisionRecord"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "evaluatedAt", "decisionId"
    `;
    return rows.map((row) => ({
      decisionId: row.decisionId,
      policyId: row.policyId,
      policyVersion: row.policyVersion,
      outcome: row.outcome,
      approvalRequired: row.approvalRequirement !== null && row.approvalRequirement !== undefined,
    }));
  }

  async function readApprovals(caseId: string): Promise<SnapshotApproval[]> {
    const rows = await context.tx.$queryRaw<{ approvalId: string; decisionId: string; status: string }[]>`
      SELECT "approvalId", "decisionId", "status"::text AS "status"
      FROM "ApprovalRecord"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "requestedAt", "approvalId"
    `;
    return rows.map((row) => ({
      approvalId: row.approvalId,
      decisionId: row.decisionId,
      status: row.status,
    }));
  }

  /**
   * The current entitlement projection, read with the decision it points at.
   *
   * A retraction is decided from the decision that produced the unit, not from the
   * projection alone, so the clock it started at and the facts digest it published travel
   * with it.
   */
  async function readEntitlement(caseId: string): Promise<SnapshotEntitlement | null> {
    const rows = await context.tx.$queryRaw<
      {
        entitlementKey: string;
        state: string;
        unitCount: number;
        revision: number;
        agreementId: string;
        agreementVersion: string;
        observationDeadline: Date | null;
        currentDecisionId: string | null;
        decisionState: string | null;
        decisionUnitCount: number | null;
        decisionInputDigest: string | null;
        observation: unknown;
      }[]
    >`
      SELECT e."entitlementKey", e."state"::text AS "state", e."unitCount", e."revision",
             e."agreementId", e."agreementVersion", e."observationDeadline", e."currentDecisionId",
             d."state"::text AS "decisionState", d."unitCount" AS "decisionUnitCount",
             d."inputDigest" AS "decisionInputDigest", d."observation"
      FROM "AnalyticsEntitlement" e
      LEFT JOIN "AnalyticsShadowDecision" d
        ON d."companyId" = e."companyId" AND d."decisionId" = e."currentDecisionId"
      WHERE e."companyId" = ${companyId}::uuid AND e."caseId" = ${caseId}::uuid
    `;
    const row = rows[0];
    if (row === undefined) return null;
    const observation = row.observation as { startsAt?: unknown } | null;
    return {
      entitlementKey: row.entitlementKey,
      state: row.state,
      unitCount: row.unitCount,
      revision: row.revision,
      agreementId: row.agreementId,
      agreementVersion: row.agreementVersion,
      observationDeadline: row.observationDeadline === null ? null : toIso(row.observationDeadline),
      currentDecisionId: row.currentDecisionId,
      decisionState: row.decisionState,
      decisionUnitCount: row.decisionUnitCount,
      decisionInputDigest: row.decisionInputDigest,
      observationStartsAt:
        observation !== null && typeof observation?.['startsAt'] === 'string'
          ? (observation['startsAt'] as string)
          : null,
    };
  }

  async function readHandoffs(caseId: string): Promise<SnapshotHandoff[]> {
    const rows = await context.tx.$queryRaw<HandoffRow[]>`
      SELECT "handoffId", "status"::text AS "status", "reason"::text AS "reason", "createdAt",
             "acceptedAt", "completedAt"
      FROM "HandoffRecord"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "createdAt", "handoffId"
    `;
    return rows.map((row) => ({
      handoffId: row.handoffId,
      status: row.status,
      reason: row.reason,
      createdAt: toIso(row.createdAt),
      acceptedAt: row.acceptedAt === null ? null : toIso(row.acceptedAt),
      completedAt: row.completedAt === null ? null : toIso(row.completedAt),
    }));
  }

  function assertClaim(claim: EvaluationClaim): void {
    assertCompany(context, claim.companyId);
    if (claim.companyId !== companyId) {
      throw contractViolation('a publication may not cross a tenant', {
        expected: companyId,
        received: claim.companyId,
      });
    }
  }

  /**
   * Refuse a publication whose subject was deleted.
   *
   * A positive finding, a topic and an eligibility decision are all claims about a source, and a
   * source a tenant deleted is not a source. `stale` is the code the caller already treats as "no
   * longer mine to publish", so the worker reports a lost pass instead of retrying into a fence.
   */
  async function requireRetainedSource(claim: EvaluationClaim): Promise<void> {
    const fence = await retention.readSubjectFence({ subjectId: claim.subjectId });
    if (fence === null) return;
    if (fence.tombstoneEpoch === null) return;
    throw stale('the source of this subject was deleted, so nothing derived from it may be published', {
      subjectId: claim.subjectId,
      deletionEpoch: fence.tombstoneEpoch,
      scope: fence.tombstoneScope,
    });
  }

  function staleQaAuthorization(claim: EvaluationClaim) {
    return stale('the authorized QA review, parent, rubric or evidence is no longer current', {
      qaAuthorizationReviewId: claim.authorizationReviewId,
    });
  }

  async function assertQaLease(claim: EvaluationClaim, lock: boolean): Promise<void> {
    if (claim.component !== 'qa') {
      throw contractViolation('an assessment publication requires a QA claim', { workItemId: claim.workItemId });
    }
    const now = context.clock();
    const [work] = await context.tx.$queryRaw<{ workItemId: string }[]>(Prisma.sql`
      SELECT w."workItemId" FROM "AnalyticsWorkItem" w
      JOIN "AnalyticsSubject" s ON s."companyId" = w."companyId" AND s."subjectId" = w."subjectId"
      WHERE w."companyId" = ${companyId}::uuid AND w."workItemId" = ${claim.workItemId}::uuid
        AND w."subjectId" = ${claim.subjectId}::uuid AND w."component" = 'qa'
        AND w."authorizationReviewId" IS NOT DISTINCT FROM ${claim.authorizationReviewId ?? null}::uuid
        AND w."leaseToken" = ${claim.leaseToken}::uuid AND w."leaseExpiresAt" > ${now}::timestamptz
        AND w."state" = 'claimed' AND w."generation" = ${claim.generation}
        AND s."sourceGeneration" = w."generation" AND s."deletionEpoch" = ${claim.deletionEpoch}
        AND s."retiredAt" IS NULL
      ${lock ? Prisma.sql`FOR UPDATE OF w` : Prisma.empty}
    `);
    if (work === undefined) throw stale('the QA claim no longer owns this input', { workItemId: claim.workItemId });
  }

  async function qaRubricPin(claim: EvaluationClaim): Promise<EvaluationSnapshot['qaRubricPin']> {
    if (claim.component !== 'qa') return undefined;
    const assessment = await context.tx.analyticsAssessment.findFirst({
      where: { companyId, subjectId: claim.subjectId, state: 'published' },
      orderBy: { revision: 'desc' },
    });
    if (claim.authorizationReviewId === undefined) {
      if (assessment === null || assessment.rubricDigest.length === 0) return undefined;
      return { id: assessment.rubricId, version: assessment.rubricVersion, digest: assessment.rubricDigest };
    }
    const request = await context.tx.analyticsAssessmentReview.findFirst({
      where: { companyId, subjectId: claim.subjectId, reviewId: claim.authorizationReviewId },
    });
    if (request === null || assessment === null || assessment.assessmentId !== request.assessmentId ||
        assessment.generation !== claim.generation || request.revision !== assessment.reviewRevision ||
        request.evidenceGeneration !== claim.generation || request.publicationDeletionEpoch !== claim.deletionEpoch ||
        claim.subject.kind !== 'case' || request.targetRubricId === null || request.targetRubricVersion === null ||
        request.targetRubricDigest === null ||
        (request.disposition !== 'corrected' && request.disposition !== 'regrade_requested')) {
      throw staleQaAuthorization(claim);
    }
    const { targetRubricId: id, targetRubricVersion: version, targetRubricDigest: digest } = request;
    const kind = request.disposition === 'corrected' ? 'correction' : 'regrade';
    const sameRubric = id === assessment.rubricId && version === assessment.rubricVersion && digest === assessment.rubricDigest;
    if ((kind === 'correction') !== sameRubric) throw staleQaAuthorization(claim);
    let result: QaCorrectionResult | null = null;
    if (kind === 'correction') {
      const dispute = await context.tx.analyticsAssessmentReview.findFirst({
        where: {
          companyId, subjectId: claim.subjectId, assessmentId: assessment.assessmentId,
          reviewId: request.supersedesReviewId ?? '00000000-0000-0000-0000-000000000000',
          disposition: 'disputed', revision: request.revision - 1, evidenceGeneration: claim.generation,
        },
      });
      const payload = qaCorrectionPayloadSchema.safeParse(request.correctionPayload);
      if (dispute === null || dispute.reviewerActorId === request.reviewerActorId ||
          !payload.success || request.requestDigest === null) throw staleQaAuthorization(claim);
      result = await deriveQaCorrection(context.tx, assessment, {
        companyId, caseId: claim.subject.caseId, subjectId: claim.subjectId,
        reviewId: request.reviewId, reviewRevision: request.revision, disputeId: dispute.reviewId,
        deletionEpoch: claim.deletionEpoch, requestDigest: request.requestDigest,
      }, payload.data.fact, context.clock());
      if (result === null || result.inputDigest !== payload.data.digest) throw staleQaAuthorization(claim);
    }
    if (!Array.isArray(request.evidence) || request.evidence.length === 0) throw staleQaAuthorization(claim);
    const proof = await context.tx.$queryRaw<{ allowed: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM "AnalyticsRubricVersion" r JOIN "ServiceCase" c ON c."companyId" = r."companyId"
        WHERE r."companyId" = ${companyId}::uuid AND c."caseId" = ${claim.subject.caseId}::uuid
          AND r."rubricId" = ${id} AND r."version" = ${version} AND r."definitionDigest" = ${digest}
          AND r."status" = 'published' AND r."publishedAt" <= ${context.clock()}::timestamptz
          AND c."workflow"::text = ANY(r."workflows") AND ${assessment.language} = ANY(r."languages")
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(${JSON.stringify(request.evidence)}::jsonb) p
        WHERE NOT EXISTS (
          SELECT 1 FROM "AnalyticsEvidenceLink" l
          WHERE l."companyId" = ${companyId}::uuid AND l."subjectId" = ${claim.subjectId}::uuid
            AND l."source" = p->>'source' AND l."sourceId" = p->>'sourceId' AND l."sourceVersion" = p->>'sourceVersion'
            AND l."deletedAt" IS NULL AND l."expiresAt" > ${context.clock()}::timestamptz
        ) OR EXISTS (
          SELECT 1 FROM "AnalyticsEvidenceLink" l
          WHERE l."companyId" = ${companyId}::uuid AND l."subjectId" = ${claim.subjectId}::uuid
            AND l."source" = p->>'source' AND l."sourceId" = p->>'sourceId' AND l."sourceVersion" = p->>'sourceVersion'
            AND (l."deletedAt" IS NOT NULL OR l."expiresAt" <= ${context.clock()}::timestamptz)
        )
      ) AS "allowed"
    `;
    if (!proof[0]?.allowed) throw staleQaAuthorization(claim);
    const link = { reviewId: request.reviewId, parentAssessmentId: request.assessmentId };
    return { id, version, digest, authorization: result === null
      ? { ...link, kind: 'regrade' }
      : { ...link, kind: 'correction', result } };
  }

  return {
    async claim(input: ClaimWorkInput): Promise<EvaluationClaim | null> {
      // One statement takes the next due row of this component with `FOR UPDATE SKIP
      // LOCKED`, so two workers never claim the same item. An expired lease is claimable:
      // that is how a crashed worker's item is restarted, and how the attempt budget grows.
      const due = await queries.claimDue({
        component: input.component,
        claimedBy: input.claimedBy,
        leaseMs: input.leaseMs,
      });
      if (due === null) return null;
      if (due.workItem.leaseToken === undefined || due.workItem.leaseExpiresAt === undefined) {
        throw contractViolation('a claimed work item without a lease cannot be published against', {
          workItemId: due.workItem.workItemId,
        });
      }
      const subjectRow = await readSubjectFor(due.subject);
      if (subjectRow === null) {
        throw notFound('the claimed work item has no subject row in this company', {
          workItemId: due.workItem.workItemId,
        });
      }
      // A deleted source cannot be graded, now or after a retry. The item is settled where it
      // stands and the claim returns empty, so no lease is ever won against a tombstone and the
      // inventory still shows the case, unscored, with the reason it has.
      const fence = await retention.readSubjectFence({ subjectId: subjectRow.subjectId });
      if (fence !== null && fence.tombstoneEpoch !== null) {
        const at = context.clock();
        await context.tx.$queryRaw`
          UPDATE "AnalyticsWorkItem"
          SET "state" = 'unscored'::"AnalyticsWorkState",
              "leaseToken" = NULL,
              "leaseExpiresAt" = NULL,
              "claimedBy" = NULL,
              "lastError" = 'source_unavailable',
              "nextEligibleAt" = NULL,
              "completedAt" = coalesce("completedAt", ${at}::timestamptz),
              "updatedAt" = ${at}::timestamptz
          WHERE "companyId" = ${companyId}::uuid
            AND "workItemId" = ${due.workItem.workItemId}::uuid
            AND "leaseToken" = ${due.workItem.leaseToken}::uuid
            AND "state" = 'claimed'
        `;
        return null;
      }
      return {
        companyId,
        workItemId: due.workItem.workItemId,
        subjectId: subjectRow.subjectId,
        subject: due.subject,
        component: due.workItem.component,
        generation: due.generation,
        deletionEpoch: subjectRow.deletionEpoch,
        attemptCount: due.workItem.attemptCount,
        maxAttempts: due.workItem.maxAttempts,
        leaseToken: due.workItem.leaseToken,
        leaseExpiresAt: due.workItem.leaseExpiresAt,
        claimedAt: context.clock().toISOString(),
        ...(due.authorizationReviewId === undefined ? {} : { authorizationReviewId: due.authorizationReviewId }),
      };
    },

    async readSnapshot(input: { readonly claim: EvaluationClaim }): Promise<EvaluationSnapshot> {
      assertClaim(input.claim);
      const incomplete: SnapshotIncomplete[] = [];
      const start = await readSubjectRow(input.claim.subjectId);
      if (start === null) {
        throw notFound('the subject of this work item does not exist in this company', {
          subjectId: input.claim.subjectId,
        });
      }
      // An epoch equality check cannot see a deletion that happened before this claim: the
      // claimant read the new epoch, so `end.deletionEpoch === start.deletionEpoch` holds and the
      // source rows are still there. The tombstone is what says the source itself is gone, and a
      // deleted source has nothing left to read.
      const fence = await retention.readSubjectFence({ subjectId: start.subjectId });
      if (fence !== null && fence.tombstoneEpoch !== null) {
        throw stale('the source of this subject was deleted, so it cannot be read again', {
          subjectId: start.subjectId,
          deletionEpoch: fence.tombstoneEpoch,
          scope: fence.tombstoneScope,
        });
      }
      const deletedSources = new Set(fence?.deletedSourceIds ?? []);
      if (start.retiredAt !== null) incomplete.push('subject_retired');
      const subject: AnalyticsSubject =
        start.subjectKind === 'case'
          ? { kind: 'case', companyId, caseId: start.caseId as string }
          : { kind: 'provisional', companyId, messageId: start.messageId as string };
      const asOf = context.clock().toISOString();

      const schedule = await retention.getSchedule();
      if (schedule === null) incomplete.push('retention_unscheduled');

      let caseFacts: SnapshotCase | null = null;
      let turns: SnapshotTurn[] = [];
      let operations: readonly SnapshotOperation[] = [];
      let handoffs: readonly SnapshotHandoff[] = [];
      let openHolds: readonly ResolutionHold[] = [];
      let holds: SnapshotHold[] = [];
      let lifecycle: readonly AnalyticsLifecycleEvent[] = [];
      let provenanceTurns = 0;
      let entitlement: SnapshotEntitlement | null = null;
      let policyDecisions: readonly SnapshotPolicyDecision[] = [];
      let approvals: readonly SnapshotApproval[] = [];
      let merchantOutstanding: number | null = null;
      let merchantBlocker: string | null = null;

      if (start.caseId === null) {
        // A provisional ticket may cite only its own message: no case evidence is read.
        const message = start.messageId === null ? null : await readMessage(start.messageId);
        if (message !== null) {
          turns = [
            {
              messageId: message.messageId,
              direction: message.direction,
              channel: message.channel,
              contentKind: message.contentKind,
              createdAt: toIso(message.createdAt),
              sequence: 0,
              resolutionClaimKind: message.resolutionClaimKind,
              resolutionClaim: message.resolutionClaim,
              text: message.text,
              contentComplete: message.contentKind !== 'audio_transcript',
              provenance: await messageProvenance(message.messageId),
              replyBasis: null,
            },
          ];
        }
      } else {
        const caseId = start.caseId;
        // The lock the coordination writers take, taken before anything is read.
        const gate = await createCoordinationCaseRepository(context).lock(companyId, caseId);
        if (gate === null) {
          throw notFound('the case of this work item does not exist in this company', { caseId });
        }
        const caseRows = await context.tx.$queryRaw<CaseRow[]>`
          SELECT "caseId", "status"::text AS "status", "workflow"::text AS "workflow",
                 "primaryChannel"::text AS "primaryChannel", "createdAt", "updatedAt"
          FROM "ServiceCase"
          WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
        `;
        const caseRow = caseRows[0];
        if (caseRow === undefined) {
          throw notFound('the case of this work item does not exist in this company', { caseId });
        }
        caseFacts = {
          caseId,
          status: caseRow.status,
          workflow: caseRow.workflow,
          primaryChannel: caseRow.primaryChannel,
          ownerKind: gate.ownerKind,
          ownerId: gate.ownerId ?? null,
          automationPaused: gate.automationPaused,
          verificationStatus: gate.verificationStatus,
          verificationExpiresAt: gate.verificationExpiresAt,
          handoffOwnsCase: gate.handoffOwnsCase,
          createdAt: toIso(caseRow.createdAt),
          updatedAt: toIso(caseRow.updatedAt),
        };

        // The case-wide merchant-effect check, in this transaction and under the lock. Every
        // run counts: an old cancelled inquiry whose delivery may have landed still holds
        // the case, and a missing Team configuration is not evidence that nothing was sent.
        if (options.merchantEffect === undefined) {
          incomplete.push('merchant_history_unreadable');
        } else {
          try {
            const coordination = createCoordinationRepositories(context);
            merchantBlocker = await options.merchantEffect.read({ companyId, caseId, coordination });
            const outstanding = await coordination.deliveries.listOutstandingForCase(companyId, caseId);
            merchantOutstanding = outstanding.length;
          } catch {
            merchantOutstanding = null;
            merchantBlocker = null;
            incomplete.push('merchant_history_unreadable');
          }
        }

        const paged = await readTranscript(caseId);
        if (paged.truncated) incomplete.push('transcript_truncated');
        turns = paged.turns;

        const basisRows = await context.tx.$queryRaw<ReplyBasisRow[]>`
          SELECT "companyId", "replyMessageId", "caseId", "claimKind", "operationId",
                 "operationKey", "observedAttemptNumber", "observedStatus"::text AS "observedStatus",
                 "observedStatusDetail"::text AS "observedStatusDetail", "observedReference",
                 "observedRequiresReconciliation", "observedParametersDigest", "claimDigest",
                 "observedSlot", "expectedNextStep",
                 "observedAt", "recordedAt", "sourceGeneration"
          FROM "AnalyticsReplyBasis"
          WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
        `;
        const bases = new Map<string, ReplyBasis>();
        for (const row of basisRows) bases.set(row.replyMessageId, toReplyBasis(row));
        const provenance = await listTurnProvenance(context, caseId);
        const provenanceByMessage = new Map(provenance.map((entry) => [entry.messageId, entry]));
        turns = turns.map((turn) => ({
          ...turn,
          replyBasis: bases.get(turn.messageId) ?? null,
          provenance: provenanceByMessage.get(turn.messageId) ?? null,
        }));

        operations = await readOperations(caseId);
        handoffs = await readHandoffs(caseId);
        openHolds = await listOpenHolds(context, caseId);
        holds = await readHolds(caseId);
        provenanceTurns = provenance.length;
        lifecycle = await listLifecycleEvents(context, caseId, 201);
        if (lifecycle.length > 200) {
          lifecycle = lifecycle.slice(0, 200);
          incomplete.push('lifecycle_over_limit');
        }
        policyDecisions = await readPolicyDecisions(caseId);
        approvals = await readApprovals(caseId);
        entitlement = await readEntitlement(caseId);
      }

      // A source that is already deleted is not read again, whether it expired on the tenant's
      // schedule or was deleted. Its turn is dropped here, and a finding that still tried to cite
      // it would be refused when the citation is written.
      const minimumSourceTime = schedule === null
        ? Number.POSITIVE_INFINITY
        : Date.parse(asOf) - schedule.sourceDays * 24 * 60 * 60 * 1000;
      const retainedTurns = turns.filter((turn) =>
        !deletedSources.has(turn.messageId.toLowerCase()) && Date.parse(turn.createdAt) > minimumSourceTime,
      );
      if (schedule !== null && retainedTurns.length !== turns.length) {
        incomplete.push('source_expired');
        if (retainedTurns.filter((turn) => turn.direction === 'outbound').length !==
            turns.filter((turn) => turn.direction === 'outbound').length) incomplete.push('reply_source_expired');
      }
      turns = retainedTurns;

      if (input.claim.authorizationReviewId !== undefined) await assertQaLease(input.claim, false);
      const qaPin = await qaRubricPin(input.claim);
      const rubricRows = await context.tx.$queryRaw<RubricRow[]>`
        SELECT "companyId", "rubricId", "version", "status"::text AS "status", "ownerActorId",
               "languages", "workflows", "criteria", "definitionDigest", "effectiveFrom",
               "effectiveTo", "publishedAt", "createdAt"
        FROM "AnalyticsRubricVersion"
        WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
        ORDER BY (
          "rubricId" = coalesce(${qaPin?.id ?? null}, '') AND "version" = coalesce(${qaPin?.version ?? null}, '')
        ) DESC, "effectiveFrom" DESC
        LIMIT 50
      `;
      const taxonomyRows = await context.tx.$queryRaw<TaxonomyRow[]>`
        SELECT "companyId", "taxonomyId", "version", "status"::text AS "status", "ownerActorId",
               "languages", "topics", "definitionDigest", "effectiveFrom", "effectiveTo",
               "publishedAt", "createdAt"
        FROM "AnalyticsTaxonomyVersion"
        WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
        ORDER BY "effectiveFrom" DESC
        LIMIT 50
      `;
      const agreementRows = await context.tx.$queryRaw<AgreementRow[]>`
        SELECT "companyId", "agreementId", "version", "status"::text AS "status", "ownerActorId",
               "coveredOutcomes", "observationHours", "requiresHistoricalAuthority",
               "definitionDigest", "effectiveFrom", "effectiveTo", "publishedAt", "createdAt"
        FROM "AnalyticsAgreementVersion"
        WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
        ORDER BY "effectiveFrom" DESC
        LIMIT 50
      `;

      // Bracket the read: a change that committed while the pages were read shows up as a
      // different generation, so the caller retries instead of publishing a snapshot that
      // never existed as one instant.
      const end = await readSubjectRow(input.claim.subjectId);
      if (
        end === null ||
        end.sourceGeneration !== start.sourceGeneration ||
        end.deletionEpoch !== start.deletionEpoch
      ) {
        incomplete.push('subject_moved_while_reading');
      }

      return {
        subjectId: start.subjectId,
        subject,
        caseId: start.caseId,
        messageId: start.messageId,
        channel: start.channel,
        firstSeenAt: toIso(start.firstSeenAt),
        generation: start.sourceGeneration,
        deletionEpoch: start.deletionEpoch,
        retired: start.retiredAt !== null,
        caseCreatedAt: start.caseCreatedAt === null ? null : toIso(start.caseCreatedAt),
        asOf,
        case: caseFacts,
        turns,
        operations,
        handoffs,
        openHolds,
        holds,
        lifecycle,
        provenanceTurns,
        entitlement,
        policyDecisions,
        approvals,
        merchantOutstanding,
        merchantBlocker,
        incomplete,
        ...(qaPin === undefined ? {} : { qaRubricPin: qaPin }),
        definitions: {
          rubrics: rubricRows.map(toRubricVersion),
          taxonomies: taxonomyRows.map(toTaxonomyVersion),
          agreements: agreementRows.map(toAgreementVersion),
        },
        retention: schedule,
      };
    },

    // ------------------------------------------------------------------ assess
    async publishAssessment(input: AssessmentPublicationInput) {
      assertClaim(input.claim);
      if (input.claim.subject.kind !== 'case' ||
          await createCoordinationCaseRepository(context).lock(companyId, input.claim.subject.caseId) === null) {
        throw stale('the assessment case is unavailable', { subjectId: input.claim.subjectId });
      }
      const [subject] = await context.tx.$queryRaw<{ caseId: string | null }[]>`
        SELECT "caseId" FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${input.claim.subjectId}::uuid
        FOR UPDATE
      `;
      if (subject?.caseId !== input.claim.subject.caseId) {
        throw stale('the assessment claim is no longer scoped to the same case', { subjectId: input.claim.subjectId });
      }
      await requireRetainedSource(input.claim);
      await assertQaLease(input.claim, true);
      if (input.definitions.rubricId === undefined || input.definitions.rubricVersion === undefined) {
        throw contractViolation('an assessment pins the rubric version it was produced under', {
          subjectId: input.claim.subjectId,
        });
      }
      const issues = verifyAssessmentTotal(input.findings, input.weights, input.total);
      if (issues.length > 0) {
        throw contractViolation('the assessment total does not match its findings', { issues });
      }

      const previous = await context.tx.analyticsAssessment.findFirst({
        where: { companyId, subjectId: input.claim.subjectId, state: 'published' },
        orderBy: { revision: 'desc' },
        select: { assessmentId: true },
      });
      const priorId = previous?.assessmentId;
      const qaPin = await qaRubricPin(input.claim);
      const authorization = qaPin?.authorization;
      if (qaPin !== undefined && (qaPin.id !== input.definitions.rubricId || qaPin.version !== input.definitions.rubricVersion ||
          qaPin.digest !== input.definitions.rubricDigest)) {
        throw authorization === undefined
          ? stale('the assessment rubric pin no longer matches the scheduled work', { subjectId: input.claim.subjectId })
          : staleQaAuthorization(input.claim);
      }
      if (authorization !== undefined && authorization.parentAssessmentId !== priorId) throw staleQaAuthorization(input.claim);
      if (authorization?.kind === 'correction') {
        const expected = authorization.result;
        if (input.inputDigest !== expected.inputDigest || input.language !== expected.evaluator.language ||
            parametersDigest(input.definitions) !== parametersDigest(expected.definitions) ||
            parametersDigest(input.evaluator) !== parametersDigest(expected.evaluator) ||
            parametersDigest(input.findings) !== parametersDigest(expected.findings) ||
            parametersDigest(input.weights) !== parametersDigest(expected.weights)) throw staleQaAuthorization(input.claim);
        const allowed = new Set(expected.findings.flatMap((finding) => finding.evidence.map((pointer) => parametersDigest(pointer))));
        if (input.citations.length === 0 || input.citations.some((pointer) => !allowed.has(parametersDigest(pointer)))) {
          throw staleQaAuthorization(input.claim);
        }
      }
      if (authorization === undefined) {
        const duplicate = await context.tx.analyticsAssessment.findFirst({
          where: {
            companyId, subjectId: input.claim.subjectId, generation: input.claim.generation,
            rubricId: input.definitions.rubricId, rubricVersion: input.definitions.rubricVersion,
            evaluatorBuild: input.evaluator.build, rulesVersion: input.evaluator.rulesVersion,
            OR: [{ authorizationReviewId: null }, { state: 'published' }],
          },
          orderBy: { revision: 'desc' },
          select: { assessmentId: true, revision: true, totalState: true },
        });
        if (duplicate !== null) {
          await settleClaim({
            claim: input.claim, outcome: duplicate.totalState === 'scored' ? 'done' : 'unscored',
            error: null, nextEligibleAt: null, at: toIso(context.clock()),
          });
          return { assessmentId: duplicate.assessmentId, revision: duplicate.revision };
        }
      }
      const latest = await context.tx.analyticsAssessment.aggregate({
        where: { companyId, subjectId: input.claim.subjectId }, _max: { revision: true },
      });
      const revision = (latest._max.revision ?? 0) + 1;
      const kind = authorization?.kind ?? (priorId === undefined ? 'initial' : 'correction');
      const assessmentId = randomUUID();
      const evaluatedAt = new Date(input.evaluatedAt);
      const asOf = new Date(input.asOf);
      const now = context.clock();

      // The contracts decide whether this record may exist at all: impossible scores,
      // reasons outside the vocabulary and citations of another case are refused here.
      qaAssessmentSchema.parse({
        companyId,
        assessmentId,
        subject: input.claim.subject,
        generation: input.claim.generation,
        revision,
        kind,
        state: 'published',
        ...(priorId === undefined ? {} : { supersedesAssessmentId: priorId }),
        definitions: input.definitions,
        evaluator: input.evaluator,
        inputDigest: input.inputDigest,
        asOf: input.asOf,
        evaluatedAt: input.evaluatedAt,
        findings: [...input.findings],
        total: input.total,
        reviewRevision: 0,
        createdAt: toIso(now),
        publishedAt: toIso(now),
      });

      await persistCitations({
        subjectId: input.claim.subjectId,
        citations: input.citations,
        at: toIso(evaluatedAt),
        schedule: await retention.getSchedule(),
        onDeleted: 'refuse',
      }).catch((error: unknown) => {
        if (authorization !== undefined && error instanceof ConciergePersistenceError && error.code === 'stale') {
          throw staleQaAuthorization(input.claim);
        }
        throw error;
      });

      if (priorId !== undefined) {
        await context.tx.$queryRaw`
          UPDATE "AnalyticsAssessment"
          SET "state" = 'superseded'
          WHERE "companyId" = ${companyId}::uuid AND "assessmentId" = ${priorId}::uuid
            AND "state" = 'published'
        `;
      }

      const total = input.total;
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsAssessment" (
          "assessmentId", "companyId", "subjectId", "generation", "revision", "kind", "state",
          "supersedesAssessmentId", "definitions", "rubricId", "rubricVersion", "rubricDigest",
          "evaluatorBuild", "rulesVersion", "promptVersion", "projectionVersion", "language", "inputDigest",
          "asOf", "evaluatedAt", "findings", "totalState", "totalTenths", "unscoredReason",
          "reviewRevision", "publishedAt", "regradeRequestId", "authorizationReviewId"
        ) VALUES (
          ${assessmentId}::uuid, ${companyId}::uuid, ${input.claim.subjectId}::uuid,
          ${input.claim.generation}, ${revision}, ${kind}::"AnalyticsAssessmentKind", 'published',
          ${priorId ?? null}::uuid, ${JSON.stringify(input.definitions)}::jsonb,
          ${input.definitions.rubricId}, ${input.definitions.rubricVersion},
          ${input.definitions.rubricDigest ?? ''},
          ${input.evaluator.build}, ${input.evaluator.rulesVersion},
          ${input.evaluator.promptVersion ?? null}, ${input.evaluator.projectionVersion ?? null}, ${input.language}, ${input.inputDigest},
          ${asOf}::timestamptz, ${evaluatedAt}::timestamptz,
          ${JSON.stringify(input.findings)}::jsonb,
          ${total.kind}::"AnalyticsTotalState",
          ${total.kind === 'scored' ? Math.round(total.score * 10) : null},
          ${total.kind === 'unscored' ? total.reason : null},
          0, ${now}::timestamptz, ${authorization?.kind === 'regrade' ? authorization.reviewId : null}::uuid,
          ${authorization?.reviewId ?? null}::uuid
        )
      `;

      // The assessment revision is the publication record. A new source event here would
      // invalidate this very claim and would relabel a normal publication as a regrade request.
      await settleClaim({
        claim: input.claim,
        outcome: total.kind === 'scored' ? 'done' : 'unscored',
        releaseAuthorization: authorization !== undefined,
        error: null,
        nextEligibleAt: null,
        at: toIso(now),
      });
      return { assessmentId, revision };
    },

    // ------------------------------------------------------------------ topics
    async publishTopicAssignment(input: TopicPublicationInput) {
      assertClaim(input.claim);
      await requireRetainedSource(input.claim);
      if (input.definitions.taxonomyId === undefined || input.definitions.taxonomyVersion === undefined) {
        throw contractViolation('an assignment pins the taxonomy version it was produced under', {
          subjectId: input.claim.subjectId,
        });
      }
      const previous = await context.tx.$queryRaw<{ assignmentId: string; revision: number }[]>`
        SELECT "assignmentId", "revision" FROM "AnalyticsTopicAssignment"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${input.claim.subjectId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const priorId = previous[0]?.assignmentId;
      const revision = (previous[0]?.revision ?? 0) + 1;
      const assignmentId = randomUUID();
      const assignedAt = new Date(input.assignedAt);
      const now = context.clock();

      const assignment = topicAssignmentSchema.parse({
        companyId,
        assignmentId,
        subject: input.claim.subject,
        generation: input.claim.generation,
        revision,
        ...(priorId === undefined ? {} : { supersedesAssignmentId: priorId }),
        definitions: input.definitions,
        rulesVersion: input.rulesVersion,
        inputDigest: input.inputDigest,
        state: input.state,
        ...(input.primaryTopicId === undefined ? {} : { primaryTopicId: input.primaryTopicId }),
        ...(input.unknownReason === undefined ? {} : { unknownReason: input.unknownReason }),
        candidates: [...input.candidates],
        secondaryTopicIds: [...(input.secondaryTopicIds ?? [])],
        assignedAt: toIso(assignedAt),
        createdAt: toIso(now),
      });

      await persistCitations({
        subjectId: input.claim.subjectId,
        citations: input.citations,
        at: toIso(assignedAt),
        schedule: await retention.getSchedule(),
        onDeleted: 'refuse',
      });

      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsTopicAssignment" (
          "assignmentId", "companyId", "subjectId", "generation", "revision",
          "supersedesAssignmentId", "definitions", "taxonomyId", "taxonomyVersion",
          "taxonomyDigest", "rulesVersion", "inputDigest", "state", "primaryTopicId",
          "unknownReason", "candidates", "secondaryTopicIds", "assignedAt"
        ) VALUES (
          ${assignment.assignmentId}::uuid, ${companyId}::uuid, ${input.claim.subjectId}::uuid,
          ${assignment.generation}, ${assignment.revision},
          ${assignment.supersedesAssignmentId ?? null}::uuid,
          ${JSON.stringify(assignment.definitions)}::jsonb,
          ${assignment.definitions.taxonomyId}, ${assignment.definitions.taxonomyVersion},
          ${assignment.definitions.taxonomyDigest ?? ''}, ${assignment.rulesVersion},
          ${assignment.inputDigest}, ${assignment.state}::"AnalyticsTopicState",
          ${assignment.primaryTopicId ?? null},
          ${assignment.unknownReason ?? null}::"AnalyticsTopicUnknownReason",
          ${JSON.stringify(assignment.candidates)}::jsonb, ${assignment.secondaryTopicIds ?? []}, ${assignedAt}::timestamptz
        )
      `;

      await settleClaim({
        claim: input.claim,
        outcome: 'done',
        error: null,
        nextEligibleAt: null,
        at: toIso(now),
      });
      return { assignmentId, revision };
    },

    // -------------------------------------------------------------- eligibility
    async publishShadowDecision(input: ShadowDecisionPublicationInput) {
      assertClaim(input.claim);
      await requireRetainedSource(input.claim);
      if (input.claim.subject.kind !== 'case') {
        throw contractViolation('only a case carries a shadow entitlement', {
          subjectId: input.claim.subjectId,
        });
      }
      const caseId = input.claim.subject.caseId;
      const now = context.clock();
      const evaluatedAt = new Date(input.evaluatedAt);
      const entitlementKey = shadowEntitlementKey(companyId, caseId);

      const current = await context.tx.$queryRaw<
        {
          state: string;
          currentDecisionId: string | null;
          revision: number;
          unitCount: number;
          inputDigest: string | null;
          decisionGeneration: number | null;
        }[]
      >`
        SELECT e."state"::text AS "state", e."currentDecisionId", e."revision", e."unitCount",
               d."inputDigest", d."generation" AS "decisionGeneration"
        FROM "AnalyticsEntitlement" e
        LEFT JOIN "AnalyticsShadowDecision" d
          ON d."companyId" = e."companyId" AND d."decisionId" = e."currentDecisionId"
        WHERE e."companyId" = ${companyId}::uuid AND e."caseId" = ${caseId}::uuid
        FOR UPDATE OF e
      `;
      const row = current[0];
      // A replay of the same facts is the same answer: no new revision and no new unit.
      if (row !== undefined && row.inputDigest === input.inputDigest && row.state === input.state &&
          row.decisionGeneration === input.claim.generation) {
        await settleClaim({
          claim: input.claim,
          outcome: 'done',
          error: null,
          nextEligibleAt: scheduledDeadline(input),
          at: toIso(now),
        });
        return {
          decisionId: row.currentDecisionId ?? randomUUID(),
          revision: row.revision,
          state: input.state,
        };
      }

      const revision = (row?.revision ?? 0) + 1;
      const decisionId = randomUUID();
      const supersedes = row?.currentDecisionId ?? undefined;
      const decision = shadowOutcomeDecisionSchema.parse({
        companyId,
        decisionId,
        caseId,
        entitlementKey,
        agreementId: input.agreementId,
        agreementVersion: input.agreementVersion,
        generation: input.claim.generation,
        revision,
        ruleVersion: input.ruleVersion,
        configVersion: input.configVersion,
        inputDigest: input.inputDigest,
        state: input.state,
        unitCount: input.unitCount,
        gates: [...input.gates],
        reasons: [...input.reasons],
        ...(input.observation === undefined ? {} : { observation: input.observation }),
        ...(input.observationHours === undefined ? {} : { observationHours: input.observationHours }),
        ...(input.authority === undefined ? {} : { authority: input.authority }),
        ...(supersedes === undefined ? {} : { supersedesDecisionId: supersedes }),
        asOf: input.asOf,
        evaluatedAt: input.evaluatedAt,
        recordedAt: input.recordedAt,
      });

      await persistCitations({
        subjectId: input.claim.subjectId,
        citations: input.citations,
        at: input.evaluatedAt,
        schedule: await retention.getSchedule(),
        onDeleted: input.unitCount === 1 ? 'refuse' : 'skip',
      });

      // The new decision records the reason and which revision it supersedes. Leave the historical
      // positive revision untouched, and avoid capturing our own projection as a new input.
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsShadowDecision" (
          "decisionId", "companyId", "caseId", "entitlementKey", "agreementId",
          "agreementVersion", "generation", "revision", "ruleVersion", "configVersion",
          "inputDigest", "state", "unitCount", "gates", "reasons", "observation",
          "observationHours", "authority", "supersedesDecisionId", "asOf", "evaluatedAt",
          "recordedAt"
        ) VALUES (
          ${decision.decisionId}::uuid, ${companyId}::uuid, ${caseId}::uuid, ${entitlementKey},
          ${decision.agreementId}, ${decision.agreementVersion}, ${decision.generation},
          ${decision.revision}, ${decision.ruleVersion}, ${decision.configVersion},
          ${decision.inputDigest}, ${decision.state}::"AnalyticsDecisionState",
          ${decision.unitCount}, ${decision.gates}, ${decision.reasons},
          ${decision.observation === undefined ? null : JSON.stringify(decision.observation)}::jsonb,
          ${decision.observationHours ?? null},
          ${decision.authority === undefined ? null : JSON.stringify(decision.authority)}::jsonb,
          ${decision.supersedesDecisionId ?? null}::uuid,
          ${evaluatedAt}::timestamptz, ${evaluatedAt}::timestamptz,
          ${new Date(decision.recordedAt)}::timestamptz
        )
      `;

      const deadline = scheduledDeadline(input);
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsEntitlement" (
          "companyId", "caseId", "entitlementKey", "agreementId", "agreementVersion",
          "state", "currentDecisionId", "unitCount", "revision", "observationDeadline", "updatedAt"
        ) VALUES (
          ${companyId}::uuid, ${caseId}::uuid, ${entitlementKey}, ${decision.agreementId},
          ${decision.agreementVersion}, ${decision.state}::"AnalyticsDecisionState",
          ${decision.decisionId}::uuid, ${decision.unitCount}, ${revision},
          ${deadline === null ? null : new Date(deadline)}::timestamptz, ${toIso(now)}::timestamptz
        )
        ON CONFLICT ("companyId", "caseId") DO UPDATE
          SET "state" = EXCLUDED."state",
              "currentDecisionId" = EXCLUDED."currentDecisionId",
              "unitCount" = EXCLUDED."unitCount",
              "revision" = EXCLUDED."revision",
              "agreementId" = EXCLUDED."agreementId",
              "agreementVersion" = EXCLUDED."agreementVersion",
              "observationDeadline" = EXCLUDED."observationDeadline",
              "updatedAt" = EXCLUDED."updatedAt"
      `;

      await settleClaim({
        claim: input.claim,
        outcome: 'done',
        error: null,
        nextEligibleAt: deadline === null || decision.state !== 'pending' ? null : deadline,
        at: toIso(now),
      });
      return { decisionId, revision, state: decision.state };
    },

    // ------------------------------------------------------- fee pattern evidence
    async recordPatternEvidence(input: PatternEvidenceInput) {
      assertCompany(context, input.companyId);
      const requestKey = `${input.patternId}:${input.patternVersion}:${input.window.from}:${input.window.to}`;
      // One proposal per pattern, window and version. The advisory lock makes two workers
      // agree even when neither has committed yet, and the payload digest decides whether a
      // second submission is a replay or a different finding.
      await context.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${companyId}:${requestKey}`}, 0))`;
      const now = context.clock();
      const existing = await context.tx.$queryRaw<
        { proposalId: string; revision: number; state: string }[]
      >`
        SELECT "proposalId", "revision", "state"::text AS "state" FROM "AnalyticsCoachingProposal"
        WHERE "companyId" = ${companyId}::uuid
          AND "patternId" = ${input.patternId}
          AND "patternVersion" = ${input.patternVersion}
          AND "windowFrom" = ${new Date(input.window.from)}::timestamptz
          AND "windowTo" = ${new Date(input.window.to)}::timestamptz
        ORDER BY "createdAt", "proposalId" LIMIT 1 FOR UPDATE
      `;
      const proposalId = existing[0]?.proposalId ?? randomUUID();
      const created = existing[0] === undefined;

      if (existing[0] !== undefined && existing[0].state !== 'edits_requested') {
        return { proposalId, revision: existing[0].revision, created: false };
      }
      if (existing[0] !== undefined) {
        const [prior] = await context.tx.$queryRaw<{ unchanged: boolean; revision: number }[]>`
          SELECT "revision", (
            "observedPattern" = ${input.revision.observedPattern}
            AND "baseline" = ${input.revision.baseline}
            AND "recommendation" = ${input.revision.recommendation}
            AND "trialMetric" = ${input.revision.trialMetric}
            AND "limitations" = ${input.revision.limitations}
            AND "supportingCases" = ${input.revision.supportingCases}
            AND "evidence" = ${JSON.stringify(input.revision.evidence)}::jsonb
          ) AS "unchanged"
          FROM "AnalyticsProposalRevision"
          WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${proposalId}::uuid
          ORDER BY "revision" DESC LIMIT 1
        `;
        if (prior?.unchanged === true) {
          return { proposalId, revision: prior.revision, created: false };
        }
      }

      if (created) {
        await context.tx.$queryRaw`
          INSERT INTO "AnalyticsCoachingProposal" (
            "proposalId", "companyId", "patternId", "patternVersion", "reasonCode",
            "windowFrom", "windowTo", "definitions", "state", "submitterActorId", "revision",
            "createdAt", "updatedAt"
          ) VALUES (
            ${proposalId}::uuid, ${companyId}::uuid, ${input.patternId}, ${input.patternVersion},
            ${publicationReason(input.reasonCode)},
            ${new Date(input.window.from)}::timestamptz, ${new Date(input.window.to)}::timestamptz,
            ${JSON.stringify(input.definitions)}::jsonb, 'draft', ${input.submitterActorId}::uuid,
            1, ${toIso(now)}::timestamptz, ${toIso(now)}::timestamptz
          )
        `;
      }

      const stored = await context.tx.$queryRaw<{ revision: number }[]>`
        SELECT coalesce(max("revision"), 0)::int AS "revision" FROM "AnalyticsProposalRevision"
        WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${proposalId}::uuid
      `;
      const nextRevision = (stored[0]?.revision ?? 0) + 1;
      // The contracts decide whether this revision may exist: supporting cases without cited
      // evidence, or evidence from no case, are refused before a row is written.
      const revision = coachingProposalRevisionSchema.parse({
        companyId,
        proposalId,
        revision: nextRevision,
        ...input.revision,
        createdAt: toIso(now),
      });
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsProposalRevision" (
          "companyId", "proposalId", "revision", "observedPattern", "baseline",
          "recommendation", "trialMetric", "limitations", "supportingCases", "evidence",
          "proposedOwnerActorId", "authorActorId", "createdAt"
        ) VALUES (
          ${companyId}::uuid, ${proposalId}::uuid, ${nextRevision},
          ${revision.observedPattern}, ${revision.baseline}, ${revision.recommendation},
          ${revision.trialMetric}, ${revision.limitations}, ${revision.supportingCases},
          ${JSON.stringify(revision.evidence)}::jsonb,
          ${revision.proposedOwnerActorId ?? null}::uuid, ${revision.authorActorId}::uuid,
          ${toIso(now)}::timestamptz
        )
        ON CONFLICT ("companyId", "proposalId", "revision") DO NOTHING
      `;
      await context.tx.$queryRaw`
        UPDATE "AnalyticsCoachingProposal"
        SET "revision" = GREATEST("revision", ${nextRevision}), "state" = 'draft', "updatedAt" = ${toIso(now)}::timestamptz
        WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${proposalId}::uuid
      `;

      // The evidence a proposal cites is derived text: it expires on the derived schedule,
      // so a proposal cannot outlive the offers it describes.
      const schedule = await retention.getSchedule();
      for (const caseId of new Set(revision.supportingCases)) {
        const subjects = await context.tx.$queryRaw<{ subjectId: string }[]>`
          SELECT "subjectId" FROM "AnalyticsSubject"
          WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
        `;
        const subjectId = subjects[0]?.subjectId;
        if (subjectId === undefined) {
          throw stale('a proposal evidence case is no longer present', { caseId });
        }
        // A draft is indivisible. A missing cited source leaves no actionable proposal.
        await persistCitations({
          subjectId,
          citations: revision.evidence.filter((pointer) => pointer.caseId === caseId),
          at: toIso(now),
          schedule,
          onDeleted: 'refuse',
        });
      }
      return { proposalId, revision: nextRevision, created };
    },

    // ------------------------------------------------------------------- settle
    async settleFailure(input: SettleFailureInput) {
      const delay = evaluationRetryDelayMs(input.claim.attemptCount);
      const now = context.clock();
      if (delay === null) {
        await settleClaim({
          claim: input.claim,
          outcome: 'exhausted',
          error: input.error.slice(0, 500),
          nextEligibleAt: null,
          at: toIso(now),
        });
        return { state: 'exhausted' as const };
      }
      await settleClaim({
        claim: input.claim,
        outcome: 'retrying',
        error: input.error.slice(0, 500),
        nextEligibleAt: toIso(new Date(now.getTime() + delay)),
        at: toIso(now),
      });
      return { state: 'retrying' as const };
    },

    async discardStaleQaAuthorization(claim: EvaluationClaim) {
      if (claim.authorizationReviewId === undefined) return;
      await settleClaim({
        claim, outcome: 'pending', releaseAuthorization: true, resetAttempts: true,
        error: 'qa_authorization_stale', nextEligibleAt: toIso(context.clock()), at: toIso(context.clock()),
      });
    },

    async settleWithoutResult(input: SettleWithoutResultInput) {
      await settleClaim({
        claim: input.claim,
        outcome: input.outcome,
        releaseAuthorization: input.claim.authorizationReviewId !== undefined,
        error: input.reason.slice(0, 500),
        nextEligibleAt: null,
        at: toIso(context.clock()),
      });
    },

    // ------------------------------------------------------------------ sweeps
    async sweepExpiredLeases(input: { readonly at?: string; readonly limit?: number } = {}) {
      const at = input.at === undefined ? context.clock().toISOString() : input.at;
      const limit = Math.min(Math.max(input.limit ?? 500, 1), 5_000);
      // A lease that outlived its worker is not a decision: it is work again. An item whose
      // attempt budget is spent is labelled exhausted instead of being retried forever.
      const rows = await context.tx.$queryRaw<{ state: string }[]>`
        WITH due AS (
          SELECT "workItemId" FROM "AnalyticsWorkItem"
          WHERE "companyId" = ${companyId}::uuid
            AND "state" = 'claimed'
            AND "leaseExpiresAt" IS NOT NULL
            AND "leaseExpiresAt" <= ${new Date(at)}::timestamptz
          ORDER BY "leaseExpiresAt"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "AnalyticsWorkItem" w
        SET "state" = (CASE WHEN w."attemptCount" >= w."maxAttempts" THEN 'exhausted' ELSE 'retrying' END)::"AnalyticsWorkState",
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "claimedBy" = NULL,
            "lastError" = 'lease_expired',
            "nextEligibleAt" = ${new Date(at)}::timestamptz,
            "completedAt" = CASE WHEN w."attemptCount" >= w."maxAttempts" THEN ${new Date(at)}::timestamptz ELSE NULL END,
            "updatedAt" = ${new Date(at)}::timestamptz
        FROM due
        WHERE w."workItemId" = due."workItemId"
          AND w."companyId" = ${companyId}::uuid
        RETURNING w."state"::text AS "state"
      `;
      let retrying = 0;
      let exhausted = 0;
      for (const row of rows) {
        if (row.state === 'exhausted') exhausted += 1;
        else retrying += 1;
      }
      return { retrying, exhausted };
    },

    async sweepDueDeadlines(input: { readonly at?: string; readonly limit?: number } = {}) {
      const at = input.at === undefined ? context.clock().toISOString() : input.at;
      const limit = Math.min(Math.max(input.limit ?? 500, 1), 5_000);
      // An observation deadline that has passed re-opens eligibility for that case without
      // touching its generation: no source changed, the clock did.
      const rows = await context.tx.$queryRaw<{ workItemId: string }[]>`
        WITH due AS (
          SELECT w."workItemId"
          FROM "AnalyticsWorkItem" w
          JOIN "AnalyticsSubject" s
            ON s."companyId" = w."companyId" AND s."subjectId" = w."subjectId"
          JOIN "AnalyticsEntitlement" e
            ON e."companyId" = s."companyId" AND e."caseId" = s."caseId"
          WHERE w."companyId" = ${companyId}::uuid
            AND w."component" = 'eligibility'
            AND w."state" IN ('done', 'unscored', 'exhausted')
            AND e."state" = 'pending'
            AND e."observationDeadline" IS NOT NULL
            AND e."observationDeadline" <= ${new Date(at)}::timestamptz
          ORDER BY e."observationDeadline"
          LIMIT ${limit}
          FOR UPDATE OF w SKIP LOCKED
        )
        UPDATE "AnalyticsWorkItem" w
        SET "state" = 'pending',
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "claimedBy" = NULL,
            "nextEligibleAt" = ${new Date(at)}::timestamptz,
            "completedAt" = NULL,
            "updatedAt" = ${new Date(at)}::timestamptz
        FROM due
        WHERE w."workItemId" = due."workItemId"
        RETURNING w."workItemId"
      `;
      return { requeued: rows.length };
    },

    // ------------------------------------------------------------------ reports
    async counts(input: { readonly at?: string } = {}): Promise<EvaluationCounts> {
      const at = input.at === undefined ? context.clock().toISOString() : input.at;
      const rows = await context.tx.$queryRaw<
        {
          component: AnalyticsComponent;
          total: bigint;
          pending: bigint;
          scheduled: bigint;
          claimed: bigint;
          staleCount: bigint;
          dirty: bigint;
          done: bigint;
          unscored: bigint;
          exhausted: bigint;
        }[]
      >`
        SELECT w."component"::text AS "component",
               count(*)::bigint AS "total",
               count(*) FILTER (
                 WHERE w."state" IN ('pending', 'retrying')
                   AND (w."nextEligibleAt" IS NULL OR w."nextEligibleAt" <= ${new Date(at)}::timestamptz)
               )::bigint AS "pending",
               count(*) FILTER (
                 WHERE w."state" IN ('pending', 'retrying')
                   AND w."nextEligibleAt" > ${new Date(at)}::timestamptz
               )::bigint AS "scheduled",
               count(*) FILTER (
                 WHERE w."state" = 'claimed'
                   AND (w."leaseExpiresAt" IS NULL OR w."leaseExpiresAt" > ${new Date(at)}::timestamptz)
               )::bigint AS "claimed",
               count(*) FILTER (
                 WHERE w."state" = 'claimed'
                   AND w."leaseExpiresAt" IS NOT NULL
                   AND w."leaseExpiresAt" <= ${new Date(at)}::timestamptz
               )::bigint AS "staleCount",
               count(*) FILTER (WHERE w."generation" < s."sourceGeneration")::bigint AS "dirty",
               count(*) FILTER (WHERE w."state" = 'done')::bigint AS "done",
               count(*) FILTER (WHERE w."state" = 'unscored')::bigint AS "unscored",
               count(*) FILTER (WHERE w."state" = 'exhausted')::bigint AS "exhausted"
        FROM "AnalyticsWorkItem" w
        JOIN "AnalyticsSubject" s
          ON s."companyId" = w."companyId" AND s."subjectId" = w."subjectId"
        WHERE w."companyId" = ${companyId}::uuid
          AND s."retiredAt" IS NULL
        GROUP BY w."component"
        ORDER BY w."component"
      `;
      return {
        at,
        components: rows.map((row) => ({
          component: row.component,
          total: Number(row.total),
          pending: Number(row.pending),
          scheduled: Number(row.scheduled),
          claimed: Number(row.claimed),
          stale: Number(row.staleCount),
          dirty: Number(row.dirty),
          done: Number(row.done),
          unscored: Number(row.unscored),
          exhausted: Number(row.exhausted),
        })),
      };
    },

    async redrive(input: RedriveInput) {
      const work = await context.tx.analyticsWorkItem.findFirst({
        where: { companyId, workItemId: input.workItemId },
        select: { subjectId: true },
      });
      const previous = work === null ? null : await readSubjectRow(work.subjectId);
      if (previous?.caseId == null ||
          await createCoordinationCaseRepository(context).lock(companyId, previous.caseId) === null) {
        throw notFound('the work item is not in a case a redrive can restart', { workItemId: input.workItemId });
      }
      await context.tx.$queryRaw`
        SELECT "subjectId" FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${previous.subjectId}::uuid
        FOR UPDATE
      `;
      const fence = await retention.readSubjectFence({ subjectId: previous.subjectId });
      if (fence?.tombstoneEpoch != null) {
        throw stale('the work item cannot be restarted after source deletion', { workItemId: input.workItemId });
      }
      const rows = await context.tx.$queryRaw<
        { workItemId: string; subjectId: string }[]
      >`
        SELECT w."workItemId", w."subjectId"
        FROM "AnalyticsWorkItem" w
        JOIN "AnalyticsSubject" s
          ON s."companyId" = w."companyId" AND s."subjectId" = w."subjectId"
        WHERE w."companyId" = ${companyId}::uuid
          AND w."workItemId" = ${input.workItemId}::uuid
          AND w."state" IN ('exhausted', 'unscored', 'done')
          AND s."retiredAt" IS NULL
        FOR UPDATE OF w
      `;
      const row = rows[0];
      if (row === undefined) {
        throw notFound('the work item is not in a state a redrive can restart', {
          workItemId: input.workItemId,
        });
      }
      const subject = await readSubjectRow(row.subjectId);
      if (subject === null || subject.caseId === null) {
        throw contractViolation('a redrive is audited against the ticket it restarts', {
          workItemId: input.workItemId,
        });
      }
      // The redrive is a fact in its own right, recorded before the item is queued, so a
      // report can explain why work that was labelled exhausted runs again.
      await appendLifecycle({
        eventId: lifecycleEventId('redrive', { workItemId: input.workItemId, at: input.at }),
        caseId: subject.caseId,
        kind: 'regrade_requested',
        authority: 'analytics_redrive',
        actorId: input.actorId,
        reasonCode: publicationReason(input.reason),
        reason: input.reason.slice(0, 500),
        effectiveAt: input.at,
        recordedAt: input.at,
        generation: subject.sourceGeneration,
      });
      await context.tx.$queryRaw`
        UPDATE "AnalyticsWorkItem"
        SET "state" = 'pending',
            "attemptCount" = 0,
            "generation" = (
              SELECT "sourceGeneration" FROM "AnalyticsSubject"
              WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${row.subjectId}::uuid
            ),
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "claimedBy" = NULL,
            "lastError" = ${input.reason.slice(0, 500)},
            "nextEligibleAt" = ${new Date(input.at)}::timestamptz,
            "completedAt" = NULL,
            "updatedAt" = ${new Date(input.at)}::timestamptz
        WHERE "companyId" = ${companyId}::uuid AND "workItemId" = ${input.workItemId}::uuid
      `;
    },

    // ---------------------------------------------------------------- lifecycle
    async recordLifecycle(input: RecordLifecycleInput) {
      const subject = await context.tx.$queryRaw<{ sourceGeneration: number }[]>`
        SELECT "sourceGeneration" FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${input.caseId}::uuid
      `;
      const created = await appendLifecycle({
        ...input,
        generation: subject[0]?.sourceGeneration ?? 1,
      });
      return { eventId: input.eventId, created };
    },
  };
}

/**
 * The deadline a pending decision has to be re-evaluated at, or null.
 *
 * It is written to the entitlement for a reader and to the work item for the sweep, so a
 * running observation period becomes due work exactly once it elapses.
 */
function scheduledDeadline(input: ShadowDecisionPublicationInput): string | null {
  if (input.state !== 'pending') return null;
  return input.observation?.deadline ?? null;
}

function toRubricVersion(row: RubricRow): RubricVersion {
  return rubricVersionSchema.parse({
    companyId: row.companyId,
    rubricId: row.rubricId,
    version: row.version,
    status: row.status,
    ownerActorId: row.ownerActorId,
    languages: row.languages ?? [],
    workflows: row.workflows ?? [],
    effectiveFrom: toIso(row.effectiveFrom),
    ...(row.effectiveTo === null ? {} : { effectiveTo: toIso(row.effectiveTo) }),
    criteria: row.criteria,
    definitionDigest: row.definitionDigest,
    ...(row.publishedAt === null ? {} : { publishedAt: toIso(row.publishedAt) }),
    createdAt: toIso(row.createdAt),
  });
}

function toTaxonomyVersion(row: TaxonomyRow): TaxonomyVersion {
  return taxonomyVersionSchema.parse({
    companyId: row.companyId,
    taxonomyId: row.taxonomyId,
    version: row.version,
    status: row.status,
    ownerActorId: row.ownerActorId,
    languages: row.languages ?? [],
    effectiveFrom: toIso(row.effectiveFrom),
    ...(row.effectiveTo === null ? {} : { effectiveTo: toIso(row.effectiveTo) }),
    topics: row.topics,
    definitionDigest: row.definitionDigest,
    ...(row.publishedAt === null ? {} : { publishedAt: toIso(row.publishedAt) }),
    createdAt: toIso(row.createdAt),
  });
}

function toAgreementVersion(row: AgreementRow): BookingAgreementVersion {
  return bookingAgreementVersionSchema.parse({
    companyId: row.companyId,
    agreementId: row.agreementId,
    version: row.version,
    status: row.status,
    ownerActorId: row.ownerActorId,
    coveredOutcomes: row.coveredOutcomes ?? [],
    observationHours: row.observationHours,
    requiresHistoricalAuthority: row.requiresHistoricalAuthority,
    effectiveFrom: toIso(row.effectiveFrom),
    ...(row.effectiveTo === null ? {} : { effectiveTo: toIso(row.effectiveTo) }),
    definitionDigest: row.definitionDigest,
    ...(row.publishedAt === null ? {} : { publishedAt: toIso(row.publishedAt) }),
    createdAt: toIso(row.createdAt),
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * One company transaction per phase, with the store bound to it.
 *
 * `snapshot` uses `RepeatableRead`, so every page of a transcript comes from one instant.
 * `transaction` is a normal read-committed write transaction: publication locks the rows it
 * compares instead of hoping a snapshot held. A serialization failure is an error like any
 * other and takes the worker's retry path.
 */
export interface AnalyticsEvaluationRunner {
  transaction<T>(work: (evaluation: AnalyticsEvaluationStore) => Promise<T>): Promise<T>;
  snapshot<T>(work: (evaluation: AnalyticsEvaluationStore) => Promise<T>): Promise<T>;
}

export interface CreateAnalyticsEvaluationRunnerOptions {
  readonly prisma: PrismaClient;
  readonly companyId: string;
  readonly clock?: () => Date;
  readonly claimLeaseMs?: number;
  readonly merchantEffect?: EvaluationMerchantEffectPort;
  readonly snapshot?: EvaluationSnapshotLimits;
}

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export function createAnalyticsEvaluationRunner(
  options: CreateAnalyticsEvaluationRunnerOptions,
): AnalyticsEvaluationRunner {
  const clock = options.clock ?? (() => new Date());
  const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  const storeOptions: CreateAnalyticsEvaluationStoreOptions = {
    ...(options.merchantEffect === undefined ? {} : { merchantEffect: options.merchantEffect }),
    ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
  };

  function open<T>(
    work: (evaluation: AnalyticsEvaluationStore) => Promise<T>,
    readOnly: boolean,
  ): Promise<T> {
    if (typeof options.companyId !== 'string' || options.companyId.length === 0) {
      throw contractViolation('the analytics runner needs the company it runs for', {});
    }
    return options.prisma.$transaction(
      async (tx) => {
        const evaluation = createAnalyticsEvaluationStore(
          { tx, companyId: options.companyId, clock, claimLeaseMs },
          storeOptions,
        );
        return work(evaluation);
      },
      readOnly ? { ...TRANSACTION_OPTIONS, isolationLevel: 'RepeatableRead' } : TRANSACTION_OPTIONS,
    );
  }

  return {
    transaction: (work) => open(work, false),
    snapshot: (work) => open(work, true),
  };
}
