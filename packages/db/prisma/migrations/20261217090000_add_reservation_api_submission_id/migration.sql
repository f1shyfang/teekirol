-- Record the exact public submission identity `S` a counted slot was taken for.
--
-- Additive and forward-only: one nullable column, one check constraint, one unique index, and a
-- trigger redefinition that keeps the new value as immutable as the slot it belongs to. No earlier
-- migration is edited, no row is rewritten, and every reservation written before this migration keeps
-- its slot with a null binding. Null is the honest answer for those rows: the platform spent the slot
-- but stored no public identifier for it, so the read reports no hint rather than an inference.
--
-- The value is routing metadata and nothing else: the canonical lowercase UUIDv4 the caller addressed
-- its submission by, which it already holds and the platform already answers with. It is never the
-- offered answer, the challenge handle, the raw subject or a hash of any of them, so the column cannot
-- be used to recover or compare proof material. It is written by the API reservation only, in the same
-- statement that derives and writes `submissionRef` beside it, so the two identities of one slot can
-- never disagree; a reader that reports the public value re-derives the stored reference from it and
-- reports nothing when the pair does not agree.
ALTER TABLE "VerificationAttemptReservation" ADD COLUMN "apiSubmissionId" UUID;

-- The public `S` this release may store is exactly the canonical lowercase UUIDv4 the contract names.
-- Anything else — a longer opaque reference, a percent-encoded form, an upper-cased spelling — is not a
-- public identifier and is stored as no binding at all, so a reader never has to normalise one.
ALTER TABLE "VerificationAttemptReservation" ADD CONSTRAINT "VerificationAttemptReservation_apiSubmissionId_canonical"
  CHECK (
    "apiSubmissionId" IS NULL
    OR "apiSubmissionId"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  );

-- One public `S` names one slot of one verification, however often, or however concurrently, it is
-- presented. Postgres treats nulls as distinct, so the legacy and pre-upgrade rows above conflict with
-- nothing. The index name is short on purpose: PostgreSQL truncates an identifier past 63 bytes to a
-- column-order-dependent string while Prisma truncates its own generated name differently, so a long
-- generated name would be reported as drift between the schema and this migration. The name below is
-- written identically in `schema.prisma` and here.
CREATE UNIQUE INDEX "VerificationReservation_scope_api_submission_key"
  ON "VerificationAttemptReservation"("companyId", "verificationId", "apiSubmissionId");

-- The binding is part of the slot's identity, so it may not be rewritten either: a completed slot is
-- already immutable, and a pending one only ever moves forward with the same number, limits, instants
-- and submission identities.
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
     OR NEW."submissionRef" IS DISTINCT FROM OLD."submissionRef"
     OR NEW."apiSubmissionId" IS DISTINCT FROM OLD."apiSubmissionId" THEN
    RAISE EXCEPTION 'a verification reservation keeps its slot and its limits'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
