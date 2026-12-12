-- The terminal `completed` state of one held continuation.
--
-- Additive and forward-only, after 20261215210000_add_conversation_message_visibility. One enum value
-- is added, one nullable timestamp is added, and the two existing definitions that would otherwise
-- forbid the new state are restated so that it is reachable at all:
--
--   * `ConversationContinuation_state_shape` was created with the two cases this release is the first
--     to outgrow (`queued` with no instant, `retired` with its own). It is dropped and re-added with
--     the same two cases, unchanged in meaning, plus the one new case. Every row that satisfied the
--     old constraint still satisfies the new one, so nothing is backfilled and no existing row is
--     refused by the new definition;
--   * `ConversationContinuation_guard` allowed exactly `queued -> retired`. Its function body is
--     replaced (the trigger keeps pointing at the same function) with the same tuple immutability, the
--     same refusal to delete, the same `queued -> retired` admission and one more: `queued ->
--     completed`. Both terminal states stay terminal: a row that is already `retired` or `completed`
--     can never move again, and neither terminal instant may ever be rewritten or cleared.
--
-- What the database enforces here, so that no service can be written to skip it:
--   * `completed` is a second terminal state next to `retired`. `retired` means the continuation was
--     given up without running, `completed` that the held turn's final reply was published under it.
--     The row's own `state` is the only place that distinction is written, so a report can tell a
--     turn that was answered from one that was withheld without reading the transcript;
--   * each terminal state carries exactly its own instant and never the other's: a row cannot claim it
--     finished without saying when, cannot carry a finish instant it did not reach, and cannot carry
--     both instants at once;
--   * `retiredAt` keeps its own pairing with `retired`, and `completedAt` gets the same
--     "not before the queue" bound `retiredAt` already has.
--
-- Existing rows already satisfy every constraint below: every stored row is `queued` with no instant,
-- or `retired` with its own `retiredAt`. Nothing is backfilled, because a continuation that ran before
-- this release does not exist: this release is what publishes a held turn's final reply.

-- AlterEnum
ALTER TYPE "ConversationContinuationState" ADD VALUE IF NOT EXISTS 'completed';

-- AlterTable
ALTER TABLE "ConversationContinuation" ADD COLUMN "completedAt" TIMESTAMPTZ(3);

-- The state is read as text, so this file never has to name the enum value it added earlier in the
-- same migration transaction.
--
-- The two cases the previous definition held are restated verbatim (`queued` with neither instant,
-- `retired` with `retiredAt` and no `completedAt`); the third is the one this release adds. Any row
-- that satisfied the old check satisfied the first two cases and still does.
ALTER TABLE "ConversationContinuation" DROP CONSTRAINT "ConversationContinuation_state_shape";
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_state_shape" CHECK (
  ("state"::text = 'queued' AND "retiredAt" IS NULL AND "completedAt" IS NULL)
  OR ("state"::text = 'retired' AND "retiredAt" IS NOT NULL AND "completedAt" IS NULL)
  OR ("state"::text = 'completed' AND "completedAt" IS NOT NULL AND "retiredAt" IS NULL)
);

-- The same bound `retiredAt` already has, for the new instant: a turn cannot finish before it was
-- queued.
ALTER TABLE "ConversationContinuation" ADD CONSTRAINT "ConversationContinuation_completed_after_queue" CHECK (
  "completedAt" IS NULL OR "completedAt" >= "queuedAt"
);

-- The guard this table was created with admitted exactly `queued -> retired`. It is replaced, not
-- dropped: `CREATE OR REPLACE FUNCTION` keeps the existing trigger bound to it, so no window exists in
-- which a continuation row has no guard at all. Every rule the old body enforced is restated:
--
--   * a queued continuation is retained, never deleted;
--   * it keeps the exact tuple it was queued under, `queuedAt` included;
--   * it moves once, from `queued`, to one of its two terminal states, carrying that state's own
--     instant and not the other's. `retired -> completed`, `completed -> retired`, a repeated
--     transition and any transition out of a terminal state are all refused, so a terminal row is
--     immutable.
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

  IF NOT (
    (
      OLD."state" = 'queued'
      AND NEW."state" = 'retired'
      AND NEW."retiredAt" IS NOT NULL
      AND NEW."completedAt" IS NULL
    )
    OR (
      OLD."state" = 'queued'
      AND NEW."state" = 'completed'
      AND NEW."completedAt" IS NOT NULL
      AND NEW."retiredAt" IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'a continuation only moves queued -> retired or queued -> completed, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;
