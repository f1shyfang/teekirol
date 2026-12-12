-- The proof settlement of one issued Conversations challenge.
--
-- Additive and forward-only, after 20261215191000_advance_conversation_issuance_lifecycle. No
-- existing column, row or trigger is changed: four new relations, three new enum types and the
-- triggers and checks described below. Nothing is backfilled, so every existing challenge keeps
-- exactly the rows it had, and a legacy challenge has no scope row — which is how the proof store
-- tells the two apart.
--
-- What the database enforces here, so that no service can be written to skip it:
--   * a proof scope only exists for a proven Conversations case: the insert requires the case's
--     origin to be `conversations_v1` with read-and-handoff capability, the conversation's own case,
--     the turn that admitted `(C, M)` to still be held, and the tuple, attempt ceiling and deadline
--     to be exactly those of the active issuance intent that bound this challenge — so a legacy case
--     can never be given one and a challenge can never be widened or extended through one. The
--     generic reservation path refuses a challenge that has a scope row *or* a proven Conversations
--     case, so it cannot reach an API challenge that has no scope row yet either;
--   * the scope is written once: update and delete are refused, and it keeps the exact `(C, M, H)`,
--     case, issue key, attempt ceiling and deadline it was recorded with;
--   * a verdict settles one exact slot of its own scope: the insert requires that slot to be this
--     challenge's, already finished, held for this same submission, its effective ceiling and
--     deadline to be at most the scope's original ones, and its typed result to be the one the slot
--     and the challenge actually reached. A verdict is append-only, so a slot or a submission can
--     never be re-decided;
--   * a completion exists only for a `verified` verdict, under that verdict's own `(C, M, H)`, slot
--     and grant instant. It moves from `outstanding` to `completed` or `retired` exactly once and
--     is never deleted;
--   * a continuation exists at most once per `(C, M, H)`, only for a completion it names, and only
--     moves `queued -> retired` once.
--
-- The tables hold opaque server identifiers, typed outcomes, the bounded limits a verdict was
-- decided under and instants. None of them has a column for a code, a proof, a hash of either, a
-- challenge handle, a contact, a subject or a request.

-- CreateEnum
CREATE TYPE "ConversationProofResult" AS ENUM ('verified', 'mismatched', 'locked', 'expired', 'unknown');

-- CreateEnum
CREATE TYPE "ConversationProofCompletionState" AS ENUM ('outstanding', 'completed', 'retired');

-- CreateEnum
CREATE TYPE "ConversationContinuationState" AS ENUM ('queued', 'retired');

-- CreateTable
-- One issued challenge, as the proof store finds it: the exact `(C, M, H)` tuple, the
-- conversation's own case, the provider's issue key and the original effective bounds.
CREATE TABLE "ConversationProofScope" (
    "companyId" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "challengeAlias" UUID NOT NULL,
    "issueKey" UUID NOT NULL,
    "attemptLimit" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationProofScope_pkey" PRIMARY KEY ("companyId", "verificationId"),
    -- The code ceiling for one challenge is three attempts, and the deadline is after the
    -- acceptance that recorded it.
    CONSTRAINT "ConversationProofScope_bounded_attempts"
      CHECK ("attemptLimit" >= 1 AND "attemptLimit" <= 3),
    CONSTRAINT "ConversationProofScope_bounded_deadline"
      CHECK ("expiresAt" > "recordedAt")
);

-- CreateTable
-- The immutable, typed verdict of one settled slot.
CREATE TABLE "ConversationProofVerdict" (
    "companyId" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "submissionRef" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "challengeAlias" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "result" "ConversationProofResult" NOT NULL,
    "effectiveLimit" INTEGER NOT NULL,
    "effectiveExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "settledAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationProofVerdict_pkey" PRIMARY KEY ("companyId", "verificationId", "submissionRef"),
    -- A settled slot was counted under a ceiling the scope also bound.
    CONSTRAINT "ConversationProofVerdict_bounded_limit"
      CHECK ("effectiveLimit" >= 1 AND "effectiveLimit" <= 3),
    CONSTRAINT "ConversationProofVerdict_bounded_attempt"
      CHECK ("attemptNumber" >= 1)
);

