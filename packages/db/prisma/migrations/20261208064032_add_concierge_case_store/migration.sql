-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('web_chat', 'email', 'voice', 'sms', 'whatsapp');

-- CreateEnum
CREATE TYPE "CaseStatus" AS ENUM ('open', 'awaiting_customer', 'awaiting_operator', 'awaiting_approval', 'awaiting_backend', 'resolved', 'closed', 'handed_off');

-- CreateEnum
CREATE TYPE "WorkflowKind" AS ENUM ('update_booking', 'issue_refund', 'replace_card', 'verify_identity');

-- CreateEnum
CREATE TYPE "ActionKind" AS ENUM ('booking.update', 'refund.issue', 'card.replace', 'identity.verify');

-- CreateEnum
CREATE TYPE "ResourceType" AS ENUM ('company', 'account', 'booking', 'payment', 'card', 'case');

-- CreateEnum
CREATE TYPE "OwnerKind" AS ENUM ('automation', 'operator');

-- CreateEnum
CREATE TYPE "ParticipantRole" AS ENUM ('customer', 'operator', 'observer');

-- CreateEnum
CREATE TYPE "ProposalStatus" AS ENUM ('proposed', 'awaiting_confirmation', 'confirmed', 'superseded', 'rejected', 'expired');

-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('pending', 'succeeded', 'failed', 'expired', 'locked', 'abandoned');

-- CreateEnum
CREATE TYPE "VerificationLevel" AS ENUM ('contact_evidence', 'challenge', 'document', 'in_person', 'operator_assisted');

-- CreateEnum
CREATE TYPE "PolicyOutcome" AS ENUM ('allow', 'deny', 'require_approval', 'review');

-- CreateEnum
CREATE TYPE "PolicyReasonCode" AS ENUM ('policy_allowed', 'policy_denied', 'approval_required', 'missing_rule', 'conflicting_rules', 'limit_exceeded', 'ineligible_resource', 'authority_missing');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected', 'expired');

-- CreateEnum
CREATE TYPE "OperationStatus" AS ENUM ('pending', 'in_flight', 'confirmed', 'rejected', 'failed', 'unknown');

-- CreateEnum
CREATE TYPE "OperationStatusDetail" AS ENUM ('awaiting_approval', 'awaiting_dispatch', 'dispatched', 'retrying', 'timeout_after_write', 'provider_error', 'policy_denied', 'validation_failed', 'reconciled');

-- CreateEnum
CREATE TYPE "OperationAttemptOutcome" AS ENUM ('succeeded', 'rejected', 'failed', 'unknown');

-- CreateEnum
CREATE TYPE "HandoffReason" AS ENUM ('customer_request', 'approval_required', 'identity_unresolved', 'cannot_complete', 'uncertain_operation', 'policy_review');

-- CreateEnum
CREATE TYPE "HandoffStatus" AS ENUM ('requested', 'accepted', 'in_progress', 'completed', 'cancelled');

-- CreateEnum
CREATE TYPE "ConfirmedStep" AS ENUM ('identity_verified', 'options_presented', 'parameters_confirmed', 'dispatched', 'outcome_confirmed', 'handoff');

-- CreateEnum
CREATE TYPE "AuditEventKind" AS ENUM ('message_received', 'message_sent', 'delivery_deduplicated', 'identity_verified', 'policy_evaluated', 'confirmation_captured', 'approval_decided', 'operation_claimed', 'operation_dispatched', 'operation_result_recorded', 'operation_reconciled', 'handoff_started', 'handoff_completed');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('inbound', 'outbound');

-- CreateEnum
CREATE TYPE "ResolutionClaimKind" AS ENUM ('none', 'answer_from_record', 'action_confirmed', 'pending_update', 'next_step');

