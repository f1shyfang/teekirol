/**
 * The evaluator worker's narrow port.
 *
 * The worker reads one scoped snapshot, evaluates it with the pure domain reducers and
 * publishes one revision per component. It owns no query and no transaction: both belong to
 * `packages/db/src/analytics/evaluation-store.ts`, which is where the ServiceCase lock, the
 * merchant-effect check and the compare-and-swap publication live.
 *
 * These declarations mirror that store's exported shapes one-for-one. `@teekirol/db` does
 * not re-export its analytics evaluation module yet, and this package may not reach into
 * another package's source tree, so the port is declared here and structurally checked at
 * the single wiring site (`createAnalyticsWorker` is handed the runner). When the next pass
 * adds `export type * from './analytics/evaluation-store.js'` to the package entrypoint,
 * this file is deleted and the import becomes `@teekirol/db`.
 *
 * The mirror is deliberately limited to what the worker touches. Anything the worker does
 * not call is not declared here, so a signature that drifts on the store side breaks the
 * wiring rather than passing silently.
 */
import type { QaCorrectionResult } from '@teekirol/db';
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

/** One claimed work item, with the lease and generation a publication must still hold. */
export interface WorkerClaim {
  readonly companyId: string;
  readonly workItemId: string;
  readonly subjectId: string;
  readonly subject: AnalyticsSubject;
  readonly component: AnalyticsComponent;
  readonly generation: number;
  readonly deletionEpoch: number;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
  readonly claimedAt: string;
  readonly authorizationReviewId?: string;
}

export interface WorkerTurn {
  readonly messageId: string;
  readonly inReplyToMessageId?: string;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: string;
  readonly contentKind: string;
  readonly createdAt: string;
  readonly sequence: number;
  readonly resolutionClaimKind: string | null;
  /** The structured claim the reply was written with, when it carried one. */
  readonly resolutionClaim: unknown;
  readonly text: string;
  readonly contentComplete: boolean;
  readonly provenance: TurnProvenance | null;
  readonly replyBasis: ReplyBasis | null;
}

export interface WorkerOperationAttempt {
  readonly attemptNumber: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: string;
}

export interface WorkerOperationConfirmation {
  readonly confirmationId: string;
  readonly confirmedByActorId: string;
  readonly confirmedByKind: string;
  readonly parametersDigest: string;
  readonly confirmedAt: string;
}

export interface WorkerOperation {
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
  readonly proposalParameters: unknown;
  readonly confirmation: WorkerOperationConfirmation | null;
  readonly attempts: readonly WorkerOperationAttempt[];
  readonly dispatchAuthorization: DispatchAuthorization | null;
}

