-- Fenced intake disposition for one sanitized guard checkpoint.
--
-- Additive only: no column is rewritten, no earlier migration is edited, and every existing
-- checkpoint keeps the document it already holds. A checkpoint written before this migration
-- becomes `pending`, which is exactly what it was: admitted content with no recorded downstream
-- completion. The completion columns stay null until one attempt records that the work the
-- checkpoint authorised is durably finished.
--
-- Why the checkpoint and not only the decision ledger: the ledger says the content was
-- admitted. It cannot say whether the work that admission authorised finished, because the
-- ledger is insert-only and its scope is the logical request, not the delivery. The intake
-- disposition is the one mutable state that lets an ordinary retry after a restart — or after a
-- downstream exception — open the already sanitized checkpoint and finish only what is pending.
--
-- The transition is fenced by the existing unique key (company, channel, delivery ref): one
-- conditional update takes `pending` to `completed`, so two attempts racing to finish the same
-- delivery produce exactly one completion. A completed intake is never returned to pending, so
-- a retry cannot re-run work whose outcome is already recorded.
--
-- `completionToken` is a keyed digest of the stable downstream reference that finished the
-- work. The reference itself is not stored, so no message, case or provider identifier becomes
-- a column here.

-- New enum: appended, never reordered.
CREATE TYPE "GuardIntakeStatus" AS ENUM ('pending', 'completed');

ALTER TABLE "GuardInboxCheckpoint"
  ADD COLUMN "intakeStatus" "GuardIntakeStatus" NOT NULL DEFAULT 'pending',
  ADD COLUMN "completedAt" TIMESTAMPTZ(3),
  ADD COLUMN "completionToken" VARCHAR(80);
