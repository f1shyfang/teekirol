-- The submission a successful proof belongs to.
--
-- Additive and forward-only: one nullable column, no row rewritten, no earlier migration
-- edited, and every verification recorded before this migration keeps its row with a null
-- reference. Null is the honest answer for those rows: the platform knows the challenge
-- succeeded, but it did not record *which* submission it succeeded on, so no reader may treat
-- one as proved by any submission.
--
-- The value is an opaque, tenant- and challenge-scoped identity derived by the repository from
-- the tenant, the challenge and the explicit submission reference the server accepted for that
-- attempt. It is never the offered answer, the challenge handle or a raw client string: the
-- derivation is a one-way guard id, so the column cannot be used to recover or compare proof
-- material. It is written in the same conditional UPDATE that makes the challenge `succeeded`,
-- so a success and the submission it belongs to are one fact.
ALTER TABLE "VerificationRecord" ADD COLUMN "successfulSubmissionRef" UUID;

-- No index: the read is company- and challenge-scoped (`companyId`, `verificationId`), which
-- the existing unique key already covers. A second index on a mostly-null column would only
-- add write cost for a lookup that never needs it.
