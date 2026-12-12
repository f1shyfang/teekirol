-- The rest of a Conversations challenge issuance: contacting, activation and terminal outcomes.
--
-- Additive and forward-only, after 20261215190000_expand_conversation_issuance_lifecycle has
-- committed the new enum members in its own transaction.
-- The statements that touch an existing relation are five added columns on
-- ConversationIssuanceIntent, one dropped check that only existed because the enum had one member,
-- its replacements, one replaced trigger function body and one added index. Nothing existing is
-- rewritten.
--
-- Existing rows are `prepared`, which is exactly the shape the new checks require of them: generation
-- 0 and no contacting, activation, terminal or prompt instant. Nothing is backfilled, and a row that
-- was prepared before this release reads exactly as it did.
--
-- What the database enforces here, so that no service can be written to skip it:
--   * the intent moves forward only: `prepared -> contacting -> active`, or `expired` /
--     `unavailable` from any live stage. There is no transition back to `prepared`, no transition
--     out of a terminal state and no renewal, because the deadline is part of the immutable tuple;
--   * the one claim of the provider call is `prepared -> contacting` and it is generation 0 -> 1; a
--     fenced `contacting -> contacting` lookup claim is generation n -> n + 1; activation, the
--     prompt marker and every terminal transition leave the generation alone, so a caller's expected
--     generation is a real fence on the stage it read;
--   * the generation is monotone and unbounded above: repeated read-only lookups of a key whose
--     outcome is still unknown must never retire a challenge that is still live, so the deadline
--     and the per-pass interval are what bound the work, not a count of attempts;
--   * activation needs the provider's acceptance and its actual handle: `activatedAt` is written
--     inside the deadline and a deferred check refuses a commit that leaves an active intent without
--     the handle row this migration's own table stores;
--   * a published prompt is stamped strictly before the deadline (`promptedAt < expiresAt`), so a
--     publication can never be recorded for a challenge that is already out of date;
--   * expiry needs its own deadline: a row may only be `expired` at or after `expiresAt`, so a stale
--     terminal transition cannot retire a challenge that is still answerable;
--   * proof, raw contact, the subject, the prompt text and any legacy JSON metadata have no column
--     here, so none of them can be recorded.
--
-- The provider's handle is the one value that must be kept and must never be read by a general
-- query: the next phase submits the customer's proof against it. It therefore lives in its own
-- relation with its own restrictively-scoped readers (`readProtectedHandle`/activation only), never
-- in a column of the intent, never in a general intent projection and never in the old file-backed
-- metadata. Its form is checked here so nothing but a bounded fixture handle can be stored.

-- AlterTable
ALTER TABLE "ConversationIssuanceIntent"
  -- How many times the provider call has been claimed: 0 while prepared, 1 after the one claim, and
  -- one more per fenced lookup claim.
  ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 0,
  -- When the provider call was claimed. The provider may have been called from this instant on.
  ADD COLUMN "contactingAt" TIMESTAMPTZ(3),
  -- When the provider's acceptance was bound to this intent.
  ADD COLUMN "activatedAt" TIMESTAMPTZ(3),
  -- When the intent reached `expired` or `unavailable`. Never cleared.
  ADD COLUMN "terminalAt" TIMESTAMPTZ(3),
  -- When the one prompt for this challenge was published. It is set once, so "active but not yet
  -- published" is a discoverable state rather than a guess.
  ADD COLUMN "promptedAt" TIMESTAMPTZ(3);

