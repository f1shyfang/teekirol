-- Additive platform guard store: immutable settings revisions, the append-only decision
-- ledger, restricted inbox/outbox records and the keyed replay fingerprint.
--
-- This migration only creates new types and tables. Existing tables, columns and rows are
-- untouched. An append-only trigger protects the decision ledger and the settings history
-- from update or delete, including by the table owner.

-- --------------------------------------------------------------------------- enums

CREATE TYPE "GuardStage" AS ENUM ('intake', 'preparation', 'effect_claim', 'legacy_projection');
CREATE TYPE "GuardDirection" AS ENUM ('inbound', 'outbound');
CREATE TYPE "GuardOutcome" AS ENUM ('allow', 'redact', 'block');
CREATE TYPE "GuardActorKind" AS ENUM ('customer', 'operator', 'automation', 'provider', 'service', 'system');
CREATE TYPE "GuardPiiClass" AS ENUM ('email', 'phone', 'postal_address', 'person_name');
CREATE TYPE "GuardPiiHandling" AS ENUM ('redact', 'block');
CREATE TYPE "GuardUnit" AS ENUM ('utf16_units', 'bytes', 'segments', 'minor_units', 'attempts', 'seconds');
CREATE TYPE "GuardIntentStatus" AS ENUM ('pending', 'claimed', 'sent', 'failed');
CREATE TYPE "GuardReasonCode" AS ENUM (
  'allowed',
  'guard_scope_missing',
  'guard_settings_unavailable',
  'guard_decision_unavailable',
  'guard_key_missing',
  'replay_conflict',
  'body_too_large',
  'subject_too_large',
  'sms_segments_exceeded',
  'callback_envelope_too_large',
  'malformed_unicode',
  'unsupported_encoding',
  'attachment_unsupported',
  'payment_credential',
  'verification_secret',
  'pii_email',
  'pii_phone',
  'pii_postal_address',
  'pii_person_name',
  'content_only_placeholders',
  'protected_term_masked',
  'redaction_changed_meaning',
  'quote_missing',
  'quote_not_authoritative',
  'quote_unavailable',
  'quote_expired',
  'quote_fee_mismatch',
  'quote_slot_mismatch',
  'quote_booking_mismatch',
  'currency_not_supported',
  'fee_not_integer',
  'fee_negative',
  'fee_above_ceiling',
  'action_not_supported',
  'challenge_expired',
  'challenge_attempts_exhausted',
  'challenge_not_pending',
  'challenge_ceiling_invalid',
  'consent_missing',
  'messaging_window_closed',
  'verification_required',
  'authority_missing',
  'routing_material_missing',
  'template_unapproved',
  'legacy_unchecked',
  'fallback_refused'
);

-- ------------------------------------------------------------------------ settings

CREATE TABLE "GuardSettingsRevisionRecord" (
  "companyId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "contractVersion" VARCHAR(20) NOT NULL,
  "publishedAt" TIMESTAMPTZ(3) NOT NULL,
  "publishedByKind" VARCHAR(16) NOT NULL,
  "publishedByActorId" UUID,
  "previousRevision" INTEGER,
  "limits" JSONB NOT NULL,
  "pii" JSONB NOT NULL,
  "detectorRelease" VARCHAR(32) NOT NULL,
  "rulesetRelease" VARCHAR(32) NOT NULL,

  CONSTRAINT "GuardSettingsRevisionRecord_pkey" PRIMARY KEY ("companyId", "revision")
);

CREATE INDEX "GuardSettingsRevision_company_published_idx"
  ON "GuardSettingsRevisionRecord"("companyId", "publishedAt");

ALTER TABLE "GuardSettingsRevisionRecord"
  ADD CONSTRAINT "GuardSettingsRevisionRecord_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "GuardSettingsCurrent" (
  "companyId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardSettingsCurrent_pkey" PRIMARY KEY ("companyId")
);

ALTER TABLE "GuardSettingsCurrent"
  ADD CONSTRAINT "GuardSettingsCurrent_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ----------------------------------------------------------------- decision ledger

CREATE TABLE "GuardDecisionRecord" (
  "decisionId" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "logicalRequestId" UUID NOT NULL,
  "evaluationSequence" INTEGER NOT NULL,
  "stage" "GuardStage" NOT NULL,
  "direction" "GuardDirection",
  "action" "ActionKind",
  "channel" "Channel",
  "actorKind" "GuardActorKind" NOT NULL,
  "actorId" UUID,
  "caseId" UUID,
  "messageId" UUID,
  "proposalId" UUID,
  "operationId" UUID,
  "previousDecisionId" UUID,
  "settingsRevision" INTEGER NOT NULL,
  "rulesetRelease" VARCHAR(32) NOT NULL,
  "detectorRelease" VARCHAR(32),
  "businessDecisionId" UUID,
  "outcome" "GuardOutcome" NOT NULL,
  "winningRule" "GuardReasonCode",
  "reasonCodes" "GuardReasonCode"[] NOT NULL,
  "checkedRules" "GuardReasonCode"[] NOT NULL,
  "matchCounts" JSONB NOT NULL,
  "ruleUnit" JSONB,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardDecisionRecord_pkey" PRIMARY KEY ("decisionId")
);

CREATE UNIQUE INDEX "GuardDecision_company_decision_key"
  ON "GuardDecisionRecord"("companyId", "decisionId");
CREATE UNIQUE INDEX "GuardDecision_scope_sequence_key"
  ON "GuardDecisionRecord"("companyId", "logicalRequestId", "stage", "evaluationSequence");
CREATE INDEX "GuardDecision_company_occurred_idx"
  ON "GuardDecisionRecord"("companyId", "occurredAt", "decisionId");
