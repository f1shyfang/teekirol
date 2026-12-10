-- The prepared stage of a Conversations challenge issuance.
--
-- Additive only, after 20261215170000_add_conversation_turn_pending_reason. No existing column, row
-- or trigger is changed: the statements that touch an existing relation are one added unique index
-- on Conversation and three new foreign keys into Conversation and ConversationReceipt.
--
-- This is the first committed stage of the lifecycle the approved specification describes as
-- `prepared -> contacting -> active`, and it stops at `prepared`: nothing here contacts a provider,
-- records a provider handle, a prompt, an answer or a live challenge. The state enum has exactly one
-- member and a check refuses any other value, so no row can claim a stage this release cannot
-- perform.
--
-- What the database enforces here, so that a service cannot be written to skip it:
--   * one prepared intent per exact admitted (C, M). The unique key is the receipt's own identity,
--     so a repeated or restarted pass cannot add a second intent and cannot replace the first; the
--     receipt foreign key means the intent names an admission that exists and outlives it;
--   * the intent belongs to exactly one conversation and to that conversation's own case: the case
--     foreign key overlaps (companyId, conversationId, caseId) with the conversation's own unique
--     key, so an intent can never name another conversation's case, and the conversation foreign key
--     carries the tenant tuple the owner, session and address hang off;
--   * an intent only exists for an accepted, undisposed turn that is still inside its replay window:
--     the insert check refuses anything else, so no intent is prepared from a spent, negative or
--     expired admission, and the intent's own deadline is bounded by that receipt's replay deadline
--     and by the canonical conversation's retirement;
--   * the row is booking-only, single-stage and bounded: the action pair is `booking` /
--     `booking.update`, the attempt limit is within the code ceiling, the deadline is after the
--     start, and the contact reference is a keyed digest rather than an address;
--   * the row is insert-only. Update and delete are refused, so identities, target, deadline and
--     bound cannot be rewritten by any later writer: the next stages of the lifecycle add their own
--     columns and transitions in their own reviewed migration.

-- CreateEnum
CREATE TYPE "ConversationIssuanceState" AS ENUM ('prepared');

-- CreateTable
CREATE TABLE "ConversationIssuanceIntent" (
    "intentId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "challengeAlias" UUID NOT NULL,
    "issueKey" UUID NOT NULL,
    "settingsRevision" INTEGER NOT NULL,
    "attemptLimit" INTEGER NOT NULL,
    "resourceType" VARCHAR(32) NOT NULL,
    "resourceId" VARCHAR(120) NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "subjectActorId" VARCHAR(120) NOT NULL,
    "contactRef" VARCHAR(80) NOT NULL,
    "contactKeyVersion" VARCHAR(32) NOT NULL,
    "connectorId" VARCHAR(120) NOT NULL,
    "state" "ConversationIssuanceState" NOT NULL DEFAULT 'prepared',
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "preparedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationIssuanceIntent_pkey" PRIMARY KEY ("intentId"),
    CONSTRAINT "ConversationIssuanceIntent_prepared_only"
      CHECK ("state" = 'prepared'),
    CONSTRAINT "ConversationIssuanceIntent_bounded_deadline"
      CHECK ("expiresAt" > "startedAt"),
    CONSTRAINT "ConversationIssuanceIntent_prepared_at_start"
      CHECK ("preparedAt" = "startedAt"),
    -- The code ceiling for one challenge is three attempts; a stored intent may not claim more.
    CONSTRAINT "ConversationIssuanceIntent_bounded_attempts"
      CHECK ("attemptLimit" >= 1 AND "attemptLimit" <= 3),
    CONSTRAINT "ConversationIssuanceIntent_settings_revision"
      CHECK ("settingsRevision" >= 0),
    CONSTRAINT "ConversationIssuanceIntent_booking_action"
      CHECK ("resourceType" = 'booking' AND "action" = 'booking.update'),
    -- A keyed reference, never the channel address: 64 lowercase hex characters of one HMAC.
    CONSTRAINT "ConversationIssuanceIntent_keyed_contact"
      CHECK ("contactRef" ~ '^[a-f0-9]{64}$' AND char_length("contactKeyVersion") > 0),
    CONSTRAINT "ConversationIssuanceIntent_connector_present"
      CHECK (char_length("connectorId") > 0)
);