export interface WorkerCase {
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

export interface WorkerHandoff {
  readonly handoffId: string;
  readonly status: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly acceptedAt: string | null;
  readonly completedAt: string | null;
}

export interface WorkerHold extends ResolutionHold {
  readonly dispositionKind: string | null;
  readonly dispositionRecordedAt?: string;
}

export interface WorkerEntitlement {
  readonly entitlementKey: string;
  readonly state: string;
  readonly unitCount: number;
  readonly revision: number;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly observationDeadline: string | null;
  readonly currentDecisionId: string | null;
  readonly decisionState: string | null;
  readonly decisionUnitCount: number | null;
  readonly decisionInputDigest: string | null;
  readonly observationStartsAt: string | null;
}

export interface WorkerPolicyDecision {
  readonly decisionId: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly outcome: string;
  readonly approvalRequired: boolean;
}

export interface WorkerApproval {
  readonly approvalId: string;
  readonly decisionId: string;
  readonly status: string;
}

export type WorkerSnapshotIncomplete =
  | 'transcript_truncated'
  | 'lifecycle_over_limit'
  | 'source_expired'
  | 'reply_source_expired'
  | 'merchant_history_unreadable'
  | 'retention_unscheduled'
  | 'subject_retired'
  | 'subject_moved_while_reading';

export interface WorkerSnapshot {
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
  readonly case: WorkerCase | null;
  readonly turns: readonly WorkerTurn[];
  readonly operations: readonly WorkerOperation[];
  readonly handoffs: readonly WorkerHandoff[];
  readonly openHolds: readonly ResolutionHold[];
  readonly holds: readonly WorkerHold[];
  readonly lifecycle: readonly AnalyticsLifecycleEvent[];
  readonly provenanceTurns: number;
  readonly entitlement: WorkerEntitlement | null;
  readonly policyDecisions: readonly WorkerPolicyDecision[];
  readonly approvals: readonly WorkerApproval[];
  readonly merchantOutstanding: number | null;
  readonly merchantBlocker: string | null;
  readonly incomplete: readonly WorkerSnapshotIncomplete[];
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

export interface WorkerPublicationAudit {
  readonly authority: string;
  readonly actorId?: string;
  readonly reasonCode: string;
  readonly reason?: string;
}

export interface WorkerAssessmentPublication {
  readonly claim: WorkerClaim;
  readonly language: string;
  readonly evaluator: AnalyticsEvaluator;
  readonly definitions: AnalyticsDefinitionPin;
  readonly weights: Readonly<Record<string, number>>;
  readonly findings: readonly QaCriterionFinding[];
  readonly total: QaAssessmentTotal;
  readonly inputDigest: string;
  readonly asOf: string;
  readonly evaluatedAt: string;
  readonly citations: readonly AnalyticsEvidencePointer[];
  readonly audit: WorkerPublicationAudit;
}

export interface WorkerTopicPublication {
  readonly claim: WorkerClaim;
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
  readonly audit: WorkerPublicationAudit;
}

export interface WorkerDecisionPublication {
  readonly claim: WorkerClaim;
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
  readonly audit: WorkerPublicationAudit;
}

/** A proposal revision as the producer knows it; the store assigns id, revision and time. */
export type WorkerPatternEvidenceRevision = Omit<
  CoachingProposalRevision,
  'companyId' | 'proposalId' | 'revision' | 'createdAt'
>;

export interface WorkerPatternEvidence {
  readonly companyId: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly definitions: AnalyticsDefinitionPin;
  readonly submitterActorId: string;
  readonly revision: WorkerPatternEvidenceRevision;
  readonly audit: WorkerPublicationAudit;
}

export interface WorkerComponentCounts {
  readonly component: AnalyticsComponent;
  readonly total: number;
  readonly pending: number;
  readonly scheduled: number;
  readonly claimed: number;
  readonly stale: number;
  readonly dirty: number;
  readonly done: number;
  readonly unscored: number;
  readonly exhausted: number;
}

export interface WorkerCounts {
  readonly at: string;
  readonly components: readonly WorkerComponentCounts[];
}

/** The store operations one worker pass uses, in the order it uses them. */
export interface AnalyticsWorkerStore {
  claim(input: {
    readonly component: AnalyticsComponent;
    readonly claimedBy: string;
    readonly leaseMs: number;
  }): Promise<WorkerClaim | null>;
  readSnapshot(input: { readonly claim: WorkerClaim }): Promise<WorkerSnapshot>;
  publishAssessment(input: WorkerAssessmentPublication): Promise<{ assessmentId: string; revision: number }>;
  publishTopicAssignment(input: WorkerTopicPublication): Promise<{ assignmentId: string; revision: number }>;
  publishShadowDecision(input: WorkerDecisionPublication): Promise<{
    decisionId: string;
    revision: number;
    state: ShadowDecisionState;
  }>;
  recordPatternEvidence(input: WorkerPatternEvidence): Promise<{
    proposalId: string;
    revision: number;
    created: boolean;
  }>;
  settleFailure(input: { readonly claim: WorkerClaim; readonly error: string }): Promise<{
    state: 'retrying' | 'exhausted';
  }>;
  discardStaleQaAuthorization?(claim: WorkerClaim): Promise<void>;
  settleWithoutResult(input: {
    readonly claim: WorkerClaim;
    readonly outcome: 'unscored' | 'exhausted';
    readonly reason: string;
  }): Promise<void>;
  sweepExpiredLeases(input?: { readonly at?: string; readonly limit?: number }): Promise<{
    retrying: number;
    exhausted: number;
  }>;
  sweepDueDeadlines(input?: { readonly at?: string; readonly limit?: number }): Promise<{ requeued: number }>;
  counts(input?: { readonly at?: string }): Promise<WorkerCounts>;
  redrive(input: RedriveWorkInput): Promise<void>;
  recordLifecycle(input: RecordLifecycleFactInput): Promise<{ eventId: string; created: boolean }>;
}

export interface RedriveWorkInput {
  readonly workItemId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly at: string;
}

export interface RecordLifecycleFactInput {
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

/**
 * The transaction boundary, one call per phase.
 *
 * `transaction` is a write transaction (claim, publish, settle) and `snapshot` is a
 * repeatable-read one. The worker never nests them, so a publication can never be part of
 * the read it was computed from.
 */
export interface AnalyticsWorkerRuntime {
  transaction<T>(work: (store: AnalyticsWorkerStore) => Promise<T>): Promise<T>;
  snapshot<T>(work: (store: AnalyticsWorkerStore) => Promise<T>): Promise<T>;
}