-- CreateTable
-- The protected metadata of one activated challenge: the actual fixture provider handle, its channel
-- and the connector that issued it, kept beside the challenge it belongs to.
--
-- This relation is deliberately not a column of the intent: a general intent lookup therefore cannot
-- project it, and the repository reaches it only through the one insert of the activation statement
-- and the one explicit `readProtectedHandle` read the next phase needs. Rows are write-once, so the
-- handle a challenge was activated with never moves, and its form is a bounded fixture handle and
-- nothing else.
CREATE TABLE "ConversationIssuanceHandle" (
  "intentId"        UUID PRIMARY KEY,
  "channel"         VARCHAR(32) NOT NULL,
  "connectorId"     VARCHAR(120) NOT NULL,
  "protectedHandle" VARCHAR(120) NOT NULL,
  "boundAt"         TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ConversationIssuanceHandle_intent_fkey"
    FOREIGN KEY ("intentId") REFERENCES "ConversationIssuanceIntent"("intentId") ON DELETE RESTRICT,
  CONSTRAINT "ConversationIssuanceHandle_form"
    CHECK ("protectedHandle" ~ '^fxh_[A-Za-z0-9_-]{43}$')
);

-- The single-member stage check is replaced below by one check per stage.
ALTER TABLE "ConversationIssuanceIntent" DROP CONSTRAINT "ConversationIssuanceIntent_prepared_only";

-- AddCheckConstraint
-- A prepared intent is exactly what an earlier release wrote: generation 0 and nothing later.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_prepared_shape"
  CHECK (
    "state" <> 'prepared' OR (
      "generation" = 0
      AND "contactingAt" IS NULL
      AND "activatedAt" IS NULL
      AND "terminalAt" IS NULL
      AND "promptedAt" IS NULL
    )
  );

-- AddCheckConstraint
-- A contacting intent has been claimed at least once and has nothing the provider has not confirmed.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_contacting_shape"
  CHECK (
    "state" <> 'contacting' OR (
      "generation" >= 1
      AND "contactingAt" IS NOT NULL
      AND "activatedAt" IS NULL
      AND "terminalAt" IS NULL
      AND "promptedAt" IS NULL
    )
  );

-- AddCheckConstraint
-- An active intent carries the bound acceptance instant, inside its own deadline.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_active_shape"
  CHECK (
    "state" <> 'active' OR (
      "contactingAt" IS NOT NULL
      AND "activatedAt" IS NOT NULL
      AND "activatedAt" < "expiresAt"
      AND "terminalAt" IS NULL
    )
  );

-- AddCheckConstraint
-- A terminal intent keeps the instant it became terminal, and an expiry can only be at or after the
-- deadline it expires.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_terminal_shape"
  CHECK (
    "state" NOT IN ('expired', 'unavailable') OR (
      "terminalAt" IS NOT NULL
      AND (("state" <> 'expired') OR "terminalAt" >= "expiresAt")
    )
  );

-- AddCheckConstraint
-- The claim counter only moves forward: it is a monotone generation, never a budget.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_generation_bound"
  CHECK ("generation" >= 0);

-- AddCheckConstraint
-- The stages only move forward in time, the provider is only claimed inside the deadline, and the
-- one prompt marker can only be stamped before it.
ALTER TABLE "ConversationIssuanceIntent" ADD CONSTRAINT "ConversationIssuanceIntent_stage_order"
  CHECK (
    ("contactingAt" IS NULL OR ("contactingAt" >= "startedAt" AND "contactingAt" < "expiresAt"))
    AND ("activatedAt" IS NULL OR ("contactingAt" IS NOT NULL AND "activatedAt" >= "contactingAt"))
    AND ("terminalAt" IS NULL OR "terminalAt" >= "startedAt")
    AND (
      "promptedAt" IS NULL
      OR ("activatedAt" IS NOT NULL AND "promptedAt" >= "activatedAt" AND "promptedAt" < "expiresAt")
    )
  );

-- CreateIndex
-- The due scan: a company's non-terminal intents by the deadline that decides what is left to do.
CREATE INDEX "ConversationIssuance_due_idx"
  ON "ConversationIssuanceIntent"("companyId", "state", "expiresAt");

