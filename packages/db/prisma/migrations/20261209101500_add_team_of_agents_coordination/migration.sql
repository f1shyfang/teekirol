-- CreateEnum
CREATE TYPE "CoordinationRunStatus" AS ENUM ('running', 'waiting', 'answered', 'inconclusive', 'needs_review', 'cancelled');

-- CreateEnum
CREATE TYPE "CoordinationTaskState" AS ENUM ('pending', 'ready', 'claimed', 'completed', 'failed', 'cancelled', 'blocked');

-- CreateEnum
CREATE TYPE "CoordinationRole" AS ENUM ('outreach', 'evidence');

-- CreateEnum
CREATE TYPE "CoordinationCapability" AS ENUM ('outreach.send', 'evidence.interpret');

-- CreateEnum
CREATE TYPE "CoordinationProjection" AS ENUM ('task.outreach', 'task.evidence');

-- CreateEnum
CREATE TYPE "OutreachConsentStatus" AS ENUM ('proposed', 'active', 'revoked', 'declined', 'expired');

-- CreateEnum
CREATE TYPE "OutreachDeliveryState" AS ENUM ('prepared', 'in_flight', 'accepted', 'failed', 'unknown', 'review', 'cancelled');

-- CreateEnum
CREATE TYPE "OutreachInboxState" AS ENUM ('recorded', 'attached', 'quarantined');

-- CreateEnum
CREATE TYPE "OutreachAnswer" AS ENUM ('yes', 'no', 'unknown');

-- CreateEnum
CREATE TYPE "OutreachEvidenceState" AS ENUM ('pending_acknowledgement', 'accepted', 'conflicting', 'unsupported', 'quarantined', 'expired');

-- CreateEnum
CREATE TYPE "OutreachPublicationOutcome" AS ENUM ('answered', 'inconclusive', 'needs_review', 'cancelled');

-- CreateEnum
CREATE TYPE "CoordinationAuditKind" AS ENUM ('run_proposed', 'consent_granted', 'consent_declined', 'consent_revoked', 'run_created', 'task_claimed', 'send_intent_prepared', 'send_dispatched', 'send_acknowledged', 'send_failed', 'send_unknown', 'evidence_recorded', 'evidence_pending_acknowledgement', 'evidence_conflicting', 'evidence_unsupported', 'publication_recorded', 'run_inconclusive', 'operator_review_opened', 'operator_review_released', 'run_expired');

-- CreateTable
CREATE TABLE "CoordinationRun" (
    "runId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "requestId" VARCHAR(200) NOT NULL,
    "requestDigest" VARCHAR(71) NOT NULL,
    "templateId" VARCHAR(120) NOT NULL,
    "templateVersion" VARCHAR(20) NOT NULL,
    "status" "CoordinationRunStatus" NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "deadline" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "grantId" UUID,
    "publicationId" UUID,

    CONSTRAINT "CoordinationRun_pkey" PRIMARY KEY ("runId")
);

-- CreateTable
CREATE TABLE "CoordinationTask" (
    "taskId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "stepKey" VARCHAR(120) NOT NULL,
    "role" "CoordinationRole" NOT NULL,
    "capability" "CoordinationCapability" NOT NULL,
    "projection" "CoordinationProjection" NOT NULL,
    "dependsOn" TEXT[],
    "state" "CoordinationTaskState" NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL,
    "leaseGeneration" INTEGER NOT NULL DEFAULT 0,
    "nextEligibleAt" TIMESTAMPTZ(3),
    "claimToken" UUID,
    "claimExpiresAt" TIMESTAMPTZ(3),
    "claimedBy" VARCHAR(200),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CoordinationTask_pkey" PRIMARY KEY ("taskId")
);

-- CreateTable
CREATE TABLE "OutreachConsent" (
    "grantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "requestId" VARCHAR(200) NOT NULL,
    "terms" JSONB NOT NULL,
    "consentDigest" VARCHAR(71) NOT NULL,
    "status" "OutreachConsentStatus" NOT NULL,
    "proposedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "grantedByActorId" UUID,
    "sessionBinding" VARCHAR(120),
    "verificationId" UUID,
    "directoryId" VARCHAR(120) NOT NULL,
    "directoryVersion" VARCHAR(20) NOT NULL,
    "merchantRef" VARCHAR(120) NOT NULL,
    "consentedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "revocationReason" VARCHAR(200),

    CONSTRAINT "OutreachConsent_pkey" PRIMARY KEY ("grantId")
);