-- CreateTable
-- The outstanding completion of one verified submission: the grant instant, the slot that earned
-- it and the one state it moves through.
CREATE TABLE "ConversationProofCompletion" (
    "companyId" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "submissionRef" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "challengeAlias" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "grantedAt" TIMESTAMPTZ(3) NOT NULL,
    "state" "ConversationProofCompletionState" NOT NULL DEFAULT 'outstanding',
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ConversationProofCompletion_pkey" PRIMARY KEY ("companyId", "verificationId", "submissionRef"),
    -- Each state carries exactly the instant it implies.
    CONSTRAINT "ConversationProofCompletion_state_shape"
      CHECK (
        ("state" = 'outstanding' AND "completedAt" IS NULL)
        OR ("state" = 'completed' AND "completedAt" IS NOT NULL)
        OR ("state" = 'retired' AND "completedAt" IS NULL)
      ),
    CONSTRAINT "ConversationProofCompletion_completed_after_grant"
      CHECK ("completedAt" IS NULL OR "completedAt" >= "grantedAt")
);

-- CreateTable
-- The one held continuation a verified completion queues.
CREATE TABLE "ConversationContinuation" (
    "companyId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "challengeAlias" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "state" "ConversationContinuationState" NOT NULL DEFAULT 'queued',
    "queuedAt" TIMESTAMPTZ(3) NOT NULL,
    "retiredAt" TIMESTAMPTZ(3),

    CONSTRAINT "ConversationContinuation_pkey"
      PRIMARY KEY ("companyId", "conversationId", "clientMessageId", "challengeAlias"),
    CONSTRAINT "ConversationContinuation_state_shape"
      CHECK (
        ("state" = 'queued' AND "retiredAt" IS NULL)
        OR ("state" = 'retired' AND "retiredAt" IS NOT NULL)
      ),
    CONSTRAINT "ConversationContinuation_retired_after_queue"
      CHECK ("retiredAt" IS NULL OR "retiredAt" >= "queuedAt")
);

-- CreateIndex
-- One scope per held turn: a challenge cannot be issued twice for the same `(C, M)`.
CREATE UNIQUE INDEX "ConversationProofScope_turn_key"
  ON "ConversationProofScope"("companyId", "conversationId", "clientMessageId");

-- CreateIndex
-- One scope per admitted receipt, which is what makes the receipt relation one-to-one.
CREATE UNIQUE INDEX "ConversationProofScope_receipt_key"
  ON "ConversationProofScope"("conversationId", "clientMessageId");

-- CreateIndex
-- The exact `(C, H)` lookup the proof path resolves an already-issued challenge by.
CREATE UNIQUE INDEX "ConversationProofScope_alias_key"
  ON "ConversationProofScope"("companyId", "challengeAlias");

-- CreateIndex
CREATE INDEX "ConversationProofScope_case_idx"
  ON "ConversationProofScope"("companyId", "caseId");

-- CreateIndex
-- One verdict per numbered slot, beside the one per submission in the primary key.
CREATE UNIQUE INDEX "ConversationProofVerdict_slot_key"
  ON "ConversationProofVerdict"("companyId", "verificationId", "attemptNumber");

-- CreateIndex
CREATE INDEX "ConversationProofVerdict_turn_idx"
  ON "ConversationProofVerdict"("companyId", "conversationId", "clientMessageId");

-- CreateIndex
-- One completion per held turn and challenge: the app locks it by exactly this tuple.
CREATE UNIQUE INDEX "ConversationProofCompletion_turn_key"
  ON "ConversationProofCompletion"("companyId", "conversationId", "clientMessageId", "challengeAlias");

