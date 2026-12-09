-- Reserve a numbered proof-check slot before the provider is asked anything.
--
-- Additive only: no existing table, column, index, constraint or row is rewritten. The
-- previous attempt counter keeps its meaning — `VerificationRecord."attemptsUsed"` is still the
-- number of slots spent — and a row written before this migration simply has no reservations.
--
-- Why a separate table: the slot has to be spent durably *before* provider I/O, and the spend
-- has to survive a crash between the call and its result. A reservation therefore exists for
-- every attempt, is immutable once it carries an outcome, and is unique per numbered slot, so a
-- retried or concurrent finish cannot spend one slot twice or advance the verification twice.
--
-- The row is proof-free by construction: there is no column for the response, the challenge
-- handle, the provider payload or a hash of any of them. Everything stored is a number, an
-- instant or an enumerated outcome.

-- CreateEnum
CREATE TYPE "VerificationAttemptOutcome" AS ENUM ('pending', 'matched', 'mismatched', 'unknown');

-- CreateTable
CREATE TABLE "VerificationAttemptReservation" (
    "reservationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "verificationId" UUID NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "reservedAt" TIMESTAMPTZ(3) NOT NULL,
    "effectiveLimit" INTEGER NOT NULL,
    "effectiveExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "outcome" "VerificationAttemptOutcome" NOT NULL DEFAULT 'pending',
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "VerificationAttemptReservation_pkey" PRIMARY KEY ("reservationId")
);

-- CreateIndex
CREATE UNIQUE INDEX "VerificationAttemptReservation_companyId_verificationId_attemptNumber_key"
  ON "VerificationAttemptReservation"("companyId", "verificationId", "attemptNumber");

-- CreateIndex
CREATE INDEX "VerificationAttemptReservation_companyId_verificationId_outcome_idx"
  ON "VerificationAttemptReservation"("companyId", "verificationId", "outcome");

-- CreateIndex
CREATE INDEX "VerificationAttemptReservation_companyId_outcome_reservedAt_idx"
  ON "VerificationAttemptReservation"("companyId", "outcome", "reservedAt");

-- AddForeignKey: the tenant owns the reservation.
ALTER TABLE "VerificationAttemptReservation"
  ADD CONSTRAINT "VerificationAttemptReservation_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey: the composite key keeps a reservation inside the verification's own tenant.
ALTER TABLE "VerificationAttemptReservation"
  ADD CONSTRAINT "VerificationAttemptReservation_companyId_verificationId_fkey"
  FOREIGN KEY ("companyId", "verificationId")
  REFERENCES "VerificationRecord"("companyId", "verificationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ------------------------------------------------------------ typed slot evidence
--
-- The attempt ceiling is the code constant (three submissions per issued challenge). A row that
-- claims a fourth slot, a slot number above the limit it recorded, a non-positive number, or a
-- crafted timestamp is refused by the database, not only by the writer.

ALTER TABLE "VerificationAttemptReservation"
  ADD CONSTRAINT "VerificationAttempt_number_positive" CHECK ("attemptNumber" >= 1),
  ADD CONSTRAINT "VerificationAttempt_limit_ceiling" CHECK ("effectiveLimit" BETWEEN 1 AND 3),
  ADD CONSTRAINT "VerificationAttempt_number_within_limit" CHECK ("attemptNumber" <= "effectiveLimit"),
  -- A slot is only taken while the challenge is live: the opening instant must precede the
  -- effective expiry recorded with it.
  ADD CONSTRAINT "VerificationAttempt_reserved_before_expiry" CHECK ("reservedAt" < "effectiveExpiresAt"),
  -- `pending` means "the provider may hold this slot"; a typed outcome always carries its
  -- instant, and only a pending reservation may omit it.
  ADD CONSTRAINT "VerificationAttempt_outcome_typed" CHECK (
    ("outcome" = 'pending' AND "completedAt" IS NULL)
    OR ("outcome" <> 'pending' AND "completedAt" IS NOT NULL)
  );

-- A reservation may only move forward: `pending` to exactly one outcome. The conditional update
-- in the repository is the primary guard; this trigger makes a stray writer fail too, so a late
-- provider result cannot rewrite a slot that already has an answer.
CREATE OR REPLACE FUNCTION "teekirol_verification_reservation_is_terminal"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."outcome" <> 'pending' THEN
    RAISE EXCEPTION 'a completed verification reservation is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."attemptNumber" <> OLD."attemptNumber"
     OR NEW."companyId" <> OLD."companyId"
     OR NEW."verificationId" <> OLD."verificationId"
     OR NEW."reservedAt" <> OLD."reservedAt"
     OR NEW."effectiveLimit" <> OLD."effectiveLimit"
     OR NEW."effectiveExpiresAt" <> OLD."effectiveExpiresAt" THEN
    RAISE EXCEPTION 'a verification reservation keeps its slot and its limits'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "VerificationAttemptReservation_terminal"
  BEFORE UPDATE ON "VerificationAttemptReservation"
  FOR EACH ROW EXECUTE FUNCTION "teekirol_verification_reservation_is_terminal"();

-- A reservation is evidence of a spent slot; it is never deleted while its verification exists.
CREATE OR REPLACE FUNCTION "teekirol_verification_reservation_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a verification reservation is never deleted'
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "VerificationAttemptReservation_no_delete"
  BEFORE DELETE ON "VerificationAttemptReservation"
  FOR EACH ROW EXECUTE FUNCTION "teekirol_verification_reservation_no_delete"();
