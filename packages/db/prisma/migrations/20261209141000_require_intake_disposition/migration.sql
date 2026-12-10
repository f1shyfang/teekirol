-- Bind the intake disposition to the columns that record it.
--
-- `20261209140000_add_guard_intake_disposition` appends `intakeStatus`, `completedAt` and
-- `completionToken` to one sanitized checkpoint. Nothing in the column definitions ties the
-- three together: a writer holding only INSERT or UPDATE could store `completed` with no
-- completion instant and no completion token, or a still-`pending` intake that already carries
-- a completion — and a reader that trusts either side would either resume work that is
-- finished or answer a retry with an outcome that was never recorded.
--
-- This is a separate forward migration rather than an edit to that one. The enum type it
-- compares against is created by the earlier migration, so a value written here is an existing
-- label of a committed type; PostgreSQL refuses to use a value of an enum created in the same
-- transaction (55P04), which is why the two steps are split.
--
-- The constraint is a plain CHECK over columns of the same row: it needs no function, appends
-- no column and rewrites no document. Existing rows are consistent by construction, because the
-- disposition and its evidence are written by one conditional transition, so the constraint
-- validates immediately without a NOT VALID window.

ALTER TABLE "GuardInboxCheckpoint"
  ADD CONSTRAINT "GuardInboxCheckpoint_intake_disposition_consistent"
  CHECK (
    (
      "intakeStatus" = 'completed'
      AND "completedAt" IS NOT NULL
      AND "completionToken" IS NOT NULL
    )
    OR (
      "intakeStatus" = 'pending'
      AND "completedAt" IS NULL
      AND "completionToken" IS NULL
    )
  );