-- CreateTable
CREATE TABLE "OutreachDelivery" (
    "intentId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "grantId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "sendKey" VARCHAR(128) NOT NULL,
    "consentDigest" VARCHAR(71) NOT NULL,
    "directoryId" VARCHAR(120) NOT NULL,
    "directoryVersion" VARCHAR(20) NOT NULL,
    "merchantRef" VARCHAR(120) NOT NULL,
    "destinationRef" VARCHAR(120) NOT NULL,
    "channel" "Channel" NOT NULL,
    "questionId" VARCHAR(120) NOT NULL,
    "questionVersion" VARCHAR(20) NOT NULL,
    "providerAccountRef" VARCHAR(120) NOT NULL,
    "threadRef" VARCHAR(120) NOT NULL,
    "replyHandleDigest" VARCHAR(71) NOT NULL,
    "attempt" INTEGER NOT NULL,
    "maxAttempts" INTEGER NOT NULL,
    "state" "OutreachDeliveryState" NOT NULL,
    "leaseGeneration" INTEGER NOT NULL DEFAULT 0,
    "preparedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "notBefore" TIMESTAMPTZ(3),
    "claimedBy" VARCHAR(200),
    "claimToken" UUID,
    "claimExpiresAt" TIMESTAMPTZ(3),
    "acknowledgedAt" TIMESTAMPTZ(3),
    "providerReceiptRef" VARCHAR(120),
    "requiresReconciliation" BOOLEAN NOT NULL DEFAULT false,
    "lastAttemptAt" TIMESTAMPTZ(3),

    CONSTRAINT "OutreachDelivery_pkey" PRIMARY KEY ("intentId")
);

-- CreateTable
CREATE TABLE "OutreachInboxEvent" (
    "companyId" UUID NOT NULL,
    "providerAccountRef" VARCHAR(120) NOT NULL,
    "eventId" VARCHAR(120) NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,
    "payloadDigest" VARCHAR(71) NOT NULL,
    "replyHandleDigest" VARCHAR(71) NOT NULL,
    "merchantPrincipalRef" VARCHAR(120) NOT NULL,
    "threadRef" VARCHAR(120) NOT NULL,
    "state" "OutreachInboxState" NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "intentId" UUID,
    "evidenceId" UUID,

    CONSTRAINT "OutreachInboxEvent_pkey" PRIMARY KEY ("companyId","providerAccountRef","eventId")
);

-- CreateTable
CREATE TABLE "OutreachEvidence" (
    "evidenceId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "intentId" UUID NOT NULL,
    "answer" "OutreachAnswer" NOT NULL,
    "sourceKind" VARCHAR(32) NOT NULL,
    "providerAccountRef" VARCHAR(120) NOT NULL,
    "providerEventId" VARCHAR(120) NOT NULL,
    "directoryId" VARCHAR(120) NOT NULL,
    "directoryVersion" VARCHAR(20) NOT NULL,
    "merchantRef" VARCHAR(120) NOT NULL,
    "merchantDisplayName" VARCHAR(200) NOT NULL,
    "merchantPrincipalRef" VARCHAR(120) NOT NULL,
    "replyHandleDigest" VARCHAR(71) NOT NULL,
    "threadRef" VARCHAR(120) NOT NULL,
    "dedupeKey" VARCHAR(120) NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "state" "OutreachEvidenceState" NOT NULL,

    CONSTRAINT "OutreachEvidence_pkey" PRIMARY KEY ("evidenceId")
);

-- CreateTable
CREATE TABLE "OutreachPublication" (
    "publicationId" UUID NOT NULL,
    "resultId" VARCHAR(120) NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "outcome" "OutreachPublicationOutcome" NOT NULL,
    "answer" "OutreachAnswer",
    "attributionMerchantRef" VARCHAR(120),
    "attributionDirectoryVersion" VARCHAR(20),
    "attributionDisplayName" VARCHAR(200),
    "evidenceId" UUID,
    "reason" VARCHAR(500),
    "publishedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OutreachPublication_pkey" PRIMARY KEY ("publicationId")
);