-- CreateIndex
-- The case's own conversation, as the unique key the case foreign key reads. `(companyId,
-- conversationId)` is already unique, so this adds a stable reference and no new cardinality.
CREATE UNIQUE INDEX "Conversation_company_conversation_case_key" ON "Conversation"("companyId", "conversationId", "caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationIssuance_prepared_key" ON "ConversationIssuanceIntent"("conversationId", "clientMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationIssuance_alias_key" ON "ConversationIssuanceIntent"("companyId", "challengeAlias");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationIssuance_verification_key" ON "ConversationIssuanceIntent"("companyId", "verificationId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationIssuance_issue_key" ON "ConversationIssuanceIntent"("companyId", "issueKey");

-- AddForeignKey
-- The conversation's exact tenant tuple: owner, internal session and address are reached only
-- through this row, and a sibling principal's conversation cannot be named.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuance_conversation_fkey" FOREIGN KEY ("companyId", "principalId", "conversationId") REFERENCES "Conversation"("companyId", "principalId", "conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The exact attached case, together with the conversation it belongs to: the two references
-- overlap on (companyId, conversationId), so the case is provably this conversation's case.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuance_case_fkey" FOREIGN KEY ("companyId", "conversationId", "caseId") REFERENCES "Conversation"("companyId", "conversationId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The original admission: the receipt's own identity is the intent's identity, and the receipt
-- outlives the intent, so retention of the intent is bounded by the admission it was prepared for.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuance_receipt_fkey" FOREIGN KEY ("conversationId", "clientMessageId") REFERENCES "ConversationReceipt"("conversationId", "clientMessageId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- A prepared intent only exists for the accepted, undisposed turn it names, and its deadline
-- cannot extend past the authority that admission carries.
--
-- Checked on insert, because the admission and its occupied turn always commit before the intent
-- that names them. `preparedAt` is the instant the limits and the deadline were resolved from, so
-- the receipt's replay window has to still be open at that instant: a spent, negative, disposed or
-- expired admission can never carry a prepared issuance. The intent's `expiresAt` is bounded by the
-- same rows: no later than the receipt's replay deadline and no later than the conversation's
-- retirement, so a service cannot prepare work that would outlive the turn or the conversation it
-- belongs to.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationIssuanceIntent_require_admitted_turn"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  admitted boolean;
  bounded boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "ConversationReceipt" r
    JOIN "ConversationTurn" t
      ON t."companyId" = r."companyId"
     AND t."conversationId" = r."conversationId"
     AND t."clientMessageId" = r."clientMessageId"
    WHERE r."companyId" = NEW."companyId"
      AND r."principalId" = NEW."principalId"
      AND r."conversationId" = NEW."conversationId"
      AND r."clientMessageId" = NEW."clientMessageId"
      AND r."state" = 'accepted'
      AND r."messageId" IS NOT NULL
      AND r."checkpointId" IS NOT NULL
      AND r."decisionId" IS NOT NULL
      AND r."acceptedAt" IS NOT NULL
      AND r."disposedAt" IS NULL
      AND r."replayExpiresAt" > NEW."preparedAt"
  ) INTO admitted;

  IF NOT admitted THEN
    RAISE EXCEPTION 'a prepared issuance intent binds one accepted turn that is still within its replay window'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM "ConversationReceipt" r
    JOIN "Conversation" c
      ON c."companyId" = r."companyId"
     AND c."principalId" = r."principalId"
     AND c."conversationId" = r."conversationId"
    WHERE r."companyId" = NEW."companyId"
      AND r."principalId" = NEW."principalId"
      AND r."conversationId" = NEW."conversationId"
      AND r."clientMessageId" = NEW."clientMessageId"
      AND NEW."expiresAt" <= r."replayExpiresAt"
      AND NEW."expiresAt" <= c."retireAt"
  ) INTO bounded;

  IF NOT bounded THEN
    RAISE EXCEPTION 'a prepared issuance deadline cannot extend past the admitted receipt or the canonical conversation'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationIssuanceIntent_require_admitted_turn"
  BEFORE INSERT ON "ConversationIssuanceIntent"
  FOR EACH ROW EXECUTE FUNCTION "ConversationIssuanceIntent_require_admitted_turn"();

-- ---------------------------------------------------------------------------
-- A prepared intent is immutable and never deleted.
--
-- Identity, target, deadline and bound are all part of what the later stages will claim against, so
-- they are written once. `contacting`, activation, expiry and withholding add their own columns and
-- their own guarded transitions in the migration that implements them.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationIssuanceIntent_guard_intent"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a prepared issuance intent is retained, never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RAISE EXCEPTION 'a prepared issuance intent keeps every identity, target, deadline and bound it was prepared with'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationIssuanceIntent_guard_intent"
  BEFORE UPDATE OR DELETE ON "ConversationIssuanceIntent"
  FOR EACH ROW EXECUTE FUNCTION "ConversationIssuanceIntent_guard_intent"();