-- CreateIndex
-- The due scan: outstanding completions, oldest grant first.
CREATE INDEX "ConversationProofCompletion_due_idx"
  ON "ConversationProofCompletion"("companyId", "state", "grantedAt");

-- CreateIndex
CREATE INDEX "ConversationContinuation_due_idx"
  ON "ConversationContinuation"("companyId", "state", "queuedAt");

-- AddForeignKey
-- The challenge this scope describes: its exact tenant-scoped verification record.
ALTER TABLE "ConversationProofScope" ADD CONSTRAINT "ConversationProofScope_verification_fkey"
  FOREIGN KEY ("companyId", "verificationId") REFERENCES "VerificationRecord"("companyId", "verificationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The conversation's own case, together with the conversation: the reference overlaps
-- `(companyId, conversationId)` with the conversation's own unique key, so a scope can never name
-- another conversation's case.
ALTER TABLE "ConversationProofScope" ADD CONSTRAINT "ConversationProofScope_conversation_fkey"
  FOREIGN KEY ("companyId", "conversationId", "caseId") REFERENCES "Conversation"("companyId", "conversationId", "caseId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The admitted `(C, M)` this challenge was issued for.
ALTER TABLE "ConversationProofScope" ADD CONSTRAINT "ConversationProofScope_receipt_fkey"
  FOREIGN KEY ("conversationId", "clientMessageId") REFERENCES "ConversationReceipt"("conversationId", "clientMessageId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- A verdict belongs to exactly one scope, and never exists without one.
ALTER TABLE "ConversationProofVerdict" ADD CONSTRAINT "ConversationProofVerdict_scope_fkey"
  FOREIGN KEY ("companyId", "verificationId") REFERENCES "ConversationProofScope"("companyId", "verificationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationProofVerdict" ADD CONSTRAINT "ConversationProofVerdict_conversation_fkey"
  FOREIGN KEY ("companyId", "conversationId") REFERENCES "Conversation"("companyId", "conversationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The numbered slot this verdict settled: one verdict per slot, and only a finished one.
ALTER TABLE "ConversationProofVerdict" ADD CONSTRAINT "ConversationProofVerdict_reservation_fkey"
  FOREIGN KEY ("companyId", "verificationId", "attemptNumber")
  REFERENCES "VerificationAttemptReservation"("companyId", "verificationId", "attemptNumber")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- A completion only exists for the verdict that granted it.
ALTER TABLE "ConversationProofCompletion" ADD CONSTRAINT "ConversationProofCompletion_verdict_fkey"
  FOREIGN KEY ("companyId", "verificationId", "submissionRef")
  REFERENCES "ConversationProofVerdict"("companyId", "verificationId", "submissionRef")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationProofCompletion" ADD CONSTRAINT "ConversationProofCompletion_conversation_fkey"
  FOREIGN KEY ("companyId", "conversationId") REFERENCES "Conversation"("companyId", "conversationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- A continuation only exists for its own completion, under that completion's exact `(C, M, H)`.
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_completion_fkey"
  FOREIGN KEY ("companyId", "conversationId", "clientMessageId", "challengeAlias")
  REFERENCES "ConversationProofCompletion"("companyId", "conversationId", "clientMessageId", "challengeAlias")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- A proof scope only exists for a proven Conversations case, its held turn and its own active
-- challenge.
--
-- Everything this trigger reads was committed before the scope is recorded: the case and its
-- immutable origin, the conversation and the turn that admitted `(C, M)`, and the active issuance
-- intent that bound the provider's acceptance for this exact challenge. The verification record may
-- be written in the same transaction as the scope, so it is checked at commit by the deferred
-- trigger below instead of here — the order of those two writes is the caller's.
--
-- The issuance comparison is what makes a scope impossible to invent: the tuple has to be the intent's
-- own `(C, M, H, case, issue key)`, the attempt ceiling may not exceed the ceiling the issuance
-- committed and the deadline may not be later than the issuance deadline. A caller therefore cannot
-- register a challenge it was not given, cannot widen one, and cannot extend one.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationProofScope_require_api_origin"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  api_origin boolean;
  held_turn boolean;
  issued_challenge boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "CaseOriginRecord" o
    WHERE o."companyId" = NEW."companyId"
      AND o."caseId" = NEW."caseId"
      AND o."origin" = 'conversations_v1'::"CaseOriginKind"
      AND o."capability" = 'read_and_handoff'::"CaseCapability"
      AND o."classification" = 'proven'::"CaseOriginClassification"
  ) INTO api_origin;

  IF NOT api_origin THEN
    RAISE EXCEPTION 'a proof scope only exists on a proven Conversations case'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM "ConversationTurn" t
    JOIN "ConversationReceipt" r
      ON r."conversationId" = t."conversationId"
     AND r."clientMessageId" = t."clientMessageId"
    WHERE t."companyId" = NEW."companyId"
      AND t."conversationId" = NEW."conversationId"
      AND t."clientMessageId" = NEW."clientMessageId"
      AND r."state" = 'accepted'
  ) INTO held_turn;

  IF NOT held_turn THEN
    RAISE EXCEPTION 'a proof scope binds the held turn and admitted receipt it belongs to'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM "ConversationIssuanceIntent" i
    WHERE i."companyId" = NEW."companyId"
      AND i."verificationId" = NEW."verificationId"
      AND i."conversationId" = NEW."conversationId"
      AND i."clientMessageId" = NEW."clientMessageId"
      AND i."caseId" = NEW."caseId"
      AND i."challengeAlias" = NEW."challengeAlias"
      AND i."issueKey" = NEW."issueKey"
      AND i."state" = 'active'::"ConversationIssuanceState"
      AND i."activatedAt" IS NOT NULL
      AND NEW."attemptLimit" <= i."attemptLimit"
      AND NEW."expiresAt" <= i."expiresAt"
  ) INTO issued_challenge;

  IF NOT issued_challenge THEN
    RAISE EXCEPTION 'a proof scope records the active challenge of its own issuance, within its bounds'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationProofScope_require_api_origin"
  BEFORE INSERT ON "ConversationProofScope"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofScope_require_api_origin"();

-- ---------------------------------------------------------------------------
-- The scope names the challenge of its own case.
--
-- Checked at commit, because the verification record of a newly activated challenge is written in
-- the same transaction as its scope and the order of the two writes is the caller's, not this
-- migration's. A scope whose record names another case, or no record at all, never commits.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationProofScope_require_own_challenge"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  own_challenge boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "VerificationRecord" v
    WHERE v."companyId" = NEW."companyId"
      AND v."verificationId" = NEW."verificationId"
      AND v."caseId" = NEW."caseId"
  ) INTO own_challenge;

  IF NOT own_challenge THEN
    RAISE EXCEPTION 'a proof scope names the challenge of its own case'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "ConversationProofScope_own_challenge"
  AFTER INSERT ON "ConversationProofScope"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofScope_require_own_challenge"();

-- ---------------------------------------------------------------------------
-- A verdict settles one exact, finished slot of its own scope, inside that scope's own bounds.
--
-- The reservation has to be this challenge's numbered slot, already out of `pending`, held for
-- exactly this submission, and the verdict's `(C, M, H)` has to be the scope's. The effective
-- ceiling and deadline are bounded by the originals the scope recorded, so a settlement can tighten
-- what the issuance committed but never widen it — a caller cannot grant a later deadline or an
-- extra attempt by settling with its own numbers.
--
-- The typed verdict also has to be the one the slot and the challenge reached: `verified` only on a
-- slot that matched a challenge this company recorded as succeeded for exactly this submission,
-- `mismatched`/`locked` only on a slot that did not match, and `expired`/`unknown` only on a slot
-- retired without an answer. A verdict therefore cannot claim a grant the challenge never made, or
-- describe a slot as something it is not.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationProofVerdict_require_settled_slot"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  settled_slot boolean;
  consistent_verdict boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "VerificationAttemptReservation" r
    JOIN "ConversationProofScope" s
      ON s."companyId" = r."companyId"
     AND s."verificationId" = r."verificationId"
    WHERE r."companyId" = NEW."companyId"
      AND r."verificationId" = NEW."verificationId"
      AND r."attemptNumber" = NEW."attemptNumber"
      AND r."reservationId" = NEW."reservationId"
      AND r."submissionRef" = NEW."submissionRef"
      AND r."outcome" <> 'pending'::"VerificationAttemptOutcome"
      AND s."conversationId" = NEW."conversationId"
      AND s."clientMessageId" = NEW."clientMessageId"
      AND s."challengeAlias" = NEW."challengeAlias"
      AND NEW."effectiveLimit" <= s."attemptLimit"
      AND NEW."effectiveExpiresAt" <= s."expiresAt"
  ) INTO settled_slot;

  IF NOT settled_slot THEN
    RAISE EXCEPTION 'a verdict settles one finished slot of its own API challenge, within the scope''s bounds'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM "VerificationAttemptReservation" r
    JOIN "VerificationRecord" v
      ON v."companyId" = r."companyId"
     AND v."verificationId" = r."verificationId"
    WHERE r."companyId" = NEW."companyId"
      AND r."verificationId" = NEW."verificationId"
      AND r."reservationId" = NEW."reservationId"
      AND r."attemptNumber" = NEW."attemptNumber"
      AND CASE NEW."result"
            WHEN 'verified'::"ConversationProofResult" THEN
              r."outcome" = 'matched'::"VerificationAttemptOutcome"
              AND v."status" = 'succeeded'::"VerificationStatus"
              AND v."successfulSubmissionRef" = NEW."submissionRef"
              AND v."completedAt" = NEW."settledAt"
            WHEN 'mismatched'::"ConversationProofResult" THEN
              r."outcome" = 'mismatched'::"VerificationAttemptOutcome"
            WHEN 'locked'::"ConversationProofResult" THEN
              r."outcome" = 'mismatched'::"VerificationAttemptOutcome"
            ELSE
              r."outcome" = 'unknown'::"VerificationAttemptOutcome"
          END
  ) INTO consistent_verdict;

  IF NOT consistent_verdict THEN
    RAISE EXCEPTION 'a verdict records the result its slot and challenge actually reached'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationProofVerdict_require_settled_slot"
  BEFORE INSERT ON "ConversationProofVerdict"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofVerdict_require_settled_slot"();

