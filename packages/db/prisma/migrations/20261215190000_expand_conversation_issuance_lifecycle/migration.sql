-- The vocabulary the Conversations issuance lifecycle needs, and nothing else.
--
-- This file is deliberately its own migration. PostgreSQL will not use an enum value in the
-- transaction that added it, so the members below are committed here and the lifecycle migration
-- that reads and writes them (20261215191000_advance_conversation_issuance_lifecycle) is the next
-- file. Both are additive: no existing member is renamed, reordered or removed, so every stored
-- `prepared` row, every existing audit kind and every reader that only knows the old members keep
-- working.
--
-- `ConversationIssuanceState` gains the stages and terminal outcomes of the approved specification's
-- `prepared -> contacting -> active` lifecycle:
--   * `contacting` — the one provider call has been claimed and may have happened;
--   * `active`     — the provider's acceptance is bound to this intent and the challenge is live;
--   * `expired`    — a terminal outcome: the deadline passed before the challenge became answerable;
--   * `unavailable`— a terminal outcome: the challenge is definitively not available.
--
-- `AuditEventKind` has no member for a turn whose challenge issuance ended terminally and whose hold
-- is released, so this adds the one honest name for it. The audit is bounded: it records that the
-- turn was withheld, not the reason, the binding or any content.

-- AlterEnum
ALTER TYPE "ConversationIssuanceState" ADD VALUE IF NOT EXISTS 'contacting';

-- AlterEnum
ALTER TYPE "ConversationIssuanceState" ADD VALUE IF NOT EXISTS 'active';

-- AlterEnum
ALTER TYPE "ConversationIssuanceState" ADD VALUE IF NOT EXISTS 'expired';

-- AlterEnum
ALTER TYPE "ConversationIssuanceState" ADD VALUE IF NOT EXISTS 'unavailable';

-- AlterEnum
ALTER TYPE "AuditEventKind" ADD VALUE IF NOT EXISTS 'verification_withheld';