-- ---------------------------------------------------------------------------
-- The protected handle is write-once, and only while its intent is active.
--
-- Rows are never rewritten and never removed. The one statement that removes nothing is a TRUNCATE
-- of a relation that is already empty: an ordinary disposable-database reset such as
-- `TRUNCATE "Company" CASCADE` reaches this table through its own foreign key and must not have to
-- know that the row trigger is here. That allowance is a property of the data, not of the command:
-- PostgreSQL takes the same ACCESS EXCLUSIVE lock on every relation of a TRUNCATE before firing its
-- statement triggers and holds it for the whole statement, so nothing can be inserted or deleted
-- while the emptiness read below runs, and a TRUNCATE that would remove any handle still raises.
-- The read names the relation the trigger fired on through `TG_TABLE_SCHEMA`/`TG_TABLE_NAME`
-- rather than a hard-coded name, so an identically named table elsewhere in the search path can
-- never be the one this function certifies as empty.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "ConversationIssuanceHandle_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  handle_rows_exist boolean;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    -- Emptiness of the relation this statement is actually truncating, quoted as written.
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      INTO handle_rows_exist;
    IF NOT handle_rows_exist THEN
      RETURN NULL;
    END IF;
  END IF;

  RAISE EXCEPTION 'an issuance handle is written once and never rewritten or removed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationIssuanceHandle_write_once"
  BEFORE UPDATE OR DELETE ON "ConversationIssuanceHandle"
  FOR EACH ROW EXECUTE FUNCTION "ConversationIssuanceHandle_append_only"();

CREATE TRIGGER "ConversationIssuanceHandle_no_truncate"
  BEFORE TRUNCATE ON "ConversationIssuanceHandle"
  FOR EACH STATEMENT EXECUTE FUNCTION "ConversationIssuanceHandle_append_only"();

-- ---------------------------------------------------------------------------
-- An active intent has the handle it was activated with.
--
-- Checked at commit rather than per row, because the activation statement writes both in one
-- transaction and the order of the two writes is the caller's. A writer that activates an intent
-- without ever storing the provider's handle is refused here, whatever path it took.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "ConversationIssuanceIntent_require_handle"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "ConversationIssuanceHandle" h WHERE h."intentId" = NEW."intentId"
  ) THEN
    RAISE EXCEPTION 'an active issuance intent carries the provider handle it was activated with'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "ConversationIssuanceIntent_active_needs_handle"
  AFTER INSERT OR UPDATE ON "ConversationIssuanceIntent"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."state" = 'active')
  EXECUTE FUNCTION "ConversationIssuanceIntent_require_handle"();

