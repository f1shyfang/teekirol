-- Coach, Topics and shadow-eligibility analytics.
--
-- Additive over the concierge and coordination store: no existing table or column
-- changes, and an older application keeps reading and writing every pre-existing row.
--
-- The database decides the identities the evaluator relies on:
--   - one subject per (company, case) and per (company, unlinked message), with a
--     check constraint that a subject is exactly one of the two;
--   - one change event per (company, event key), so a replay is a no-op;
--   - one work item per (company, subject, component), so QA, Topics and eligibility
--     fail independently;
--   - one result per (company, subject, generation, definition + evaluator versions);
--   - one current entitlement per (company, case);
--   - one hold per (company, case, canonical message);
--   - at most one terminal proposal review per (proposal, revision);
--   - published definition intervals that cannot overlap in one tenant scope.
--
-- Change capture is installed before any scan runs. The capture writes metadata only:
-- no transcript text, no reply body and no customer contact detail is copied into the
-- journal, so it can never become a second copy of the conversation.

-- CreateEnum
CREATE TYPE "AnalyticsSubjectKind" AS ENUM ('case', 'provisional');

-- CreateEnum
CREATE TYPE "AnalyticsDiscoveredBy" AS ENUM ('capture', 'backfill', 'provisional');

-- CreateEnum
CREATE TYPE "AnalyticsComponent" AS ENUM ('qa', 'topic', 'eligibility');

-- CreateEnum
CREATE TYPE "AnalyticsWorkState" AS ENUM ('pending', 'claimed', 'retrying', 'done', 'unscored', 'exhausted');

-- CreateEnum
CREATE TYPE "AnalyticsChangeKind" AS ENUM ('case_changed', 'message_changed', 'attachment_changed', 'turn_provenance_changed', 'reply_basis_changed', 'operation_changed', 'operation_attempt_changed', 'proposal_changed', 'policy_decision_changed', 'confirmation_changed', 'approval_changed', 'handoff_changed', 'ownership_changed', 'audit_recorded', 'verification_changed', 'dispatch_authorization_changed', 'coordination_run_changed', 'outreach_delivery_changed', 'outreach_evidence_changed', 'outreach_publication_changed', 'hold_changed', 'lifecycle_changed', 'definition_published', 'evidence_expired');

-- CreateEnum
CREATE TYPE "AnalyticsChangeOperation" AS ENUM ('insert', 'update', 'delete');

-- CreateEnum
CREATE TYPE "AnalyticsDefinitionStatus" AS ENUM ('draft', 'published', 'retired');

-- CreateEnum
CREATE TYPE "AnalyticsAssessmentKind" AS ENUM ('initial', 'regrade', 'correction');

-- CreateEnum
CREATE TYPE "AnalyticsAssessmentState" AS ENUM ('published', 'retracted', 'superseded');

-- CreateEnum
CREATE TYPE "AnalyticsTotalState" AS ENUM ('scored', 'unscored');

-- CreateEnum
CREATE TYPE "AnalyticsTopicState" AS ENUM ('assigned', 'unknown', 'ambiguous', 'insufficient');

-- CreateEnum
CREATE TYPE "AnalyticsTopicUnknownReason" AS ENUM ('no_phrase_matched', 'phrase_ambiguity', 'insufficient_material', 'source_expired', 'outside_supported_language');

-- CreateEnum
CREATE TYPE "AnalyticsQaReviewDisposition" AS ENUM ('affirmed', 'corrected', 'insufficient_evidence');

-- CreateEnum
CREATE TYPE "AnalyticsProposalState" AS ENUM ('draft', 'submitted', 'edits_requested', 'accepted', 'rejected', 'superseded');

-- CreateEnum
CREATE TYPE "AnalyticsReviewDecision" AS ENUM ('accept', 'reject', 'request_edits');

-- CreateEnum
CREATE TYPE "AnalyticsDecisionState" AS ENUM ('excluded', 'hold', 'no_unit', 'pending', 'eligible', 'retracted');

-- CreateEnum
CREATE TYPE "AnalyticsHoldState" AS ENUM ('open', 'cleared', 'excluded');

-- CreateEnum
CREATE TYPE "AnalyticsHoldDispositionKind" AS ENUM ('clear_harmless', 'clear_corroborated', 'exclude_transfer_request', 'exclude_wrong_effect', 'remain_disputed');

-- CreateEnum
CREATE TYPE "AnalyticsAuthorKind" AS ENUM ('customer', 'operator', 'automation', 'system');

-- CreateEnum
CREATE TYPE "AnalyticsHandlingKind" AS ENUM ('customer_turn', 'automated_reply', 'human_reply', 'recorded_handling', 'mechanical_receipt');

-- CreateEnum
CREATE TYPE "AnalyticsLifecycleKind" AS ENUM ('case_created', 'case_resolved', 'case_reopened', 'case_re_resolved', 'ownership_changed', 'handoff_recorded', 'escalation_recorded', 'dispute_opened', 'dispute_resolved', 'correction_recorded', 'manual_outcome_recorded', 'source_deleted', 'source_expired', 'regrade_requested', 'adjudication_recorded', 'eligibility_retracted');

-- CreateEnum
CREATE TYPE "AnalyticsJobKind" AS ENUM ('inventory_backfill', 'retention_sweep', 'source_reconcile');