-- ---------------------------------------------------------------------------
-- A completion only exists for the verified verdict it names, under the same tuple and instant.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationProofCompletion_require_verified"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  verified boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "ConversationProofVerdict" v
    WHERE v."companyId" = NEW."companyId"
      AND v."verificationId" = NEW."verificationId"
      AND v."submissionRef" = NEW."submissionRef"
      AND v."result" = 'verified'::"ConversationProofResult"
      AND v."conversationId" = NEW."conversationId"
      AND v."clientMessageId" = NEW."clientMessageId"
      AND v."challengeAlias" = NEW."challengeAlias"
      AND v."reservationId" = NEW."reservationId"
      AND v."attemptNumber" = NEW."attemptNumber"
      AND v."settledAt" = NEW."grantedAt"
  ) INTO verified;

  IF NOT verified THEN
    RAISE EXCEPTION 'a proof completion records the grant of one verified verdict'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationProofCompletion_require_verified"
  BEFORE INSERT ON "ConversationProofCompletion"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofCompletion_require_verified"();

-- ---------------------------------------------------------------------------
-- Rows are never rewritten and never removed.
--
-- The row triggers below are what make a settled slot, a grant and a queued continuation immutable:
-- no update and no delete of a committed row is possible. A disposable-database reset is not a row
-- mutation and stays available to the operator — `TRUNCATE "Company" CASCADE`, the reset the
-- repository harness performs, reaches these tables through their foreign keys — so no TRUNCATE
-- guard is added here. Nothing in a running composition ever truncates them.
-- ---------------------------------------------------------------------------
-- The scope is written once: it keeps the identities, target, bounds and instant it was recorded
-- with, and it is never deleted.
CREATE FUNCTION "ConversationProofScope_write_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a proof scope is written once and never rewritten or removed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationProofScope_write_once"
  BEFORE UPDATE OR DELETE ON "ConversationProofScope"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofScope_write_once"();