-- CreateTable
CREATE TABLE "Company" (
    "companyId" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Company_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "ServiceCase" (
    "caseId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "status" "CaseStatus" NOT NULL DEFAULT 'open',
    "workflow" "WorkflowKind" NOT NULL,
    "requestSummary" VARCHAR(500) NOT NULL,
    "requestDetails" JSONB,
    "primaryChannel" "Channel" NOT NULL,
    "ownerKind" "OwnerKind" NOT NULL DEFAULT 'automation',
    "ownerId" UUID,
    "ownerClaimedAt" TIMESTAMPTZ(3),
    "claimVersion" INTEGER NOT NULL DEFAULT 1,
    "automationPaused" BOOLEAN NOT NULL DEFAULT false,
    "verificationId" UUID NOT NULL,
    "verificationStatus" "VerificationStatus" NOT NULL,
    "verificationExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "lastStepId" VARCHAR(200) NOT NULL,
    "lastStep" "ConfirmedStep" NOT NULL,
    "lastStepRecordedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastStepOperationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ServiceCase_pkey" PRIMARY KEY ("caseId")
);

-- CreateTable
CREATE TABLE "CaseParticipant" (
    "participantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "actorId" UUID,
    "role" "ParticipantRole" NOT NULL,
    "channel" "Channel" NOT NULL,
    "address" VARCHAR(320) NOT NULL,
    "verifiedAt" TIMESTAMPTZ(3),
    "verificationId" UUID,

    CONSTRAINT "CaseParticipant_pkey" PRIMARY KEY ("participantId")
);

-- CreateTable
CREATE TABLE "CaseLinkedChannel" (
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "address" VARCHAR(320) NOT NULL,
    "linkedAt" TIMESTAMPTZ(3) NOT NULL,
    "verificationId" UUID NOT NULL,

    CONSTRAINT "CaseLinkedChannel_pkey" PRIMARY KEY ("caseId","channel","address")
);

-- CreateTable
CREATE TABLE "CaseMessage" (
    "messageId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID,
    "direction" "MessageDirection" NOT NULL,
    "channel" "Channel" NOT NULL,
    "address" VARCHAR(320) NOT NULL,
    "inReplyToMessageId" UUID,
    "senderActorId" UUID,
    "deliveryId" VARCHAR(200),
    "deliveryProvider" VARCHAR(200),
    "deliveryAuthenticated" BOOLEAN,
    "deliveryAttempts" INTEGER,
    "receivedAt" TIMESTAMPTZ(3),
    "contentKind" VARCHAR(32) NOT NULL,
    "text" VARCHAR(8000) NOT NULL,
    "templateId" VARCHAR(200),
    "status" VARCHAR(32),
    "consentStatus" VARCHAR(32),
    "consentCapturedAt" TIMESTAMPTZ(3),
    "consentId" UUID,
    "resolutionClaimKind" "ResolutionClaimKind",
    "resolutionClaim" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseMessage_pkey" PRIMARY KEY ("messageId")
);

-- CreateTable
CREATE TABLE "VerificationRecord" (
    "verificationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID,
    "subjectActorId" UUID NOT NULL,
    "workflow" "WorkflowKind" NOT NULL,
    "scopeResourceType" "ResourceType" NOT NULL,
    "scopeResourceId" UUID NOT NULL,
    "scopeActions" "ActionKind"[],
    "level" "VerificationLevel" NOT NULL,
    "status" "VerificationStatus" NOT NULL,
    "attemptsUsed" INTEGER NOT NULL,
    "attemptsLimit" INTEGER NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "failureReason" VARCHAR(40),
    "secretsRecorded" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "VerificationRecord_pkey" PRIMARY KEY ("verificationId")
);

-- CreateTable
CREATE TABLE "ActionProposalRecord" (
    "proposalId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "workflow" "WorkflowKind" NOT NULL,
    "action" "ActionKind" NOT NULL,
    "proposedByKind" VARCHAR(32) NOT NULL,
    "proposedByActorId" UUID,
    "proposedAt" TIMESTAMPTZ(3) NOT NULL,
    "parameters" JSONB NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "status" "ProposalStatus" NOT NULL,
    "confirmationId" UUID,

    CONSTRAINT "ActionProposalRecord_pkey" PRIMARY KEY ("proposalId")
);

-- CreateTable
CREATE TABLE "ConfirmationRecord" (
    "confirmationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "confirmedByActorId" UUID NOT NULL,
    "confirmedByKind" VARCHAR(32) NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3) NOT NULL,
    "channel" "Channel" NOT NULL,
    "materialEffects" JSONB NOT NULL,

    CONSTRAINT "ConfirmationRecord_pkey" PRIMARY KEY ("confirmationId")
);

-- CreateTable
CREATE TABLE "PolicyDecisionRecord" (
    "decisionId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "action" "ActionKind" NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL,
    "policyId" VARCHAR(200) NOT NULL,
    "policyVersion" VARCHAR(20) NOT NULL,
    "policyEffectiveFrom" TIMESTAMPTZ(3),
    "outcome" "PolicyOutcome" NOT NULL,
    "reasonCode" "PolicyReasonCode" NOT NULL,
    "reasonDetail" VARCHAR(500) NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "approvalRequirement" JSONB,
    "conflicts" JSONB,

    CONSTRAINT "PolicyDecisionRecord_pkey" PRIMARY KEY ("decisionId")
);