CREATE INDEX "GuardDecision_company_case_idx"
  ON "GuardDecisionRecord"("companyId", "caseId", "occurredAt");
CREATE INDEX "GuardDecision_company_proposal_idx"
  ON "GuardDecisionRecord"("companyId", "proposalId");

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecisionRecord_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- --------------------------------------------------------------- restricted inbox

CREATE TABLE "GuardInboxCheckpoint" (
  "checkpointId" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "logicalRequestId" UUID NOT NULL,
  "channel" "Channel" NOT NULL,
  "deliveryRef" VARCHAR(200) NOT NULL,
  "messageId" UUID,
  "settingsRevision" INTEGER NOT NULL,
  "decisionId" UUID NOT NULL,
  "fields" JSONB NOT NULL,
  "bindingDigest" VARCHAR(80) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardInboxCheckpoint_pkey" PRIMARY KEY ("checkpointId")
);

CREATE UNIQUE INDEX "GuardInbox_company_channel_delivery_key"
  ON "GuardInboxCheckpoint"("companyId", "channel", "deliveryRef");
CREATE INDEX "GuardInbox_company_request_idx"
  ON "GuardInboxCheckpoint"("companyId", "logicalRequestId");

ALTER TABLE "GuardInboxCheckpoint"
  ADD CONSTRAINT "GuardInboxCheckpoint_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- -------------------------------------------------------------- restricted outbox

CREATE TABLE "GuardOutboxIntent" (
  "intentId" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "logicalRequestId" UUID NOT NULL,
  "channel" "Channel" NOT NULL,
  "recipientChannel" "Channel" NOT NULL,
  "recipientAddress" VARCHAR(320) NOT NULL,
  "settingsRevision" INTEGER NOT NULL,
  "decisionId" UUID NOT NULL,
  "fields" JSONB NOT NULL,
  "bindingDigest" VARCHAR(80) NOT NULL,
  "status" "GuardIntentStatus" NOT NULL DEFAULT 'pending',
  "claimToken" UUID,
  "claimedAt" TIMESTAMPTZ(3),
  "claimExpiresAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardOutboxIntent_pkey" PRIMARY KEY ("intentId")
);

CREATE UNIQUE INDEX "GuardOutbox_company_request_key"
  ON "GuardOutboxIntent"("companyId", "logicalRequestId");
CREATE INDEX "GuardOutbox_company_status_idx"
  ON "GuardOutboxIntent"("companyId", "status", "createdAt");

ALTER TABLE "GuardOutboxIntent"
  ADD CONSTRAINT "GuardOutboxIntent_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ------------------------------------------------------------ replay fingerprint

CREATE TABLE "GuardReplayFingerprint" (
  "companyId" UUID NOT NULL,
  -- Stable logical delivery/effect scope: one candidate per scope, so a changed body for the
  -- same delivery hits this row and is a conflict rather than a new key.
  "scope" VARCHAR(64) NOT NULL,
  -- Keyed digest of the recorded candidate. Compared, never part of the key.
  "candidate" VARCHAR(80) NOT NULL,
  "keyVersion" VARCHAR(32) NOT NULL,
  "logicalRequestId" UUID NOT NULL,
  "stage" "GuardStage" NOT NULL,
  "evaluationSequence" INTEGER NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardReplayFingerprint_pkey" PRIMARY KEY ("companyId", "scope"),
  CONSTRAINT "GuardReplayFingerprint_candidate_hmac" CHECK ("candidate" ~ '^hmac-sha256:[a-f0-9]{64}$'),
  CONSTRAINT "GuardReplayFingerprint_evaluationSequence_range"
    CHECK ("evaluationSequence" >= 1 AND "evaluationSequence" <= 1000000)
);

CREATE INDEX "GuardFingerprint_company_expires_idx"
  ON "GuardReplayFingerprint"("companyId", "expiresAt");

ALTER TABLE "GuardReplayFingerprint"
  ADD CONSTRAINT "GuardReplayFingerprint_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- --------------------------------------------------------------- quote binding

CREATE TABLE "GuardQuoteBinding" (
  "companyId" UUID NOT NULL,
  "proposalId" UUID NOT NULL,
  "parametersDigest" VARCHAR(71) NOT NULL,
  "bookingId" UUID NOT NULL,
  "quoteId" UUID NOT NULL,
  "serviceId" UUID,
  "fromSlot" JSONB NOT NULL,
  "toSlot" JSONB NOT NULL,
  "feeMinor" INTEGER NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "bookingRevision" INTEGER NOT NULL,
  "availabilityRevision" INTEGER NOT NULL,
  "issuedAt" TIMESTAMPTZ(3) NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GuardQuoteBinding_pkey" PRIMARY KEY ("companyId", "proposalId")
);

CREATE INDEX "GuardQuoteBinding_company_booking_idx"
  ON "GuardQuoteBinding"("companyId", "bookingId");

ALTER TABLE "GuardQuoteBinding"
  ADD CONSTRAINT "GuardQuoteBinding_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- -------------------------------------------------------------- append-only guard

CREATE OR REPLACE FUNCTION "teekirol_guard_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'guard records are append-only'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "GuardDecisionRecord_append_only"
  BEFORE UPDATE OR DELETE ON "GuardDecisionRecord"
  FOR EACH ROW EXECUTE FUNCTION "teekirol_guard_append_only"();

CREATE TRIGGER "GuardSettingsRevisionRecord_append_only"
  BEFORE UPDATE OR DELETE ON "GuardSettingsRevisionRecord"
  FOR EACH ROW EXECUTE FUNCTION "teekirol_guard_append_only"();