-- CreateTable
CREATE TABLE "CoordinationAuditEvent" (
    "eventId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "runId" UUID,
    "taskId" UUID,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "kind" "CoordinationAuditKind" NOT NULL,
    "actorId" UUID,
    "actorKind" VARCHAR(32) NOT NULL,
    "consentDigest" VARCHAR(71),
    "sendKey" VARCHAR(128),
    "reason" VARCHAR(500) NOT NULL,
    "detail" JSONB,

    CONSTRAINT "CoordinationAuditEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE INDEX "CoordinationRun_companyId_caseId_createdAt_idx" ON "CoordinationRun"("companyId", "caseId", "createdAt");

-- CreateIndex
CREATE INDEX "CoordinationRun_companyId_status_deadline_idx" ON "CoordinationRun"("companyId", "status", "deadline");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationRun_companyId_runId_key" ON "CoordinationRun"("companyId", "runId");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationRun_companyId_caseId_requestId_key" ON "CoordinationRun"("companyId", "caseId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationRun_companyId_caseId_runId_key" ON "CoordinationRun"("companyId", "caseId", "runId");

-- CreateIndex
CREATE INDEX "CoordinationTask_companyId_state_nextEligibleAt_idx" ON "CoordinationTask"("companyId", "state", "nextEligibleAt");

-- CreateIndex
CREATE INDEX "CoordinationTask_companyId_claimExpiresAt_idx" ON "CoordinationTask"("companyId", "claimExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationTask_companyId_taskId_key" ON "CoordinationTask"("companyId", "taskId");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationTask_companyId_runId_stepKey_key" ON "CoordinationTask"("companyId", "runId", "stepKey");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationTask_companyId_runId_taskId_key" ON "CoordinationTask"("companyId", "runId", "taskId");

-- CreateIndex
CREATE INDEX "OutreachConsent_companyId_caseId_proposedAt_idx" ON "OutreachConsent"("companyId", "caseId", "proposedAt");

-- CreateIndex
CREATE INDEX "OutreachConsent_companyId_status_expiresAt_idx" ON "OutreachConsent"("companyId", "status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachConsent_companyId_grantId_key" ON "OutreachConsent"("companyId", "grantId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachConsent_companyId_proposalId_key" ON "OutreachConsent"("companyId", "proposalId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachConsent_companyId_grantId_proposalId_key" ON "OutreachConsent"("companyId", "grantId", "proposalId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachConsent_companyId_caseId_requestId_key" ON "OutreachConsent"("companyId", "caseId", "requestId");

-- CreateIndex
CREATE INDEX "OutreachDelivery_companyId_state_expiresAt_idx" ON "OutreachDelivery"("companyId", "state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachDelivery_companyId_intentId_key" ON "OutreachDelivery"("companyId", "intentId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachDelivery_companyId_sendKey_key" ON "OutreachDelivery"("companyId", "sendKey");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachDelivery_companyId_runId_key" ON "OutreachDelivery"("companyId", "runId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachDelivery_companyId_runId_intentId_key" ON "OutreachDelivery"("companyId", "runId", "intentId");

-- CreateIndex
CREATE INDEX "OutreachInboxEvent_companyId_evidenceId_idx" ON "OutreachInboxEvent"("companyId", "evidenceId");

-- CreateIndex
CREATE INDEX "OutreachEvidence_companyId_runId_recordedAt_idx" ON "OutreachEvidence"("companyId", "runId", "recordedAt");

-- CreateIndex
CREATE INDEX "OutreachEvidence_companyId_state_expiresAt_idx" ON "OutreachEvidence"("companyId", "state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachEvidence_companyId_evidenceId_key" ON "OutreachEvidence"("companyId", "evidenceId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachEvidence_companyId_runId_evidenceId_key" ON "OutreachEvidence"("companyId", "runId", "evidenceId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachEvidence_companyId_dedupeKey_key" ON "OutreachEvidence"("companyId", "dedupeKey");

-- CreateIndex
CREATE INDEX "OutreachPublication_companyId_caseId_publishedAt_idx" ON "OutreachPublication"("companyId", "caseId", "publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachPublication_companyId_publicationId_key" ON "OutreachPublication"("companyId", "publicationId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachPublication_companyId_runId_key" ON "OutreachPublication"("companyId", "runId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachPublication_companyId_resultId_key" ON "OutreachPublication"("companyId", "resultId");

-- CreateIndex
CREATE INDEX "CoordinationAuditEvent_companyId_caseId_occurredAt_eventId_idx" ON "CoordinationAuditEvent"("companyId", "caseId", "occurredAt", "eventId");

-- CreateIndex
CREATE INDEX "CoordinationAuditEvent_companyId_runId_occurredAt_eventId_idx" ON "CoordinationAuditEvent"("companyId", "runId", "occurredAt", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "CoordinationAuditEvent_companyId_eventId_key" ON "CoordinationAuditEvent"("companyId", "eventId");

-- AddForeignKey
ALTER TABLE "CoordinationRun" ADD CONSTRAINT "CoordinationRun_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CoordinationRun" ADD CONSTRAINT "CoordinationRun_companyId_grantId_fkey" FOREIGN KEY ("companyId", "grantId") REFERENCES "OutreachConsent"("companyId", "grantId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CoordinationTask" ADD CONSTRAINT "CoordinationTask_companyId_runId_fkey" FOREIGN KEY ("companyId", "runId") REFERENCES "CoordinationRun"("companyId", "runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachConsent" ADD CONSTRAINT "OutreachConsent_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachConsent" ADD CONSTRAINT "OutreachConsent_companyId_verificationId_fkey" FOREIGN KEY ("companyId", "verificationId") REFERENCES "VerificationRecord"("companyId", "verificationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachDelivery" ADD CONSTRAINT "OutreachDelivery_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachDelivery" ADD CONSTRAINT "OutreachDelivery_companyId_caseId_runId_fkey" FOREIGN KEY ("companyId", "caseId", "runId") REFERENCES "CoordinationRun"("companyId", "caseId", "runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachDelivery" ADD CONSTRAINT "OutreachDelivery_companyId_runId_taskId_fkey" FOREIGN KEY ("companyId", "runId", "taskId") REFERENCES "CoordinationTask"("companyId", "runId", "taskId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachDelivery" ADD CONSTRAINT "OutreachDelivery_companyId_grantId_proposalId_fkey" FOREIGN KEY ("companyId", "grantId", "proposalId") REFERENCES "OutreachConsent"("companyId", "grantId", "proposalId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachInboxEvent" ADD CONSTRAINT "OutreachInboxEvent_companyId_intentId_fkey" FOREIGN KEY ("companyId", "intentId") REFERENCES "OutreachDelivery"("companyId", "intentId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachInboxEvent" ADD CONSTRAINT "OutreachInboxEvent_companyId_evidenceId_fkey" FOREIGN KEY ("companyId", "evidenceId") REFERENCES "OutreachEvidence"("companyId", "evidenceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachEvidence" ADD CONSTRAINT "OutreachEvidence_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachEvidence" ADD CONSTRAINT "OutreachEvidence_companyId_caseId_runId_fkey" FOREIGN KEY ("companyId", "caseId", "runId") REFERENCES "CoordinationRun"("companyId", "caseId", "runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachEvidence" ADD CONSTRAINT "OutreachEvidence_companyId_runId_taskId_fkey" FOREIGN KEY ("companyId", "runId", "taskId") REFERENCES "CoordinationTask"("companyId", "runId", "taskId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachEvidence" ADD CONSTRAINT "OutreachEvidence_companyId_runId_intentId_fkey" FOREIGN KEY ("companyId", "runId", "intentId") REFERENCES "OutreachDelivery"("companyId", "runId", "intentId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachPublication" ADD CONSTRAINT "OutreachPublication_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachPublication" ADD CONSTRAINT "OutreachPublication_companyId_caseId_runId_fkey" FOREIGN KEY ("companyId", "caseId", "runId") REFERENCES "CoordinationRun"("companyId", "caseId", "runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachPublication" ADD CONSTRAINT "OutreachPublication_companyId_runId_evidenceId_fkey" FOREIGN KEY ("companyId", "runId", "evidenceId") REFERENCES "OutreachEvidence"("companyId", "runId", "evidenceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CoordinationAuditEvent" ADD CONSTRAINT "CoordinationAuditEvent_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CoordinationAuditEvent" ADD CONSTRAINT "CoordinationAuditEvent_companyId_runId_fkey" FOREIGN KEY ("companyId", "runId") REFERENCES "CoordinationRun"("companyId", "runId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CoordinationAuditEvent" ADD CONSTRAINT "CoordinationAuditEvent_companyId_taskId_fkey" FOREIGN KEY ("companyId", "taskId") REFERENCES "CoordinationTask"("companyId", "taskId") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- The coordination audit trail is append-only. A row may be inserted and read,
-- never changed or removed, so an operator can always reconstruct who permitted
-- a disclosure and what happened to it. Retention is a configured delete of whole
-- rows by the operator path, not a rewrite of history.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "CoordinationAuditEvent_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'CoordinationAuditEvent is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "CoordinationAuditEvent_no_update_or_delete"
  BEFORE UPDATE OR DELETE ON "CoordinationAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "CoordinationAuditEvent_append_only"();