-- CreateTable
CREATE TABLE "ApprovalRecord" (
    "approvalId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "decisionId" UUID NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "requestedByKind" VARCHAR(32) NOT NULL,
    "requestedByActorId" UUID,
    "requirement" JSONB NOT NULL,
    "status" "ApprovalStatus" NOT NULL,
    "decidedByActorId" UUID,
    "decidedByRole" VARCHAR(200),
    "decidedAt" TIMESTAMPTZ(3),
    "decisionNote" VARCHAR(500),
    "authorizationValidUntil" TIMESTAMPTZ(3),

    CONSTRAINT "ApprovalRecord_pkey" PRIMARY KEY ("approvalId")
);

-- CreateTable
CREATE TABLE "Operation" (
    "operationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "action" "ActionKind" NOT NULL,
    "parametersDigest" VARCHAR(71) NOT NULL,
    "operationKey" VARCHAR(128) NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL,
    "status" "OperationStatus" NOT NULL,
    "statusDetail" "OperationStatusDetail" NOT NULL,
    "externalReference" VARCHAR(200),
    "requiresReconciliation" BOOLEAN NOT NULL DEFAULT false,
    "connectorId" VARCHAR(200) NOT NULL,
    "connectorIdempotentWrite" BOOLEAN NOT NULL,
    "connectorLookupSupported" BOOLEAN NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),
    "claimedBy" VARCHAR(200),
    "claimedAt" TIMESTAMPTZ(3),
    "claimToken" UUID,
    "claimExpiresAt" TIMESTAMPTZ(3),
    "executionId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Operation_pkey" PRIMARY KEY ("operationId")
);

-- CreateTable
CREATE TABLE "OperationAttempt" (
    "operationId" UUID NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "operationKey" VARCHAR(128) NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "outcome" "OperationAttemptOutcome" NOT NULL,

    CONSTRAINT "OperationAttempt_pkey" PRIMARY KEY ("operationId","attemptNumber")
);

-- CreateTable
CREATE TABLE "HandoffRecord" (
    "handoffId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" "HandoffReason" NOT NULL,
    "status" "HandoffStatus" NOT NULL,
    "requestedByKind" VARCHAR(32) NOT NULL,
    "requestedByActorId" UUID,
    "assignedOperatorId" UUID,
    "assignedQueueId" VARCHAR(200),
    "summaryRequest" VARCHAR(8000) NOT NULL,
    "summaryVerificationStatus" VARCHAR(32) NOT NULL,
    "summaryPolicyDecisionId" UUID,
    "summaryAttemptedOperationIds" JSONB NOT NULL,
    "summaryNextStep" VARCHAR(500) NOT NULL,
    "automationPaused" BOOLEAN NOT NULL,
    "acceptedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "HandoffRecord_pkey" PRIMARY KEY ("handoffId")
);

-- CreateTable
CREATE TABLE "PolicyVersionRecord" (
    "companyId" UUID NOT NULL,
    "policyId" VARCHAR(200) NOT NULL,
    "version" VARCHAR(20) NOT NULL,
    "action" "ActionKind",
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "config" JSONB NOT NULL,
    "approvalRequirement" JSONB,
    "createdByActorId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PolicyVersionRecord_pkey" PRIMARY KEY ("companyId","policyId","version")
);

-- CreateTable
CREATE TABLE "InboundDelivery" (
    "companyId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "address" VARCHAR(320) NOT NULL,
    "deliveryId" VARCHAR(200) NOT NULL,
    "messageId" UUID NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,
    "firstReceivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboundDelivery_pkey" PRIMARY KEY ("companyId","channel","address","deliveryId")
);

