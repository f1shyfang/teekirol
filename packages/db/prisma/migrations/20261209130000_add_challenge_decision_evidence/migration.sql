-- Append-only typed evidence for one numbered challenge slot.
--
-- Additive only: no column, index or row is rewritten, and the earlier migrations are left
-- exactly as they were applied. A reservation row written before this migration simply has no
-- reserve decision beside it; its result evidence is still appended once, without a previous
-- decision link, so recovery of an old or unknown slot is unambiguous.
--
-- Why the ledger rather than only the reservation row: the reservation row is a small mutable
-- state (`pending` to one typed outcome). Reading it alone cannot show when the slot was taken,
-- which revision was in force, or that a submission was refused before a slot existed. The
-- three stages below record exactly that, in the same transaction that takes or settles the
-- slot, and the ledger's existing unique scope — company, logical request, stage, evaluation
-- sequence — already gives one decision per numbered slot because the logical request is the
-- opaque verification id and the sequence is the slot number.
--
-- New enum values are appended, never reordered: an existing row keeps its meaning.

ALTER TYPE "GuardStage" ADD VALUE IF NOT EXISTS 'verification_reserve';
ALTER TYPE "GuardStage" ADD VALUE IF NOT EXISTS 'verification_settle';
ALTER TYPE "GuardStage" ADD VALUE IF NOT EXISTS 'verification_refuse';

ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'challenge_reserved';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'challenge_mismatched';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'challenge_unknown';
