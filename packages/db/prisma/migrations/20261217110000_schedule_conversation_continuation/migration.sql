-- The persisted due schedule of one queued held continuation.
--
-- Additive and forward-only, after 20261217100000_add_conversation_http_budget. Three columns are
-- added to `ConversationContinuation`, the guard that already protected it is replaced so the schedule
-- is the one new thing it admits, and the due index is widened from the queue instant to the schedule.
-- Nothing is dropped, no row is deleted and no existing value is rewritten except the one new one:
--
--   * `dueAt` — the instant this row may next be attempted. It is the queue instant while the row has
--     never paused, later while a bounded backoff holds it, and `NULL` once the row is terminal. The
--     due pass reads `state = 'queued' AND dueAt <= <the pass's own instant>`, so paused work leaves
--     the page until it is due again and the rows behind it are reached;
--   * `attemptCount` — how many paused attempts produced that instant. The service derives the next
--     due instant from it with a capped backoff, so no pass can extend a row's schedule without
--     writing the count it derived it from, and no row can be postponed for longer than the cap;
--   * `scheduleVersion` — the compare-and-set token of the schedule itself. Every scheduling write of a
--     queued row advances it by exactly one, which the guard below refuses to let anything skip. A
--     worker that read an older generation writes nothing, and an explicit authorized rebind resets
--     the row (immediately due, count back to zero) by advancing the same generation — so the paused
--     work it replaced can never postpone the work it just reauthorized.
--
-- The backfill is the one pass this release makes over existing rows: every queued continuation was
-- queued at an instant that is exactly when it was first due, so `dueAt` is that instant and the
-- generation starts where it stood. A `retired` or `completed` continuation is not touched at all —
-- its due instant stays `NULL`, which is the terminal shape the new check demands — and the backfill is
-- admitted by the replaced guard through the one case that names it (`OLD."dueAt" IS NULL`, unchanged
-- generation).
--
-- What the database enforces here, so that no service can be written to skip it:
--   * a queued continuation always has a due instant and never a terminal one, and a terminal
--     continuation never has a due instant. The schedule cannot be re-opened by rewriting a row that
--     already ended;
--   * a continuation is never due before it was queued, and neither count nor generation is negative;
--   * a schedule only moves forward by one generation per write, and a terminal move clears the due
--     instant in the same statement that stamps its own: `queued` is the only state that carries a
--     schedule at all.

-- AlterTable
ALTER TABLE "ConversationContinuation" ADD COLUMN "dueAt" TIMESTAMPTZ(3);
ALTER TABLE "ConversationContinuation" ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ConversationContinuation" ADD COLUMN "scheduleVersion" INTEGER NOT NULL DEFAULT 0;

-- The guard this table was most recently given admitted `queued -> retired` and `queued -> completed`.
-- It is replaced, not dropped: `CREATE OR REPLACE FUNCTION` keeps the existing trigger bound to it, so
-- no window exists in which a continuation row has no guard at all. Every rule the old body enforced is
-- restated, and one admission is added:
--
--   * a continuation is retained, never deleted;
--   * it keeps the exact tuple it was queued under, `queuedAt` included;
--   * a queued row may be *re-scheduled* — `queued -> queued` — which is the new case. It has to keep
--     carrying its due instant and no terminal instant, and it has to name the next generation exactly:
--     one more than the one it stood at. The single exception is the pre-scheduling row this release
--     backfills, which has no due instant yet; it takes one and keeps its generation;
--   * it still moves once, from `queued`, to one of its two terminal states, carrying that state's own
--     instant and not the other's, and clearing the due instant it can no longer be attempted at.
--     `retired -> completed`, `completed -> retired`, a repeated transition and any transition out of a
--     terminal state are all refused, so a terminal row is immutable.
CREATE OR REPLACE FUNCTION "ConversationContinuation_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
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

  IF OLD."state" = 'queued' AND NEW."state" = 'queued' THEN
    IF NEW."retiredAt" IS NOT NULL OR NEW."completedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a queued continuation carries no terminal instant'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."dueAt" IS NULL THEN
      RAISE EXCEPTION 'a queued continuation always has a due instant'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."dueAt" IS NULL THEN
      -- The one backfill of a row queued before this release: it takes its first due instant and does
      -- not move the generation, because nothing has scheduled it yet.
      IF NEW."scheduleVersion" <> OLD."scheduleVersion" THEN
        RAISE EXCEPTION 'the first due instant of a queued continuation moves no scheduling generation'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSE
      IF NEW."scheduleVersion" <> OLD."scheduleVersion" + 1 THEN
        RAISE EXCEPTION 'a scheduling update advances the scheduling generation by exactly one'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."state" = 'queued'
    AND NEW."state" = 'retired'
    AND NEW."retiredAt" IS NOT NULL
    AND NEW."completedAt" IS NULL
    AND NEW."dueAt" IS NULL
  THEN
    RETURN NEW;
  END IF;

  IF OLD."state" = 'queued'
    AND NEW."state" = 'completed'
    AND NEW."completedAt" IS NOT NULL
    AND NEW."retiredAt" IS NULL
    AND NEW."dueAt" IS NULL
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'a continuation only moves queued -> retired or queued -> completed, once'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- The backfill: a queued continuation was first due at the instant it was queued, and its generation is
-- the one it already stood at. A terminal continuation keeps `NULL` and is not touched, so this is the
-- only statement that ever reads the rows an earlier release wrote.
UPDATE "ConversationContinuation"
SET "dueAt" = "queuedAt"
WHERE "state" = 'queued' AND "dueAt" IS NULL;

-- A schedule exists exactly while the work can run.
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_due_shape" CHECK (
  ("state"::text = 'queued' AND "dueAt" IS NOT NULL)
  OR ("state"::text <> 'queued' AND "dueAt" IS NULL)
);

-- Nothing is due before it was queued.
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_due_after_queue" CHECK (
  "dueAt" IS NULL OR "dueAt" >= "queuedAt"
);

-- The bounded schedule: a count and a generation are never negative.
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_attempt_count_nonnegative" CHECK (
  "attemptCount" >= 0
);
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_schedule_version_nonnegative" CHECK (
  "scheduleVersion" >= 0
);

-- The due path is now the schedule, not the queue instant: the pass reads one tenant's queued rows by
-- due instant and needs a deterministic order inside one instant, so the row's own identity closes the
-- key. The old index is replaced rather than kept: no reader selects by `queuedAt` any more.
DROP INDEX "ConversationContinuation_due_idx";
CREATE INDEX "ConversationContinuation_due_idx"
  ON "ConversationContinuation"(
    "companyId", "state", "dueAt", "conversationId", "clientMessageId", "challengeAlias");