-- CreateTable
CREATE TABLE "AuditEventRecord" (
    "eventId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "kind" "AuditEventKind" NOT NULL,
    "actorId" UUID,
    "operationId" UUID,
    "details" JSONB,

    CONSTRAINT "AuditEventRecord_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE INDEX "ServiceCase_companyId_status_updatedAt_idx" ON "ServiceCase"("companyId", "status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ServiceCase_companyId_caseId_key" ON "ServiceCase"("companyId", "caseId");

-- CreateIndex
CREATE INDEX "CaseParticipant_companyId_caseId_idx" ON "CaseParticipant"("companyId", "caseId");

-- CreateIndex
CREATE INDEX "CaseLinkedChannel_companyId_idx" ON "CaseLinkedChannel"("companyId");

-- CreateIndex
CREATE INDEX "CaseMessage_companyId_caseId_createdAt_idx" ON "CaseMessage"("companyId", "caseId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CaseMessage_companyId_messageId_key" ON "CaseMessage"("companyId", "messageId");

-- CreateIndex
CREATE INDEX "VerificationRecord_companyId_caseId_startedAt_idx" ON "VerificationRecord"("companyId", "caseId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationRecord_companyId_verificationId_key" ON "VerificationRecord"("companyId", "verificationId");

-- CreateIndex
CREATE INDEX "ActionProposalRecord_companyId_caseId_proposedAt_idx" ON "ActionProposalRecord"("companyId", "caseId", "proposedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ActionProposalRecord_companyId_proposalId_key" ON "ActionProposalRecord"("companyId", "proposalId");

-- CreateIndex
CREATE INDEX "ConfirmationRecord_companyId_caseId_idx" ON "ConfirmationRecord"("companyId", "caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ConfirmationRecord_companyId_proposalId_parametersDigest_key" ON "ConfirmationRecord"("companyId", "proposalId", "parametersDigest");

-- CreateIndex
CREATE INDEX "PolicyDecisionRecord_companyId_caseId_evaluatedAt_idx" ON "PolicyDecisionRecord"("companyId", "caseId", "evaluatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PolicyDecisionRecord_companyId_decisionId_key" ON "PolicyDecisionRecord"("companyId", "decisionId");

-- CreateIndex
CREATE INDEX "ApprovalRecord_companyId_status_requestedAt_idx" ON "ApprovalRecord"("companyId", "status", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalRecord_companyId_proposalId_key" ON "ApprovalRecord"("companyId", "proposalId");

-- CreateIndex
CREATE INDEX "Operation_companyId_status_updatedAt_idx" ON "Operation"("companyId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "Operation_executionId_idx" ON "Operation"("executionId");

-- CreateIndex
CREATE UNIQUE INDEX "Operation_companyId_operationKey_key" ON "Operation"("companyId", "operationKey");

-- CreateIndex
CREATE UNIQUE INDEX "Operation_companyId_operationId_key" ON "Operation"("companyId", "operationId");

-- CreateIndex
CREATE INDEX "HandoffRecord_companyId_caseId_createdAt_idx" ON "HandoffRecord"("companyId", "caseId", "createdAt");

-- CreateIndex
CREATE INDEX "HandoffRecord_companyId_status_createdAt_idx" ON "HandoffRecord"("companyId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "HandoffRecord_companyId_handoffId_key" ON "HandoffRecord"("companyId", "handoffId");

-- CreateIndex
CREATE INDEX "PolicyVersionRecord_companyId_action_effectiveFrom_idx" ON "PolicyVersionRecord"("companyId", "action", "effectiveFrom");

-- CreateIndex
CREATE INDEX "InboundDelivery_companyId_messageId_idx" ON "InboundDelivery"("companyId", "messageId");

-- CreateIndex
CREATE INDEX "AuditEventRecord_companyId_caseId_occurredAt_eventId_idx" ON "AuditEventRecord"("companyId", "caseId", "occurredAt", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "AuditEventRecord_companyId_eventId_key" ON "AuditEventRecord"("companyId", "eventId");

-- AddForeignKey
ALTER TABLE "ServiceCase" ADD CONSTRAINT "ServiceCase_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseParticipant" ADD CONSTRAINT "CaseParticipant_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseLinkedChannel" ADD CONSTRAINT "CaseLinkedChannel_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseMessage" ADD CONSTRAINT "CaseMessage_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationRecord" ADD CONSTRAINT "VerificationRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActionProposalRecord" ADD CONSTRAINT "ActionProposalRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfirmationRecord" ADD CONSTRAINT "ConfirmationRecord_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyDecisionRecord" ADD CONSTRAINT "PolicyDecisionRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyDecisionRecord" ADD CONSTRAINT "PolicyDecisionRecord_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRecord" ADD CONSTRAINT "ApprovalRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRecord" ADD CONSTRAINT "ApprovalRecord_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Operation" ADD CONSTRAINT "Operation_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Operation" ADD CONSTRAINT "Operation_companyId_proposalId_fkey" FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Operation" ADD CONSTRAINT "Operation_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "Execution"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OperationAttempt" ADD CONSTRAINT "OperationAttempt_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "Operation"("operationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HandoffRecord" ADD CONSTRAINT "HandoffRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyVersionRecord" ADD CONSTRAINT "PolicyVersionRecord_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundDelivery" ADD CONSTRAINT "InboundDelivery_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditEventRecord" ADD CONSTRAINT "AuditEventRecord_companyId_caseId_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE CASCADE ON UPDATE CASCADE;