-- ---------------------------------------------------------------------------
-- The intent is retained, its prepared tuple is immutable, and only the lifecycle moves forward.
--
-- This replaces the all-update-reject trigger body of the prepared-only release. Everything a later
-- stage claims against — the exact (C, M), the case, the verification id, the public alias, the issue
-- key, the resource, the action, the subject actor, the contact reference and its key version, the
-- connector, the guard revision, the attempt limit and every instant that bounds the work — is
-- compared with `IS DISTINCT FROM` and refused if it moved. What may change is one of exactly five
-- moves, each with its own shape:
--
--   prepared    -> contacting    the one claim, generation 0 -> 1
--   contacting  -> contacting    a fenced lookup claim, generation n -> n + 1
--   contacting  -> active        activation: the acceptance instant
--   active      -> active        the one prompt marker
--   live        -> expired|unavailable   the terminal outcome
--
-- A no-op update matches none of them and is refused, so `prepared` is not a state anything returns
-- to, and a terminal row cannot be moved at all. The check constraints above are what make the
-- deadline and instant rules hold even for a writer that reaches the table directly; this trigger is
-- what makes the sequence itself hold.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "ConversationIssuanceIntent_guard_intent"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'an issuance intent is retained, never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."intentId" IS DISTINCT FROM OLD."intentId"
    OR NEW."companyId" IS DISTINCT FROM OLD."companyId"
    OR NEW."principalId" IS DISTINCT FROM OLD."principalId"
    OR NEW."conversationId" IS DISTINCT FROM OLD."conversationId"
    OR NEW."clientMessageId" IS DISTINCT FROM OLD."clientMessageId"
    OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
    OR NEW."verificationId" IS DISTINCT FROM OLD."verificationId"
    OR NEW."challengeAlias" IS DISTINCT FROM OLD."challengeAlias"
    OR NEW."issueKey" IS DISTINCT FROM OLD."issueKey"
    OR NEW."settingsRevision" IS DISTINCT FROM OLD."settingsRevision"
    OR NEW."attemptLimit" IS DISTINCT FROM OLD."attemptLimit"
    OR NEW."resourceType" IS DISTINCT FROM OLD."resourceType"
    OR NEW."resourceId" IS DISTINCT FROM OLD."resourceId"
    OR NEW."action" IS DISTINCT FROM OLD."action"
    OR NEW."subjectActorId" IS DISTINCT FROM OLD."subjectActorId"
    OR NEW."contactRef" IS DISTINCT FROM OLD."contactRef"
    OR NEW."contactKeyVersion" IS DISTINCT FROM OLD."contactKeyVersion"
    OR NEW."connectorId" IS DISTINCT FROM OLD."connectorId"
    OR NEW."startedAt" IS DISTINCT FROM OLD."startedAt"
    OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt"
    OR NEW."preparedAt" IS DISTINCT FROM OLD."preparedAt"
  THEN
    RAISE EXCEPTION 'an issuance intent keeps every identity, target, deadline and bound it was prepared with'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NOT (
    -- The one claim of the provider call.
    (
      OLD."state" = 'prepared' AND NEW."state" = 'contacting'
      AND NEW."generation" = OLD."generation" + 1
      AND NEW."contactingAt" IS NOT NULL
      AND NEW."activatedAt" IS NULL
      AND NEW."terminalAt" IS NULL
      AND NEW."promptedAt" IS NULL
    )
    -- A fenced lookup claim of a challenge that is already contacting.
    OR (
      OLD."state" = 'contacting' AND NEW."state" = 'contacting'
      AND NEW."generation" = OLD."generation" + 1
      AND NEW."contactingAt" IS NOT DISTINCT FROM OLD."contactingAt"
      AND NEW."activatedAt" IS NULL
      AND NEW."terminalAt" IS NULL
      AND NEW."promptedAt" IS NULL
    )
    -- Activation: the provider's acceptance bound to this exact intent.
    OR (
      OLD."state" = 'contacting' AND NEW."state" = 'active'
      AND NEW."generation" = OLD."generation"
      AND NEW."contactingAt" IS NOT DISTINCT FROM OLD."contactingAt"
      AND NEW."activatedAt" IS NOT NULL
      AND NEW."terminalAt" IS NULL
      AND NEW."promptedAt" IS NULL
    )
    -- The one prompt marker of a live challenge, set once and never cleared.
    OR (
      OLD."state" = 'active' AND NEW."state" = 'active'
      AND NEW."generation" = OLD."generation"
      AND NEW."contactingAt" IS NOT DISTINCT FROM OLD."contactingAt"
      AND NEW."activatedAt" IS NOT DISTINCT FROM OLD."activatedAt"
      AND NEW."terminalAt" IS NULL
      AND OLD."promptedAt" IS NULL AND NEW."promptedAt" IS NOT NULL
    )
    -- The terminal outcome, from any live stage and only from a live one.
    OR (
      OLD."state" IN ('prepared', 'contacting', 'active')
      AND NEW."state" IN ('expired', 'unavailable')
      AND NEW."generation" = OLD."generation"
      AND NEW."contactingAt" IS NOT DISTINCT FROM OLD."contactingAt"
      AND NEW."activatedAt" IS NOT DISTINCT FROM OLD."activatedAt"
      AND NEW."terminalAt" IS NOT NULL
      AND NEW."promptedAt" IS NOT DISTINCT FROM OLD."promptedAt"
    )
  ) THEN
    RAISE EXCEPTION 'an issuance intent only moves prepared -> contacting -> active, then to expired or unavailable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;