-- A verdict is append-only: a settled slot and a settled submission are never re-decided.
CREATE FUNCTION "ConversationProofVerdict_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a proof verdict is appended and never rewritten or removed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationProofVerdict_append_only"
  BEFORE UPDATE OR DELETE ON "ConversationProofVerdict"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofVerdict_append_only"();

-- ---------------------------------------------------------------------------
-- A completion moves once, from `outstanding` to exactly one terminal state, and keeps every fact
-- that granted it.
--
-- The tuple, the slot and the grant instant are what the success audit is derived from, so they are
-- compared with `IS DISTINCT FROM` and refused if they move. A no-op update matches neither
-- terminal move and is refused, so neither state can be reached twice, and the row is never deleted.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationProofCompletion_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a proof completion is retained, never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
    OR NEW."verificationId" IS DISTINCT FROM OLD."verificationId"
    OR NEW."submissionRef" IS DISTINCT FROM OLD."submissionRef"
    OR NEW."conversationId" IS DISTINCT FROM OLD."conversationId"
    OR NEW."clientMessageId" IS DISTINCT FROM OLD."clientMessageId"
    OR NEW."challengeAlias" IS DISTINCT FROM OLD."challengeAlias"
    OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
    OR NEW."reservationId" IS DISTINCT FROM OLD."reservationId"
    OR NEW."attemptNumber" IS DISTINCT FROM OLD."attemptNumber"
    OR NEW."grantedAt" IS DISTINCT FROM OLD."grantedAt"
  THEN
    RAISE EXCEPTION 'a proof completion keeps every fact it was granted with'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NOT (
    (
      OLD."state" = 'outstanding'
      AND NEW."state" = 'completed'
      AND NEW."completedAt" IS NOT NULL
    )
    OR (
      OLD."state" = 'outstanding'
      AND NEW."state" = 'retired'
      AND NEW."completedAt" IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'a proof completion only moves outstanding -> completed or retired, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationProofCompletion_guard"
  BEFORE UPDATE OR DELETE ON "ConversationProofCompletion"
  FOR EACH ROW EXECUTE FUNCTION "ConversationProofCompletion_guard"();

-- ---------------------------------------------------------------------------
-- A continuation is queued once and retired once, and keeps the tuple it was queued under.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationContinuation_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a queued continuation is retained, never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
    OR NEW."conversationId" IS DISTINCT FROM OLD."conversationId"
    OR NEW."clientMessageId" IS DISTINCT FROM OLD."clientMessageId"
    OR NEW."challengeAlias" IS DISTINCT FROM OLD."challengeAlias"
    OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
    OR NEW."queuedAt" IS DISTINCT FROM OLD."queuedAt"
  THEN
    RAISE EXCEPTION 'a queued continuation keeps the tuple it was queued under'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NOT (OLD."state" = 'queued' AND NEW."state" = 'retired' AND NEW."retiredAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'a continuation only moves queued -> retired, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationProofContinuation_guard"
  BEFORE UPDATE OR DELETE ON "ConversationContinuation"
  FOR EACH ROW EXECUTE FUNCTION "ConversationContinuation_guard"();