-- CreateEnum
CREATE TYPE "AnalyticsJobState" AS ENUM ('pending', 'running', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "AnalyticsSnapshotKind" AS ENUM ('evidence', 'backfill_manifest');

-- CreateEnum
CREATE TYPE "AnalyticsDeletionScope" AS ENUM ('company', 'case', 'subject', 'expired_sources');

-- CreateTable
CREATE TABLE "AnalyticsSubject" (
    "subjectId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectKind" "AnalyticsSubjectKind" NOT NULL,
    "caseId" UUID,
    "messageId" UUID,
    "channel" "Channel" NOT NULL,
    "caseCreatedAt" TIMESTAMPTZ(3),
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL,
    "discoveredBy" "AnalyticsDiscoveredBy" NOT NULL,
    "sourceGeneration" INTEGER NOT NULL DEFAULT 1,
    "deletionEpoch" INTEGER NOT NULL DEFAULT 0,
    "retiredAt" TIMESTAMPTZ(3),
    "retiredIntoSubjectId" UUID,
    "lastChangedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsSubject_pkey" PRIMARY KEY ("subjectId")
);

-- CreateTable
CREATE TABLE "AnalyticsSubjectGeneration" (
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "fingerprint" VARCHAR(71),
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsSubjectGeneration_pkey" PRIMARY KEY ("companyId","subjectId","generation")
);

-- CreateTable
CREATE TABLE "AnalyticsWorkItem" (
    "workItemId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "component" "AnalyticsComponent" NOT NULL,
    "state" "AnalyticsWorkState" NOT NULL,
    "generation" INTEGER NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "leaseToken" UUID,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "claimedBy" VARCHAR(200),
    "nextEligibleAt" TIMESTAMPTZ(3),
    "lastError" VARCHAR(500),
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsWorkItem_pkey" PRIMARY KEY ("workItemId")
);

-- CreateTable
CREATE TABLE "AnalyticsChangeEvent" (
    "eventId" BIGSERIAL NOT NULL,
    "companyId" UUID NOT NULL,
    "eventKey" VARCHAR(200) NOT NULL,
    "kind" "AnalyticsChangeKind" NOT NULL,
    "operation" "AnalyticsChangeOperation" NOT NULL,
    "sourceId" VARCHAR(200) NOT NULL,
    "sourceVersion" VARCHAR(120),
    "caseId" UUID,
    "messageId" UUID,
    "caseIdOld" UUID,
    "caseIdNew" UUID,
    "statusOld" VARCHAR(40),
    "statusNew" VARCHAR(40),
    "payload" JSONB,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AnalyticsChangeEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "AnalyticsCaptureCheckpoint" (
    "companyId" UUID NOT NULL,
    "lastEventId" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsCaptureCheckpoint_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "AnalyticsBackfillRun" (
    "runId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "kind" VARCHAR(40) NOT NULL,
    "state" "AnalyticsJobState" NOT NULL,
    "cursorCaseId" UUID,
    "cursorMessageId" UUID,
    "pagesCompleted" INTEGER NOT NULL DEFAULT 0,
    "casesScanned" INTEGER NOT NULL DEFAULT 0,
    "messagesScanned" INTEGER NOT NULL DEFAULT 0,
    "provisionalScanned" INTEGER NOT NULL DEFAULT 0,
    "casesComplete" BOOLEAN NOT NULL DEFAULT false,
    "messagesComplete" BOOLEAN NOT NULL DEFAULT false,
    "sourceCaseCount" INTEGER,
    "sourceMessageCount" INTEGER,
    "manifest" JSONB,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsBackfillRun_pkey" PRIMARY KEY ("runId")
);

-- CreateTable
CREATE TABLE "AnalyticsSnapshot" (
    "snapshotId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "kind" "AnalyticsSnapshotKind" NOT NULL,
    "inputDigest" VARCHAR(71) NOT NULL,
    "pageCount" INTEGER NOT NULL DEFAULT 0,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "lastMessageId" UUID,
    "manifest" JSONB,
    "asOf" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AnalyticsSnapshot_pkey" PRIMARY KEY ("snapshotId")
);

-- CreateTable
CREATE TABLE "AnalyticsEvidenceLink" (
    "evidenceId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "source" VARCHAR(40) NOT NULL,
    "sourceId" VARCHAR(200) NOT NULL,
    "sourceVersion" VARCHAR(120) NOT NULL,
    "digest" VARCHAR(71),
    "spanStart" INTEGER,
    "spanEnd" INTEGER,
    "structured" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AnalyticsEvidenceLink_pkey" PRIMARY KEY ("evidenceId")
);

-- CreateTable
CREATE TABLE "AnalyticsRubricVersion" (
    "companyId" UUID NOT NULL,
    "rubricId" VARCHAR(64) NOT NULL,
    "version" VARCHAR(20) NOT NULL,
    "status" "AnalyticsDefinitionStatus" NOT NULL,
    "ownerActorId" UUID NOT NULL,
    "languages" TEXT[],
    "workflows" TEXT[],
    "criteria" JSONB NOT NULL,
    "definitionDigest" VARCHAR(71) NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "publishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsRubricVersion_pkey" PRIMARY KEY ("companyId","rubricId","version")
);

-- CreateTable
CREATE TABLE "AnalyticsTaxonomyVersion" (
    "companyId" UUID NOT NULL,
    "taxonomyId" VARCHAR(64) NOT NULL,
    "version" VARCHAR(20) NOT NULL,
    "status" "AnalyticsDefinitionStatus" NOT NULL,
    "ownerActorId" UUID NOT NULL,
    "languages" TEXT[],
    "topics" JSONB NOT NULL,
    "definitionDigest" VARCHAR(71) NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "publishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsTaxonomyVersion_pkey" PRIMARY KEY ("companyId","taxonomyId","version")
);

-- CreateTable
CREATE TABLE "AnalyticsAgreementVersion" (
    "companyId" UUID NOT NULL,
    "agreementId" VARCHAR(64) NOT NULL,
    "version" VARCHAR(20) NOT NULL,
    "status" "AnalyticsDefinitionStatus" NOT NULL,
    "ownerActorId" UUID NOT NULL,
    "coveredOutcomes" TEXT[],
    "observationHours" INTEGER NOT NULL,
    "requiresHistoricalAuthority" BOOLEAN NOT NULL DEFAULT true,
    "definitionDigest" VARCHAR(71) NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "publishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsAgreementVersion_pkey" PRIMARY KEY ("companyId","agreementId","version")
);

-- CreateTable
CREATE TABLE "AnalyticsAssessment" (
    "assessmentId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "kind" "AnalyticsAssessmentKind" NOT NULL,
    "state" "AnalyticsAssessmentState" NOT NULL,
    "supersedesAssessmentId" UUID,
    "definitions" JSONB NOT NULL,
    "rubricId" VARCHAR(64) NOT NULL,
    "rubricVersion" VARCHAR(20) NOT NULL,
    "rubricDigest" VARCHAR(71) NOT NULL,
    "evaluatorBuild" VARCHAR(120) NOT NULL,
    "rulesVersion" VARCHAR(20) NOT NULL,
    "promptVersion" VARCHAR(40),
    "language" VARCHAR(10) NOT NULL,
    "inputDigest" VARCHAR(71) NOT NULL,
    "asOf" TIMESTAMPTZ(3) NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL,
    "findings" JSONB NOT NULL,
    "totalState" "AnalyticsTotalState" NOT NULL,
    "totalTenths" INTEGER,
    "unscoredReason" VARCHAR(64),
    "reviewRevision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ(3),
    "retractedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AnalyticsAssessment_pkey" PRIMARY KEY ("assessmentId")
);

-- CreateTable
CREATE TABLE "AnalyticsAssessmentReview" (
    "reviewId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "assessmentId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "disposition" "AnalyticsQaReviewDisposition" NOT NULL,
    "reviewerActorId" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "evidenceGeneration" INTEGER NOT NULL,
    "evidence" JSONB NOT NULL,
    "requestKey" VARCHAR(120) NOT NULL,
    "supersedesReviewId" UUID,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsAssessmentReview_pkey" PRIMARY KEY ("reviewId")
);

-- CreateTable
CREATE TABLE "AnalyticsTopicAssignment" (
    "assignmentId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "supersedesAssignmentId" UUID,
    "definitions" JSONB NOT NULL,
    "taxonomyId" VARCHAR(64) NOT NULL,
    "taxonomyVersion" VARCHAR(20) NOT NULL,
    "taxonomyDigest" VARCHAR(71) NOT NULL,
    "rulesVersion" VARCHAR(20) NOT NULL,
    "inputDigest" VARCHAR(71) NOT NULL,
    "state" "AnalyticsTopicState" NOT NULL,
    "primaryTopicId" VARCHAR(64),
    "unknownReason" "AnalyticsTopicUnknownReason",
    "candidates" JSONB NOT NULL,
    "assignedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsTopicAssignment_pkey" PRIMARY KEY ("assignmentId")
);

-- CreateTable
CREATE TABLE "AnalyticsTopicOverride" (
    "overrideId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "assignmentId" UUID NOT NULL,
    "state" "AnalyticsTopicState" NOT NULL,
    "topicId" VARCHAR(64),
    "authorActorId" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "evidence" JSONB NOT NULL,
    "priorAssignmentId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AnalyticsTopicOverride_pkey" PRIMARY KEY ("overrideId")
);

-- CreateTable
CREATE TABLE "AnalyticsCoachingProposal" (
    "proposalId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "patternId" VARCHAR(64) NOT NULL,
    "patternVersion" VARCHAR(20) NOT NULL,
    "reasonCode" VARCHAR(64) NOT NULL,
    "windowFrom" TIMESTAMPTZ(3) NOT NULL,
    "windowTo" TIMESTAMPTZ(3) NOT NULL,
    "definitions" JSONB NOT NULL,
    "state" "AnalyticsProposalState" NOT NULL,
    "submitterActorId" UUID NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsCoachingProposal_pkey" PRIMARY KEY ("proposalId")
);

-- CreateTable
CREATE TABLE "AnalyticsProposalRevision" (
    "companyId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "observedPattern" VARCHAR(2000) NOT NULL,
    "baseline" VARCHAR(2000) NOT NULL,
    "recommendation" VARCHAR(8000) NOT NULL,
    "trialMetric" VARCHAR(2000) NOT NULL,
    "limitations" VARCHAR(2000) NOT NULL,
    "supportingCases" TEXT[],
    "evidence" JSONB NOT NULL,
    "proposedOwnerActorId" UUID,
    "authorActorId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsProposalRevision_pkey" PRIMARY KEY ("companyId","proposalId","revision")
);

-- CreateTable
CREATE TABLE "AnalyticsProposalReview" (
    "reviewId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "decision" "AnalyticsReviewDecision" NOT NULL,
    "reviewerActorId" UUID NOT NULL,
    "submitterActorId" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "requestKey" VARCHAR(120) NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsProposalReview_pkey" PRIMARY KEY ("reviewId")
);

-- CreateTable
CREATE TABLE "AnalyticsShadowDecision" (
    "decisionId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "entitlementKey" VARCHAR(200) NOT NULL,
    "agreementId" VARCHAR(64) NOT NULL,
    "agreementVersion" VARCHAR(20) NOT NULL,
    "generation" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "ruleVersion" VARCHAR(20) NOT NULL,
    "configVersion" VARCHAR(20) NOT NULL,
    "inputDigest" VARCHAR(71) NOT NULL,
    "state" "AnalyticsDecisionState" NOT NULL,
    "unitCount" INTEGER NOT NULL DEFAULT 0,
    "gates" TEXT[],
    "reasons" TEXT[],
    "observation" JSONB,
    "observationHours" INTEGER,
    "authority" JSONB,
    "supersedesDecisionId" UUID,
    "retractedAt" TIMESTAMPTZ(3),
    "retractionReason" VARCHAR(64),
    "asOf" TIMESTAMPTZ(3) NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsShadowDecision_pkey" PRIMARY KEY ("decisionId")
);

-- CreateTable
CREATE TABLE "AnalyticsEntitlement" (
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "entitlementKey" VARCHAR(200) NOT NULL,
    "agreementId" VARCHAR(64) NOT NULL,
    "agreementVersion" VARCHAR(20) NOT NULL,
    "state" "AnalyticsDecisionState" NOT NULL,
    "currentDecisionId" UUID,
    "unitCount" INTEGER NOT NULL DEFAULT 0,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "observationDeadline" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsEntitlement_pkey" PRIMARY KEY ("companyId","caseId")
);

-- CreateTable
CREATE TABLE "AnalyticsResolutionHold" (
    "holdId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "canonicalMessageId" UUID NOT NULL,
    "deliveryId" VARCHAR(200),
    "deliveryAuthenticated" BOOLEAN NOT NULL,
    "state" "AnalyticsHoldState" NOT NULL,
    "openedAt" TIMESTAMPTZ(3) NOT NULL,
    "dispositionRevision" INTEGER NOT NULL DEFAULT 0,
    "dispositionedAt" TIMESTAMPTZ(3),
    "dispositionId" UUID,
    "sourceGeneration" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsResolutionHold_pkey" PRIMARY KEY ("holdId")
);

-- CreateTable
CREATE TABLE "AnalyticsHoldDisposition" (
    "dispositionId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "holdId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "kind" "AnalyticsHoldDispositionKind" NOT NULL,
    "reviewerActorId" UUID NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "evidence" JSONB NOT NULL,
    "requestKey" VARCHAR(120) NOT NULL,
    "requestDigest" VARCHAR(71) NOT NULL,
    "evidenceGeneration" INTEGER NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsHoldDisposition_pkey" PRIMARY KEY ("dispositionId")
);

-- CreateTable
CREATE TABLE "AnalyticsLifecycleEvent" (
    "eventId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "subjectId" UUID,
    "kind" "AnalyticsLifecycleKind" NOT NULL,
    "authority" VARCHAR(120) NOT NULL,
    "actorId" UUID,
    "reasonCode" VARCHAR(64) NOT NULL,
    "reason" VARCHAR(500),
    "evidence" JSONB NOT NULL,
    "effectiveAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "sourceGeneration" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsLifecycleEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "AnalyticsTurnProvenance" (
    "companyId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "caseId" UUID,
    "direction" "MessageDirection" NOT NULL,
    "authorKind" "AnalyticsAuthorKind" NOT NULL,
    "authorActorId" UUID,
    "handling" "AnalyticsHandlingKind" NOT NULL,
    "authenticated" BOOLEAN NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "sourceGeneration" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "AnalyticsTurnProvenance_pkey" PRIMARY KEY ("companyId","messageId")
);

-- CreateTable
CREATE TABLE "AnalyticsReplyBasis" (
    "companyId" UUID NOT NULL,
    "replyMessageId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "claimKind" VARCHAR(40) NOT NULL,
    "operationId" UUID,
    "operationKey" VARCHAR(128),
    "observedAttemptNumber" INTEGER,
    "observedStatus" "OperationStatus",
    "observedStatusDetail" "OperationStatusDetail",
    "observedReference" VARCHAR(200),
    "observedRequiresReconciliation" BOOLEAN,
    "observedParametersDigest" VARCHAR(71),
    "claimDigest" VARCHAR(71) NOT NULL,
    "observedAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "sourceGeneration" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "AnalyticsReplyBasis_pkey" PRIMARY KEY ("companyId","replyMessageId")
);

-- CreateTable
CREATE TABLE "AnalyticsConfirmationBinding" (
    "companyId" UUID NOT NULL,
    "confirmationId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "confirmedByActorId" UUID NOT NULL,
    "confirmedByKind" VARCHAR(32) NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3) NOT NULL,
    "channel" "Channel" NOT NULL,
    "subjectActorId" UUID NOT NULL,
    "workflow" "WorkflowKind" NOT NULL,
    "resourceType" "ResourceType" NOT NULL,
    "resourceId" UUID NOT NULL,
    "permittedActions" "ActionKind"[],
    "verificationId" UUID NOT NULL,
    "verificationRevision" VARCHAR(71) NOT NULL,
    "verificationStatus" "VerificationStatus" NOT NULL,
    "verificationStartedAt" TIMESTAMPTZ(3) NOT NULL,
    "verificationValidFrom" TIMESTAMPTZ(3),
    "verificationExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "verificationAuthorized" BOOLEAN NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsConfirmationBinding_pkey" PRIMARY KEY ("companyId","confirmationId")
);

-- CreateTable
CREATE TABLE "AnalyticsDispatchAuthorization" (
    "authorizationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "operationId" UUID NOT NULL,
    "operationKey" VARCHAR(128) NOT NULL,
    "proposalId" UUID NOT NULL,
    "workflow" "WorkflowKind" NOT NULL,
    "action" "ActionKind" NOT NULL,
    "resourceType" "ResourceType" NOT NULL,
    "resourceId" UUID NOT NULL,
    "permittedActions" "ActionKind"[],
    "actorId" UUID NOT NULL,
    "subjectActorId" UUID NOT NULL,
    "actorKind" VARCHAR(32) NOT NULL,
    "confirmationId" UUID NOT NULL,
    "confirmationActorId" UUID NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3) NOT NULL,
    "confirmationParametersDigest" VARCHAR(71) NOT NULL,
    "confirmationDigest" VARCHAR(71) NOT NULL,
    "verification" JSONB NOT NULL,
    "policyDecisionId" UUID NOT NULL,
    "policyId" VARCHAR(200) NOT NULL,
    "policyVersion" VARCHAR(20) NOT NULL,
    "approvalId" UUID,
    "claimToken" UUID NOT NULL,
    "dispatchAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsDispatchAuthorization_pkey" PRIMARY KEY ("authorizationId")
);

-- CreateTable
CREATE TABLE "AnalyticsRetentionSchedule" (
    "companyId" UUID NOT NULL,
    "sourceDays" INTEGER NOT NULL,
    "derivedDays" INTEGER NOT NULL,
    "auditDays" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsRetentionSchedule_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "AnalyticsDeletionEpoch" (
    "companyId" UUID NOT NULL,
    "epoch" INTEGER NOT NULL,
    "scope" "AnalyticsDeletionScope" NOT NULL,
    "scopeId" VARCHAR(200),
    "reason" VARCHAR(64) NOT NULL,
    "effectiveAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsDeletionEpoch_pkey" PRIMARY KEY ("companyId","epoch")
);

-- CreateTable
CREATE TABLE "AnalyticsJob" (
    "jobId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "kind" "AnalyticsJobKind" NOT NULL,
    "state" "AnalyticsJobState" NOT NULL,
    "requestKey" VARCHAR(120) NOT NULL,
    "payloadDigest" VARCHAR(71) NOT NULL,
    "leaseToken" UUID,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "nextEligibleAt" TIMESTAMPTZ(3),
    "detail" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AnalyticsJob_pkey" PRIMARY KEY ("jobId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsSubject_companyId_subjectId_key" ON "AnalyticsSubject"("companyId", "subjectId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsSubject_companyId_caseId_key" ON "AnalyticsSubject"("companyId", "caseId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsSubject_companyId_messageId_key" ON "AnalyticsSubject"("companyId", "messageId");

-- CreateIndex
CREATE INDEX "AnalyticsSubject_companyId_subjectKind_firstSeenAt_idx" ON "AnalyticsSubject"("companyId", "subjectKind", "firstSeenAt");

-- CreateIndex
CREATE INDEX "AnalyticsSubject_companyId_retiredAt_idx" ON "AnalyticsSubject"("companyId", "retiredAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsWorkItem_companyId_workItemId_key" ON "AnalyticsWorkItem"("companyId", "workItemId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsWorkItem_companyId_subjectId_component_key" ON "AnalyticsWorkItem"("companyId", "subjectId", "component");

-- CreateIndex
CREATE INDEX "AnalyticsWorkItem_companyId_state_nextEligibleAt_idx" ON "AnalyticsWorkItem"("companyId", "state", "nextEligibleAt");

-- CreateIndex
CREATE INDEX "AnalyticsWorkItem_companyId_leaseExpiresAt_idx" ON "AnalyticsWorkItem"("companyId", "leaseExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsChangeEvent_companyId_eventKey_key" ON "AnalyticsChangeEvent"("companyId", "eventKey");

-- CreateIndex
CREATE INDEX "AnalyticsChangeEvent_companyId_eventId_idx" ON "AnalyticsChangeEvent"("companyId", "eventId");

-- CreateIndex
CREATE INDEX "AnalyticsChangeEvent_companyId_consumedAt_eventId_idx" ON "AnalyticsChangeEvent"("companyId", "consumedAt", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsBackfillRun_companyId_runId_key" ON "AnalyticsBackfillRun"("companyId", "runId");

-- CreateIndex
CREATE INDEX "AnalyticsBackfillRun_companyId_state_updatedAt_idx" ON "AnalyticsBackfillRun"("companyId", "state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsSnapshot_companyId_snapshotId_key" ON "AnalyticsSnapshot"("companyId", "snapshotId");

-- CreateIndex
CREATE INDEX "AnalyticsSnapshot_companyId_subjectId_createdAt_idx" ON "AnalyticsSnapshot"("companyId", "subjectId", "createdAt");

-- CreateIndex
CREATE INDEX "AnalyticsSnapshot_companyId_expiresAt_idx" ON "AnalyticsSnapshot"("companyId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsEvidenceLink_companyId_evidenceId_key" ON "AnalyticsEvidenceLink"("companyId", "evidenceId");

-- CreateIndex
CREATE INDEX "AnalyticsEvidenceLink_companyId_subjectId_createdAt_idx" ON "AnalyticsEvidenceLink"("companyId", "subjectId", "createdAt");

-- CreateIndex
CREATE INDEX "AnalyticsEvidenceLink_companyId_expiresAt_idx" ON "AnalyticsEvidenceLink"("companyId", "expiresAt");

-- CreateIndex
CREATE INDEX "AnalyticsRubricVersion_companyId_status_effectiveFrom_idx" ON "AnalyticsRubricVersion"("companyId", "status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "AnalyticsTaxonomyVersion_companyId_status_effectiveFrom_idx" ON "AnalyticsTaxonomyVersion"("companyId", "status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "AnalyticsAgreementVersion_companyId_status_effectiveFrom_idx" ON "AnalyticsAgreementVersion"("companyId", "status", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessment_companyId_assessmentId_key" ON "AnalyticsAssessment"("companyId", "assessmentId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessment_companyId_subjectId_revision_key" ON "AnalyticsAssessment"("companyId", "subjectId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessment_subject_generation_key" ON "AnalyticsAssessment"("companyId", "subjectId", "generation", "rubricId", "rubricVersion", "evaluatorBuild", "rulesVersion");

-- CreateIndex
CREATE INDEX "AnalyticsAssessment_companyId_subjectId_evaluatedAt_idx" ON "AnalyticsAssessment"("companyId", "subjectId", "evaluatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessmentReview_companyId_reviewId_key" ON "AnalyticsAssessmentReview"("companyId", "reviewId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessmentReview_companyId_requestKey_key" ON "AnalyticsAssessmentReview"("companyId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsAssessmentReview_companyId_assessmentId_revision_key" ON "AnalyticsAssessmentReview"("companyId", "assessmentId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsTopicAssignment_companyId_assignmentId_key" ON "AnalyticsTopicAssignment"("companyId", "assignmentId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsTopicAssignment_companyId_subjectId_revision_key" ON "AnalyticsTopicAssignment"("companyId", "subjectId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsTopicAssignment_subject_generation_key" ON "AnalyticsTopicAssignment"("companyId", "subjectId", "generation", "taxonomyId", "taxonomyVersion", "rulesVersion");

-- CreateIndex
CREATE INDEX "AnalyticsTopicAssignment_companyId_subjectId_assignedAt_idx" ON "AnalyticsTopicAssignment"("companyId", "subjectId", "assignedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsTopicOverride_companyId_overrideId_key" ON "AnalyticsTopicOverride"("companyId", "overrideId");

-- CreateIndex
CREATE INDEX "AnalyticsTopicOverride_companyId_subjectId_createdAt_idx" ON "AnalyticsTopicOverride"("companyId", "subjectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsCoachingProposal_companyId_proposalId_key" ON "AnalyticsCoachingProposal"("companyId", "proposalId");

-- CreateIndex
CREATE INDEX "AnalyticsCoachingProposal_companyId_state_updatedAt_idx" ON "AnalyticsCoachingProposal"("companyId", "state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsProposalReview_companyId_reviewId_key" ON "AnalyticsProposalReview"("companyId", "reviewId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsProposalReview_companyId_requestKey_key" ON "AnalyticsProposalReview"("companyId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsProposalReview_companyId_proposalId_revision_key" ON "AnalyticsProposalReview"("companyId", "proposalId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsShadowDecision_companyId_decisionId_key" ON "AnalyticsShadowDecision"("companyId", "decisionId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsShadowDecision_entitlement_revision_key" ON "AnalyticsShadowDecision"("companyId", "entitlementKey", "generation", "revision");

-- CreateIndex
CREATE INDEX "AnalyticsShadowDecision_companyId_caseId_evaluatedAt_idx" ON "AnalyticsShadowDecision"("companyId", "caseId", "evaluatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsEntitlement_companyId_entitlementKey_key" ON "AnalyticsEntitlement"("companyId", "entitlementKey");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsResolutionHold_companyId_holdId_key" ON "AnalyticsResolutionHold"("companyId", "holdId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsResolutionHold_case_message_key" ON "AnalyticsResolutionHold"("companyId", "caseId", "canonicalMessageId");

-- CreateIndex
CREATE INDEX "AnalyticsResolutionHold_companyId_caseId_state_idx" ON "AnalyticsResolutionHold"("companyId", "caseId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsHoldDisposition_companyId_dispositionId_key" ON "AnalyticsHoldDisposition"("companyId", "dispositionId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsHoldDisposition_companyId_requestKey_key" ON "AnalyticsHoldDisposition"("companyId", "requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsHoldDisposition_companyId_holdId_revision_key" ON "AnalyticsHoldDisposition"("companyId", "holdId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsLifecycleEvent_companyId_eventId_key" ON "AnalyticsLifecycleEvent"("companyId", "eventId");

-- CreateIndex
CREATE INDEX "AnalyticsLifecycleEvent_case_effective_idx" ON "AnalyticsLifecycleEvent"("companyId", "caseId", "effectiveAt", "eventId");

-- CreateIndex
CREATE INDEX "AnalyticsTurnProvenance_companyId_caseId_recordedAt_idx" ON "AnalyticsTurnProvenance"("companyId", "caseId", "recordedAt");

-- CreateIndex
CREATE INDEX "AnalyticsReplyBasis_companyId_caseId_observedAt_idx" ON "AnalyticsReplyBasis"("companyId", "caseId", "observedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsConfirmationBinding_companyId_proposalId_parametersDigest_key" ON "AnalyticsConfirmationBinding"("companyId", "proposalId", "parametersDigest");

-- CreateIndex
CREATE INDEX "AnalyticsConfirmationBinding_case_confirmed_idx" ON "AnalyticsConfirmationBinding"("companyId", "caseId", "confirmedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsDispatchAuthorization_companyId_authorizationId_key" ON "AnalyticsDispatchAuthorization"("companyId", "authorizationId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsDispatchAuthorization_companyId_claimToken_key" ON "AnalyticsDispatchAuthorization"("companyId", "claimToken");

-- CreateIndex
CREATE INDEX "AnalyticsDispatchAuthorization_case_dispatch_idx" ON "AnalyticsDispatchAuthorization"("companyId", "caseId", "dispatchAt");

-- CreateIndex
CREATE INDEX "AnalyticsDispatchAuthorization_companyId_operationId_idx" ON "AnalyticsDispatchAuthorization"("companyId", "operationId");

-- CreateIndex
CREATE INDEX "AnalyticsDeletionEpoch_companyId_effectiveAt_idx" ON "AnalyticsDeletionEpoch"("companyId", "effectiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsJob_companyId_jobId_key" ON "AnalyticsJob"("companyId", "jobId");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsJob_companyId_kind_requestKey_key" ON "AnalyticsJob"("companyId", "kind", "requestKey");

-- CreateIndex
CREATE INDEX "AnalyticsJob_companyId_state_nextEligibleAt_idx" ON "AnalyticsJob"("companyId", "state", "nextEligibleAt");

-- AddForeignKey
ALTER TABLE "AnalyticsSubject" ADD CONSTRAINT "AnalyticsSubject_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsSubject" ADD CONSTRAINT "AnalyticsSubject_companyId_messageId_fkey" FOREIGN KEY ("companyId", "messageId") REFERENCES "CaseMessage"("companyId", "messageId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsSubjectGeneration" ADD CONSTRAINT "AnalyticsSubjectGeneration_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsWorkItem" ADD CONSTRAINT "AnalyticsWorkItem_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsCaptureCheckpoint" ADD CONSTRAINT "AnalyticsCaptureCheckpoint_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsSnapshot" ADD CONSTRAINT "AnalyticsSnapshot_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsEvidenceLink" ADD CONSTRAINT "AnalyticsEvidenceLink_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsRubricVersion" ADD CONSTRAINT "AnalyticsRubricVersion_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsTaxonomyVersion" ADD CONSTRAINT "AnalyticsTaxonomyVersion_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsAgreementVersion" ADD CONSTRAINT "AnalyticsAgreementVersion_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsAssessment" ADD CONSTRAINT "AnalyticsAssessment_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsAssessmentReview" ADD CONSTRAINT "AnalyticsAssessmentReview_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsAssessmentReview" ADD CONSTRAINT "AnalyticsAssessmentReview_companyId_assessmentId_fkey" FOREIGN KEY ("companyId", "assessmentId") REFERENCES "AnalyticsAssessment"("companyId", "assessmentId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsTopicAssignment" ADD CONSTRAINT "AnalyticsTopicAssignment_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsTopicOverride" ADD CONSTRAINT "AnalyticsTopicOverride_companyId_subjectId_fkey" FOREIGN KEY ("companyId", "subjectId") REFERENCES "AnalyticsSubject"("companyId", "subjectId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsProposalRevision" ADD CONSTRAINT "AnalyticsProposalRevision_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "AnalyticsCoachingProposal"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsProposalReview" ADD CONSTRAINT "AnalyticsProposalReview_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "AnalyticsCoachingProposal"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsShadowDecision" ADD CONSTRAINT "AnalyticsShadowDecision_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsEntitlement" ADD CONSTRAINT "AnalyticsEntitlement_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsResolutionHold" ADD CONSTRAINT "AnalyticsResolutionHold_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsResolutionHold" ADD CONSTRAINT "AnalyticsResolutionHold_companyId_messageId_fkey" FOREIGN KEY ("companyId", "messageId") REFERENCES "CaseMessage"("companyId", "messageId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsHoldDisposition" ADD CONSTRAINT "AnalyticsHoldDisposition_companyId_holdId_fkey" FOREIGN KEY ("companyId", "holdId") REFERENCES "AnalyticsResolutionHold"("companyId", "holdId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsLifecycleEvent" ADD CONSTRAINT "AnalyticsLifecycleEvent_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsTurnProvenance" ADD CONSTRAINT "AnalyticsTurnProvenance_companyId_messageId_fkey" FOREIGN KEY ("companyId", "messageId") REFERENCES "CaseMessage"("companyId", "messageId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsReplyBasis" ADD CONSTRAINT "AnalyticsReplyBasis_companyId_replyMessageId_fkey" FOREIGN KEY ("companyId", "replyMessageId") REFERENCES "CaseMessage"("companyId", "messageId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsReplyBasis" ADD CONSTRAINT "AnalyticsReplyBasis_companyId_operationId_fkey" FOREIGN KEY ("companyId", "operationId") REFERENCES "Operation"("companyId", "operationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsConfirmationBinding" ADD CONSTRAINT "AnalyticsConfirmationBinding_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsDispatchAuthorization" ADD CONSTRAINT "AnalyticsDispatchAuthorization_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsDispatchAuthorization" ADD CONSTRAINT "AnalyticsDispatchAuthorization_companyId_operationId_fkey" FOREIGN KEY ("companyId", "operationId") REFERENCES "Operation"("companyId", "operationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsRetentionSchedule" ADD CONSTRAINT "AnalyticsRetentionSchedule_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsDeletionEpoch" ADD CONSTRAINT "AnalyticsDeletionEpoch_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Shape checks Prisma cannot express.
--
-- A subject is exactly one of a case or a provisional message. A hold is keyed by
-- its canonical message. A decision carries one unit exactly when it is eligible.
-- A published total and its reason are mutually exclusive. A lifecycle fact is
-- recorded no earlier than it took effect.
-- ---------------------------------------------------------------------------
ALTER TABLE "AnalyticsSubject" ADD CONSTRAINT "AnalyticsSubject_kind_shape_check" CHECK (
  ("subjectKind" = 'case' AND "caseId" IS NOT NULL AND "messageId" IS NULL)
  OR ("subjectKind" = 'provisional' AND "messageId" IS NOT NULL AND "caseId" IS NULL)
);

ALTER TABLE "AnalyticsResolutionHold" ADD CONSTRAINT "AnalyticsResolutionHold_canonical_check" CHECK (
  "messageId" = "canonicalMessageId"
);

ALTER TABLE "AnalyticsShadowDecision" ADD CONSTRAINT "AnalyticsShadowDecision_unit_check" CHECK (
  "unitCount" IN (0, 1) AND (("state" = 'eligible') = ("unitCount" = 1))
);

ALTER TABLE "AnalyticsEntitlement" ADD CONSTRAINT "AnalyticsEntitlement_unit_check" CHECK (
  "unitCount" IN (0, 1)
  AND (("state" = 'eligible') = ("unitCount" = 1))
  AND ("state" <> 'eligible' OR "currentDecisionId" IS NOT NULL)
);

ALTER TABLE "AnalyticsAssessment" ADD CONSTRAINT "AnalyticsAssessment_total_check" CHECK (
  ("totalState" = 'scored' AND "totalTenths" IS NOT NULL AND "unscoredReason" IS NULL)
  OR ("totalState" = 'unscored' AND "totalTenths" IS NULL AND "unscoredReason" IS NOT NULL)
);

ALTER TABLE "AnalyticsLifecycleEvent" ADD CONSTRAINT "AnalyticsLifecycleEvent_clock_check" CHECK (
  "recordedAt" >= "effectiveAt"
);

ALTER TABLE "AnalyticsDeletionEpoch" ADD CONSTRAINT "AnalyticsDeletionEpoch_clock_check" CHECK (
  "recordedAt" >= "effectiveAt"
);

-- ---------------------------------------------------------------------------
-- Published definition versions may not overlap inside one tenant scope.
--
-- The application validates a publication before it writes, and this constraint
-- makes a competing interval impossible even for a direct write. Effective
-- intervals are half-open, so one version ending at midnight and the next
-- starting at the same instant do not overlap.
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "AnalyticsRubricVersion" ADD CONSTRAINT "AnalyticsRubricVersion_published_interval_excl"
  EXCLUDE USING gist (
    "companyId" WITH =,
    "rubricId" WITH =,
    tstzrange("effectiveFrom", "effectiveTo", '[)') WITH &&
  ) WHERE ("status" = 'published');

ALTER TABLE "AnalyticsTaxonomyVersion" ADD CONSTRAINT "AnalyticsTaxonomyVersion_published_interval_excl"
  EXCLUDE USING gist (
    "companyId" WITH =,
    "taxonomyId" WITH =,
    tstzrange("effectiveFrom", "effectiveTo", '[)') WITH &&
  ) WHERE ("status" = 'published');

ALTER TABLE "AnalyticsAgreementVersion" ADD CONSTRAINT "AnalyticsAgreementVersion_published_interval_excl"
  EXCLUDE USING gist (
    "companyId" WITH =,
    "agreementId" WITH =,
    tstzrange("effectiveFrom", "effectiveTo", '[)') WITH &&
  ) WHERE ("status" = 'published');

-- ---------------------------------------------------------------------------
-- Transactional change capture.
--
-- One insert per committed source change, written in the writer's own
-- transaction. A change event names an opaque scoped key and the generation it
-- belongs to, and carries metadata only: no transcript text, no reply body and no
-- contact detail. The one exception is a policy reason code, which is a closed
-- vocabulary, never free text.
--
-- The capture also maintains the inventory: it creates a subject for a source row
-- it has not seen, bumps the subject's generation, and marks the QA, Topics and
-- eligibility work items dirty. That is why installing capture before the
-- backfill leaves no gap, and why a case that is written while no worker runs
-- still becomes work as soon as it is committed.
-- ---------------------------------------------------------------------------
CREATE SEQUENCE "AnalyticsChangeEvent_mutation_seq" AS bigint;

CREATE OR REPLACE FUNCTION "Analytics_record_change"(
  p_company uuid,
  p_kind "AnalyticsChangeKind",
  p_operation "AnalyticsChangeOperation",
  p_source_id text,
  p_source_version text,
  p_case_id uuid,
  p_message_id uuid,
  p_case_old uuid,
  p_case_new uuid,
  p_status_old text,
  p_status_new text,
  p_payload jsonb
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_occurred timestamptz := transaction_timestamp();
  v_event_key text;
  v_subject_id uuid;
  v_scope "AnalyticsSubjectKind";
  v_generation integer;
BEGIN
  IF p_company IS NULL THEN
    RETURN;
  END IF;

  -- The ordinal, not the transaction timestamp, is what separates two mutations of the
  -- same row in one transaction: a repeatable update would otherwise collapse into the
  -- first event and the second change would go unrecorded.
  v_event_key := p_kind::text || ':' || p_operation::text || ':' || substr(coalesce(p_source_id, ''), 1, 60)
    || ':' || substr(coalesce(p_status_old, ''), 1, 20) || '->' || substr(coalesce(p_status_new, ''), 1, 20)
    || ':m' || nextval('"AnalyticsChangeEvent_mutation_seq"')::text;

  INSERT INTO "AnalyticsChangeEvent" (
    "companyId", "eventKey", "kind", "operation", "sourceId", "sourceVersion",
    "caseId", "messageId", "caseIdOld", "caseIdNew", "statusOld", "statusNew",
    "payload", "occurredAt"
  ) VALUES (
    p_company, v_event_key, p_kind, p_operation, coalesce(p_source_id, ''), p_source_version,
    p_case_id, p_message_id, p_case_old, p_case_new, p_status_old, p_status_new,
    p_payload, v_occurred
  )
  ON CONFLICT ("companyId", "eventKey") DO NOTHING;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF p_case_id IS NOT NULL THEN
    v_scope := 'case';
    INSERT INTO "AnalyticsSubject" (
      "subjectId", "companyId", "subjectKind", "caseId", "messageId", "channel",
      "caseCreatedAt", "firstSeenAt", "discoveredBy", "sourceGeneration",
      "deletionEpoch", "lastChangedAt", "createdAt"
    )
    SELECT gen_random_uuid(), c."companyId", 'case', c."caseId", NULL, c."primaryChannel",
           c."createdAt", v_occurred, 'capture', 1, 0, v_occurred, v_occurred
    FROM "ServiceCase" c
    WHERE c."companyId" = p_company AND c."caseId" = p_case_id
    ON CONFLICT ("companyId", "caseId") DO NOTHING;

    SELECT s."subjectId" INTO v_subject_id
    FROM "AnalyticsSubject" s
    WHERE s."companyId" = p_company AND s."caseId" = p_case_id;
  ELSIF p_message_id IS NOT NULL THEN
    v_scope := 'provisional';
    INSERT INTO "AnalyticsSubject" (
      "subjectId", "companyId", "subjectKind", "caseId", "messageId", "channel",
      "caseCreatedAt", "firstSeenAt", "discoveredBy", "sourceGeneration",
      "deletionEpoch", "lastChangedAt", "createdAt"
    )
    SELECT gen_random_uuid(), m."companyId", 'provisional', NULL, m."messageId", m."channel",
           NULL, m."createdAt", 'provisional', 1, 0, v_occurred, v_occurred
    FROM "CaseMessage" m
    WHERE m."companyId" = p_company AND m."messageId" = p_message_id AND m."caseId" IS NULL
    ON CONFLICT ("companyId", "messageId") DO NOTHING;

    SELECT s."subjectId" INTO v_subject_id
    FROM "AnalyticsSubject" s
    WHERE s."companyId" = p_company AND s."messageId" = p_message_id
      AND s."retiredAt" IS NULL;
  END IF;

  IF v_subject_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE "AnalyticsSubject"
  SET "sourceGeneration" = "sourceGeneration" + 1,
      "lastChangedAt" = v_occurred
  WHERE "companyId" = p_company AND "subjectId" = v_subject_id
  RETURNING "sourceGeneration" INTO v_generation;

  -- A source row deleted in the same transaction as its subject (a cascade) has
  -- nothing left to mark dirty.
  IF v_generation IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "AnalyticsSubjectGeneration" ("companyId", "subjectId", "generation", "reason", "recordedAt")
  VALUES (p_company, v_subject_id, v_generation, 'capture', v_occurred)
  ON CONFLICT DO NOTHING;

  INSERT INTO "AnalyticsWorkItem" (
    "workItemId", "companyId", "subjectId", "component", "state", "generation",
    "attemptCount", "maxAttempts", "nextEligibleAt", "createdAt", "updatedAt"
  ) VALUES
    (gen_random_uuid(), p_company, v_subject_id, 'qa', 'pending', v_generation, 0, 5, v_occurred, v_occurred, v_occurred),
    (gen_random_uuid(), p_company, v_subject_id, 'topic', 'pending', v_generation, 0, 5, v_occurred, v_occurred, v_occurred)
  ON CONFLICT ("companyId", "subjectId", "component") DO UPDATE
    SET "state" = 'pending',
        "generation" = EXCLUDED."generation",
        "attemptCount" = 0,
        "leaseToken" = NULL,
        "leaseExpiresAt" = NULL,
        "claimedBy" = NULL,
        "nextEligibleAt" = EXCLUDED."nextEligibleAt",
        "completedAt" = NULL,
        "updatedAt" = v_occurred;

  IF v_scope = 'case' THEN
    INSERT INTO "AnalyticsWorkItem" (
      "workItemId", "companyId", "subjectId", "component", "state", "generation",
      "attemptCount", "maxAttempts", "nextEligibleAt", "createdAt", "updatedAt"
    ) VALUES
      (gen_random_uuid(), p_company, v_subject_id, 'eligibility', 'pending', v_generation, 0, 5, v_occurred, v_occurred, v_occurred)
    ON CONFLICT ("companyId", "subjectId", "component") DO UPDATE
      SET "state" = 'pending',
          "generation" = EXCLUDED."generation",
          "attemptCount" = 0,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "claimedBy" = NULL,
          "nextEligibleAt" = EXCLUDED."nextEligibleAt",
          "completedAt" = NULL,
          "updatedAt" = v_occurred;
  END IF;

  -- An attachment retires the provisional identity it was claimed from, so the
  -- provisional ticket stops being counted and the case ticket carries on.
  IF p_kind = 'attachment_changed' AND p_message_id IS NOT NULL AND p_case_id IS NOT NULL THEN
    UPDATE "AnalyticsSubject" s
    SET "retiredAt" = v_occurred,
        "retiredIntoSubjectId" = v_subject_id,
        "lastChangedAt" = v_occurred
    WHERE s."companyId" = p_company AND s."messageId" = p_message_id AND s."retiredAt" IS NULL;

    UPDATE "AnalyticsWorkItem" w
    SET "state" = 'done',
        "completedAt" = v_occurred,
        "updatedAt" = v_occurred
    FROM "AnalyticsSubject" s
    WHERE s."companyId" = w."companyId"
      AND s."subjectId" = w."subjectId"
      AND s."companyId" = p_company
      AND s."messageId" = p_message_id;
  END IF;
END;
$$;

-- One row-level capture for the tables whose identity, tenant and case are all on
-- the row itself. Trigger arguments: change kind, source id column, status column
-- ('' when the row has no status), message column ('' when the row has none).
CREATE OR REPLACE FUNCTION "Analytics_capture_row"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_new jsonb;
  v_old jsonb;
  v_kind "AnalyticsChangeKind" := TG_ARGV[0]::"AnalyticsChangeKind";
  v_operation "AnalyticsChangeOperation";
  v_status_column text := coalesce(TG_ARGV[2], '');
  v_message_column text := coalesce(nullif(TG_ARGV[3], ''), 'messageId');
  v_source_id text;
  v_case uuid;
  v_message uuid;
  v_status_old text;
  v_status_new text;
  v_payload jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
    v_operation := 'delete';
  ELSIF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW);
    v_operation := 'insert';
  ELSE
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_operation := 'update';
  END IF;

  IF v_status_column <> '' THEN
    v_status_new := v_new ->> v_status_column;
    v_status_old := v_old ->> v_status_column;
  END IF;

  v_source_id := coalesce(v_new ->> TG_ARGV[1], v_old ->> TG_ARGV[1], '');
  v_case := coalesce((v_new ->> 'caseId')::uuid, (v_old ->> 'caseId')::uuid);
  v_message := coalesce((v_new ->> v_message_column)::uuid, (v_old ->> v_message_column)::uuid);

  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'ownerKind', coalesce(v_new ->> 'ownerKind', v_old ->> 'ownerKind'),
    'statusDetail', coalesce(v_new ->> 'statusDetail', v_old ->> 'statusDetail'),
    'requiresReconciliation', coalesce(v_new ->> 'requiresReconciliation', v_old ->> 'requiresReconciliation'),
    'channel', coalesce(v_new ->> 'channel', v_old ->> 'channel'),
    'direction', coalesce(v_new ->> 'direction', v_old ->> 'direction'),
    'contentKind', coalesce(v_new ->> 'contentKind', v_old ->> 'contentKind'),
    'workflow', coalesce(v_new ->> 'workflow', v_old ->> 'workflow'),
    'action', coalesce(v_new ->> 'action', v_old ->> 'action'),
    'outcome', coalesce(v_new ->> 'outcome', v_old ->> 'outcome'),
    'policyVersion', coalesce(v_new ->> 'policyVersion', v_old ->> 'policyVersion'),
    'reasonCode', coalesce(v_new ->> 'reasonCode', v_old ->> 'reasonCode'),
    'state', coalesce(v_new ->> 'state', v_old ->> 'state'),
    'attempt', coalesce(v_new ->> 'attempt', v_old ->> 'attempt'),
    'leaseGeneration', coalesce(v_new ->> 'leaseGeneration', v_old ->> 'leaseGeneration'),
    'operationKey', coalesce(v_new ->> 'operationKey', v_old ->> 'operationKey'),
    'lifecycleKind', coalesce(v_new ->> 'kind', v_old ->> 'kind'),
    'auditKind', coalesce(v_new ->> 'kind', v_old ->> 'kind'),
    'attemptNumber', coalesce(v_new ->> 'attemptNumber', v_old ->> 'attemptNumber'),
    'intentId', coalesce(v_new ->> 'intentId', v_old ->> 'intentId'),
    'holdState', coalesce(v_new ->> 'state', v_old ->> 'state')
  ));

  PERFORM "Analytics_record_change"(
    coalesce((v_new ->> 'companyId')::uuid, (v_old ->> 'companyId')::uuid),
    v_kind,
    v_operation,
    v_source_id,
    NULL,
    v_case,
    v_message,
    NULL,
    NULL,
    v_status_old,
    v_status_new,
    v_payload
  );
  RETURN NULL;
END;
$$;

-- A message is the one source whose case can move: an unlinked inbound message is
-- created first and claimed by its case later. That transition is the attachment
-- change, and it is what retires the provisional ticket.
CREATE OR REPLACE FUNCTION "Analytics_capture_message"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_company uuid;
  v_message uuid;
  v_case_old uuid;
  v_case_new uuid;
  v_kind "AnalyticsChangeKind";
  v_operation "AnalyticsChangeOperation";
  v_payload jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company := OLD."companyId";
    v_message := OLD."messageId";
    v_case_old := OLD."caseId";
    v_case_new := NULL;
    v_kind := 'message_changed';
    v_operation := 'delete';
    v_payload := jsonb_strip_nulls(jsonb_build_object(
      'direction', OLD."direction",
      'channel', OLD."channel",
      'contentKind', OLD."contentKind"
    ));
  ELSIF TG_OP = 'INSERT' THEN
    v_company := NEW."companyId";
    v_message := NEW."messageId";
    v_case_old := NULL;
    v_case_new := NEW."caseId";
    v_kind := 'message_changed';
    v_operation := 'insert';
    v_payload := jsonb_strip_nulls(jsonb_build_object(
      'direction', NEW."direction",
      'channel', NEW."channel",
      'contentKind', NEW."contentKind"
    ));
  ELSE
    v_company := NEW."companyId";
    v_message := NEW."messageId";
    v_case_old := OLD."caseId";
    v_case_new := NEW."caseId";
    IF v_case_new IS DISTINCT FROM v_case_old THEN
      v_kind := 'attachment_changed';
    ELSE
      v_kind := 'message_changed';
    END IF;
    v_operation := 'update';
    v_payload := jsonb_strip_nulls(jsonb_build_object(
      'direction', NEW."direction",
      'channel', NEW."channel",
      'contentKind', NEW."contentKind"
    ));
  END IF;

  PERFORM "Analytics_record_change"(
    v_company,
    v_kind,
    v_operation,
    v_message::text,
    NULL,
    coalesce(v_case_new, v_case_old),
    v_message,
    v_case_old,
    v_case_new,
    NULL,
    NULL,
    v_payload
  );
  RETURN NULL;
END;
$$;

-- An attempt has no company of its own: it belongs to its operation's case.
CREATE OR REPLACE FUNCTION "Analytics_capture_attempt"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_row jsonb;
  v_operation "Operation"%ROWTYPE;
  v_found boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := to_jsonb(OLD);
  ELSE
    v_row := to_jsonb(NEW);
  END IF;

  SELECT * INTO v_operation FROM "Operation" WHERE "operationId" = (v_row ->> 'operationId')::uuid;
  v_found := FOUND;
  IF NOT v_found THEN
    RETURN NULL;
  END IF;

  PERFORM "Analytics_record_change"(
    v_operation."companyId",
    'operation_attempt_changed',
    CASE TG_OP
      WHEN 'INSERT' THEN 'insert'::"AnalyticsChangeOperation"
      WHEN 'DELETE' THEN 'delete'::"AnalyticsChangeOperation"
      ELSE 'update'::"AnalyticsChangeOperation"
    END,
    (v_row ->> 'operationId') || ':' || coalesce(v_row ->> 'attemptNumber', '0'),
    NULL,
    v_operation."caseId",
    NULL,
    NULL,
    NULL,
    v_row ->> 'outcome',
    v_row ->> 'outcome',
    jsonb_strip_nulls(jsonb_build_object(
      'attemptNumber', v_row ->> 'attemptNumber',
      'outcome', v_row ->> 'outcome'
    ))
  );
  RETURN NULL;
END;
$$;

-- Triggers on every source the evaluator reads. A table that has no status column
-- passes '' so the change carries no invented transition.
CREATE TRIGGER "Analytics_capture_case"
AFTER INSERT OR UPDATE OR DELETE ON "ServiceCase"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('case_changed', 'caseId', 'status');

CREATE TRIGGER "Analytics_capture_message"
AFTER INSERT OR UPDATE OR DELETE ON "CaseMessage"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_message"();

CREATE TRIGGER "Analytics_capture_proposal"
AFTER INSERT OR UPDATE OR DELETE ON "ActionProposalRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('proposal_changed', 'proposalId', 'status');

CREATE TRIGGER "Analytics_capture_policy_decision"
AFTER INSERT OR UPDATE OR DELETE ON "PolicyDecisionRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('policy_decision_changed', 'decisionId', 'outcome');

CREATE TRIGGER "Analytics_capture_confirmation"
AFTER INSERT OR UPDATE OR DELETE ON "ConfirmationRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('confirmation_changed', 'confirmationId', '');

CREATE TRIGGER "Analytics_capture_approval"
AFTER INSERT OR UPDATE OR DELETE ON "ApprovalRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('approval_changed', 'approvalId', 'status');

CREATE TRIGGER "Analytics_capture_operation"
AFTER INSERT OR UPDATE OR DELETE ON "Operation"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('operation_changed', 'operationId', 'status');

CREATE TRIGGER "Analytics_capture_operation_attempt"
AFTER INSERT OR UPDATE OR DELETE ON "OperationAttempt"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_attempt"();

CREATE TRIGGER "Analytics_capture_handoff"
AFTER INSERT OR UPDATE OR DELETE ON "HandoffRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('handoff_changed', 'handoffId', 'status');

CREATE TRIGGER "Analytics_capture_audit"
AFTER INSERT OR UPDATE OR DELETE ON "AuditEventRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('audit_recorded', 'eventId', '');

CREATE TRIGGER "Analytics_capture_verification"
AFTER INSERT OR UPDATE OR DELETE ON "VerificationRecord"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('verification_changed', 'verificationId', 'status');

CREATE TRIGGER "Analytics_capture_coordination_run"
AFTER INSERT OR UPDATE OR DELETE ON "CoordinationRun"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('coordination_run_changed', 'runId', 'status');

CREATE TRIGGER "Analytics_capture_outreach_delivery"
AFTER INSERT OR UPDATE OR DELETE ON "OutreachDelivery"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('outreach_delivery_changed', 'intentId', 'state');

CREATE TRIGGER "Analytics_capture_outreach_evidence"
AFTER INSERT OR UPDATE OR DELETE ON "OutreachEvidence"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('outreach_evidence_changed', 'evidenceId', 'state');

CREATE TRIGGER "Analytics_capture_outreach_publication"
AFTER INSERT OR UPDATE OR DELETE ON "OutreachPublication"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('outreach_publication_changed', 'publicationId', 'outcome');

CREATE TRIGGER "Analytics_capture_turn_provenance"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsTurnProvenance"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('turn_provenance_changed', 'messageId', '');

CREATE TRIGGER "Analytics_capture_confirmation_binding"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsConfirmationBinding"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('confirmation_changed', 'confirmationId', '');

CREATE TRIGGER "Analytics_capture_reply_basis"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsReplyBasis"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('reply_basis_changed', 'replyMessageId', '', 'replyMessageId');

CREATE TRIGGER "Analytics_capture_dispatch_authorization"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsDispatchAuthorization"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('dispatch_authorization_changed', 'authorizationId', '', '');

CREATE TRIGGER "Analytics_capture_hold"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsResolutionHold"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('hold_changed', 'holdId', 'state');

CREATE TRIGGER "Analytics_capture_lifecycle"
AFTER INSERT OR UPDATE OR DELETE ON "AnalyticsLifecycleEvent"
FOR EACH ROW EXECUTE FUNCTION "Analytics_capture_row"('lifecycle_changed', 'eventId', '');

-- ---------------------------------------------------------------------------
-- Recorded facts are never rewritten.
--
-- A reply basis is what the producer observed, a dispatch binding is what the
-- guard proved, and a lifecycle fact is what happened. Retention may delete whole
-- rows under its own schedule; nothing may edit them, because an edited history
-- would let a later decision invent authority it never had.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "Analytics_reject_update"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is immutable', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AnalyticsConfirmationBinding_immutable"
  BEFORE UPDATE ON "AnalyticsConfirmationBinding"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_reject_update"();

CREATE TRIGGER "AnalyticsReplyBasis_immutable"
  BEFORE UPDATE ON "AnalyticsReplyBasis"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_reject_update"();

CREATE TRIGGER "AnalyticsDispatchAuthorization_immutable"
  BEFORE UPDATE ON "AnalyticsDispatchAuthorization"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_reject_update"();

CREATE TRIGGER "AnalyticsLifecycleEvent_immutable"
  BEFORE UPDATE ON "AnalyticsLifecycleEvent"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_reject_update"();


-- ---------------------------------------------------------------------------
-- Case lifecycle facts and post-resolution holds.
--
-- A positive unit is a claim that one case was served once, and two things falsify it
-- without editing a single recorded row: the customer returns after the case was
-- closed, or the case is reopened. Both become new facts plus a zero-unit retraction,
-- because a history that can be rewritten cannot be audited.
--
-- The message triggers fire in one deliberate order. A BEFORE trigger whose name sorts
-- before "Analytics_capture_message" takes the row lock on the exact case, so a
-- concurrent status transition cannot slip its resolution epoch between this message's
-- attachment and the hold that attachment opens. The hold is opened AFTER capture has
-- already widened the captured row, and only for a new linkage.
-- ---------------------------------------------------------------------------

-- Retraction never deletes. It appends one decision that points at the row it replaced
-- and moves the entitlement onto it, so the positive claim keeps its provenance and the
-- evaluator sees a single current row per case.
CREATE OR REPLACE FUNCTION "Analytics_retract_case_current"(
  p_company uuid,
  p_case_id uuid,
  p_reason varchar(64),
  p_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_at timestamptz := coalesce(p_at, transaction_timestamp());
  v_entitlement "AnalyticsEntitlement"%ROWTYPE;
  v_previous "AnalyticsShadowDecision"%ROWTYPE;
  v_found boolean := false;
  v_generation integer;
  v_revision integer;
  v_decision uuid;
BEGIN
  IF p_company IS NULL OR p_case_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- The row lock is what makes the new revision unique: two facts that falsify the same
  -- unit serialize here instead of minting the same revision number twice.
  SELECT * INTO v_entitlement
  FROM "AnalyticsEntitlement" e
  WHERE e."companyId" = p_company AND e."caseId" = p_case_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- With no standing unit there is nothing to withdraw.
  IF v_entitlement."unitCount" = 0 THEN
    RETURN NULL;
  END IF;

  IF v_entitlement."currentDecisionId" IS NOT NULL THEN
    SELECT * INTO v_previous
    FROM "AnalyticsShadowDecision" d
    WHERE d."companyId" = p_company
      AND d."caseId" = p_case_id
      AND d."decisionId" = v_entitlement."currentDecisionId";
    v_found := FOUND;
  ELSE
    SELECT * INTO v_previous
    FROM "AnalyticsShadowDecision" d
    WHERE d."companyId" = p_company
      AND d."caseId" = p_case_id
      AND d."unitCount" > 0
      AND d."retractedAt" IS NULL
    ORDER BY d."revision" DESC, d."recordedAt" DESC
    LIMIT 1;
    v_found := FOUND;
  END IF;

  IF NOT v_found THEN
    -- A positive unit with no decision behind it cannot stay positive. The claim is
    -- cleared fail closed rather than left standing on authority nothing can name.
    UPDATE "AnalyticsEntitlement"
    SET "state" = 'retracted',
        "unitCount" = 0,
        "updatedAt" = v_at
    WHERE "companyId" = p_company AND "caseId" = p_case_id;
    RETURN NULL;
  END IF;

  SELECT s."sourceGeneration" INTO v_generation
  FROM "AnalyticsSubject" s
  WHERE s."companyId" = p_company AND s."caseId" = p_case_id;
  v_generation := coalesce(v_generation, v_previous."generation", 1);

  SELECT coalesce(max(d."revision"), 0) + 1 INTO v_revision
  FROM "AnalyticsShadowDecision" d
  WHERE d."companyId" = p_company
    AND d."caseId" = p_case_id
    AND d."entitlementKey" = v_entitlement."entitlementKey";

  -- The retraction pins the agreement, rule and config versions the unit was granted
  -- under, reuses its input digest, and keeps the observation it was based on. It
  -- invents no text and evaluates nothing.
  INSERT INTO "AnalyticsShadowDecision" (
    "decisionId", "companyId", "caseId", "entitlementKey", "agreementId",
    "agreementVersion", "generation", "revision", "ruleVersion", "configVersion",
    "inputDigest", "state", "unitCount", "gates", "reasons", "observation",
    "observationHours", "authority", "supersedesDecisionId", "retractedAt",
    "retractionReason", "asOf", "evaluatedAt", "recordedAt"
  )
  VALUES (
    gen_random_uuid(), p_company, p_case_id, v_entitlement."entitlementKey",
    v_previous."agreementId", v_previous."agreementVersion", v_generation, v_revision,
    v_previous."ruleVersion", v_previous."configVersion", v_previous."inputDigest",
    'retracted', 0, v_previous."gates", ARRAY[p_reason::text], v_previous."observation",
    v_previous."observationHours", v_previous."authority", v_previous."decisionId", v_at,
    p_reason, v_at, v_at, v_at
  )
  RETURNING "decisionId" INTO v_decision;

  UPDATE "AnalyticsEntitlement"
  SET "state" = 'retracted',
      "unitCount" = 0,
      "currentDecisionId" = v_decision,
      "revision" = v_revision,
      "updatedAt" = v_at
  WHERE "companyId" = p_company AND "caseId" = p_case_id;

  RETURN v_decision;
END;
$$;

-- The case row is the lock everything else queues behind. A BEFORE trigger may not skip
-- the row, so every path returns NEW.
CREATE OR REPLACE FUNCTION "Analytics_lock_message_case"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."direction" <> 'inbound' OR NEW."caseId" IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW."direction" <> 'inbound'
       OR NEW."caseId" IS NULL
       OR NEW."caseId" IS NOT DISTINCT FROM OLD."caseId" THEN
      RETURN NEW;
    END IF;
  ELSE
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM "ServiceCase" c
  WHERE c."companyId" = NEW."companyId" AND c."caseId" = NEW."caseId"
  FOR UPDATE;

  RETURN NEW;
END;
$$;

-- A new inbound linkage onto a case that is terminal, or whose order against the last
-- recorded resolution cannot be proven, opens one hold. The hold is what a reviewer
-- later dispositions; until then the unit is not positive.
CREATE OR REPLACE FUNCTION "Analytics_open_resolution_hold"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_company uuid;
  v_case_id uuid;
  v_message uuid;
  v_status "CaseStatus";
  v_terminal boolean;
  v_resolved_at timestamptz;
  v_reopened_at timestamptz;
  v_ordered_after boolean;
  v_message_at timestamptz;
  v_generation integer;
  v_hold uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."direction" <> 'inbound' OR NEW."caseId" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW."direction" <> 'inbound'
       OR NEW."caseId" IS NULL
       OR NEW."caseId" IS NOT DISTINCT FROM OLD."caseId" THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  v_company := NEW."companyId";
  v_case_id := NEW."caseId";
  v_message := NEW."messageId";
  v_message_at := coalesce(NEW."receivedAt", NEW."createdAt");

  SELECT c."status" INTO v_status
  FROM "ServiceCase" c
  WHERE c."companyId" = v_company AND c."caseId" = v_case_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_terminal := v_status IN ('resolved', 'closed');

  -- The last resolution and the last reopen decide whether this case is still inside a
  -- resolution epoch. A contact that arrived after that resolution, inside an epoch that
  -- has not been reopened since, contradicts the unit even when the case row has already
  -- moved on.
  SELECT max(e."effectiveAt") FILTER (WHERE e."kind" IN ('case_resolved', 'case_re_resolved')),
         max(e."effectiveAt") FILTER (WHERE e."kind" = 'case_reopened')
  INTO v_resolved_at, v_reopened_at
  FROM "AnalyticsLifecycleEvent" e
  WHERE e."companyId" = v_company AND e."caseId" = v_case_id;

  v_ordered_after := v_resolved_at IS NOT NULL
    AND (v_reopened_at IS NULL OR v_resolved_at >= v_reopened_at)
    AND (v_message_at IS NULL OR v_message_at >= v_resolved_at);

  IF NOT v_terminal AND NOT v_ordered_after THEN
    RETURN NULL;
  END IF;

  SELECT s."sourceGeneration" INTO v_generation
  FROM "AnalyticsSubject" s
  WHERE s."companyId" = v_company AND s."caseId" = v_case_id;

  -- The hold keeps the message identity and the authenticated delivery metadata it was
  -- given. It never reads the text: content kind is left to the disposition, so a
  -- mechanical receipt is distinguished by the stored row rather than by an exception.
  INSERT INTO "AnalyticsResolutionHold" (
    "holdId", "companyId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
    "deliveryAuthenticated", "state", "openedAt", "sourceGeneration"
  )
  VALUES (
    gen_random_uuid(), v_company, v_case_id, v_message, v_message, NEW."deliveryId",
    coalesce(NEW."deliveryAuthenticated", false), 'open',
    coalesce(v_message_at, transaction_timestamp()), coalesce(v_generation, 1)
  )
  ON CONFLICT ("companyId", "caseId", "canonicalMessageId") DO NOTHING
  RETURNING "holdId" INTO v_hold;

  IF v_hold IS NULL THEN
    RETURN NULL;
  END IF;

  -- The hold and the retraction it implies commit together: there is no window in which
  -- the database records the contradiction but still reports the unit as positive.
  PERFORM "Analytics_retract_case_current"(
    v_company, v_case_id, 'post_resolution_contact', transaction_timestamp()
  );

  RETURN NULL;
END;
$$;

-- Status is the only case column that mints a lifecycle fact. The captured-row trigger
-- stays as it is; this one appends the fact and nothing else.
CREATE OR REPLACE FUNCTION "Analytics_capture_case_lifecycle"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_old_terminal boolean := OLD."status" IN ('resolved', 'closed');
  v_new_terminal boolean := NEW."status" IN ('resolved', 'closed');
  v_kind "AnalyticsLifecycleKind";
  v_evidence jsonb := '[]'::jsonb;
  v_operation "Operation"%ROWTYPE;
  v_effective timestamptz := NEW."updatedAt";
  v_recorded timestamptz;
  v_event uuid;
BEGIN
  IF v_old_terminal AND v_new_terminal THEN
    -- Closing an already resolved case adds no second resolution epoch.
    RETURN NULL;
  ELSIF NOT v_old_terminal AND v_new_terminal THEN
    IF EXISTS (
      SELECT 1
      FROM "AnalyticsLifecycleEvent" e
      WHERE e."companyId" = NEW."companyId"
        AND e."caseId" = NEW."caseId"
        AND e."kind" = 'case_reopened'
    ) THEN
      v_kind := 'case_re_resolved';
    ELSE
      v_kind := 'case_resolved';
    END IF;
  ELSIF v_old_terminal AND NOT v_new_terminal THEN
    v_kind := 'case_reopened';
  ELSE
    RETURN NULL;
  END IF;

  -- Evidence names the operation that confirmed the case, and only when it is the one
  -- confirmed operation of this same case. It is scoped so a pointer can never reach
  -- another tenant or another case, and an absent one leaves an empty array.
  IF NEW."lastStepOperationId" IS NOT NULL THEN
    SELECT * INTO v_operation
    FROM "Operation" o
    WHERE o."operationId" = NEW."lastStepOperationId"
      AND o."companyId" = NEW."companyId"
      AND o."caseId" = NEW."caseId"
      AND o."status" = 'confirmed';

    IF FOUND THEN
      v_evidence := jsonb_build_array(jsonb_build_object(
        'source', 'operation',
        'sourceId', v_operation."operationId",
        'sourceVersion', v_operation."parametersDigest",
        'digest', v_operation."parametersDigest",
        'caseId', v_operation."caseId",
        'structured', jsonb_strip_nulls(jsonb_build_object(
          'operationKey', v_operation."operationKey",
          'reference', v_operation."externalReference",
          'action', v_operation."action",
          'status', v_operation."status"
        ))
      ));
    END IF;
  END IF;

  v_recorded := greatest(transaction_timestamp(), v_effective);

  INSERT INTO "AnalyticsLifecycleEvent" (
    "eventId", "companyId", "caseId", "subjectId", "kind", "authority", "actorId",
    "reasonCode", "reason", "evidence", "effectiveAt", "recordedAt", "sourceGeneration"
  )
  VALUES (
    gen_random_uuid(), NEW."companyId", NEW."caseId", NULL, v_kind, 'case_store', NULL,
    'case_status_transition',
    format('status %s -> %s', OLD."status", NEW."status"),
    v_evidence, v_effective, v_recorded,
    coalesce((
      SELECT s."sourceGeneration"
      FROM "AnalyticsSubject" s
      WHERE s."companyId" = NEW."companyId" AND s."caseId" = NEW."caseId"
    ), 1)
  )
  RETURNING "eventId" INTO v_event;

  IF v_kind = 'case_reopened' THEN
    PERFORM "Analytics_retract_case_current"(
      NEW."companyId", NEW."caseId", 'case_reopened', v_recorded
    );
  END IF;

  RETURN NULL;
END;
$$;

-- Sorts before "Analytics_capture_message": the case lock is taken before capture writes.
CREATE TRIGGER "Analytics_0_lock_message_case"
BEFORE INSERT OR UPDATE OF "caseId", "direction" ON "CaseMessage"
FOR EACH ROW EXECUTE FUNCTION "Analytics_lock_message_case"();

-- Sorts after "Analytics_capture_message": the hold is opened once capture has widened.
CREATE TRIGGER "Analytics_9_open_resolution_hold"
AFTER INSERT OR UPDATE OF "caseId" ON "CaseMessage"
FOR EACH ROW EXECUTE FUNCTION "Analytics_open_resolution_hold"();

CREATE TRIGGER "Analytics_capture_case_lifecycle"
AFTER UPDATE OF "status" ON "ServiceCase"
FOR EACH ROW
WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION "Analytics_capture_case_lifecycle"();
