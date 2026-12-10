-- Bind one proof-check slot to the opaque submission it was taken for.
--
-- Additive and forward-only: one nullable column, one unique index, and a trigger redefinition
-- that keeps the new value as immutable as the slot it belongs to. No earlier migration is
-- edited, no row is rewritten, and every reservation written before this migration keeps its
-- slot with a null reference. Null is the honest answer for those rows: the platform spent the
-- slot, but it did not record *which* submission spent it, so no repeat may claim that slot.
--
-- The value is an opaque, tenant- and challenge-scoped identity derived by the repository from
-- the tenant, the challenge and the submission reference the server accepted for that attempt.
-- It is never the offered answer, the challenge handle or a hash of either: the derivation is a
-- one-way guard id, so the column cannot be used to recover or compare proof material.
--
-- The unique index is what makes one submission one slot durable rather than merely intended: a
-- retried, duplicated or concurrent presentation of the same reference cannot take a second slot,
-- even from another process and even if the reservation lookup were bypassed. Postgres treats
-- nulls as distinct, so the legacy rows above do not conflict with each other or with new slots.
ALTER TABLE "VerificationAttemptReservation" ADD COLUMN "submissionRef" UUID;

-- The index name is short on purpose: PostgreSQL truncates an identifier past 63 bytes to a
-- column-order-dependent string, while Prisma truncates the generated name its own way, so a long
-- generated name would be reported as drift between the schema and this migration. The name below
-- is written identically in `schema.prisma` and here.
CREATE UNIQUE INDEX "VerificationReservation_scope_submission_key"
  ON "VerificationAttemptReservation"("companyId", "verificationId", "submissionRef");

-- The reference is the identity of the slot's submission, so it may not be rewritten either: a
-- completed slot is already immutable, and a pending one only ever moves forward with the same
-- number, limits, instants and submission.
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
     OR NEW."effectiveExpiresAt" <> OLD."effectiveExpiresAt"
     OR NEW."submissionRef" IS DISTINCT FROM OLD."submissionRef" THEN
    RAISE EXCEPTION 'a verification reservation keeps its slot and its limits'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
