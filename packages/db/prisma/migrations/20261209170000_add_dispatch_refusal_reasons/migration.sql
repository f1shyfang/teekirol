-- Additive reason codes for a dispatch the business gate refused.
--
-- The ledger already records what the platform guard decided about an effect claim. A refusal
-- that comes from the business gate — a policy denial, a missing approval, a moved policy
-- version, a connector that now offers weaker guarantees, or the immutable booking ceiling —
-- needs its own bounded code too, so a refused dispatch is readable afterwards without free
-- text, a provider message or a business explanation. Each value below is appended, never
-- reordered, so every row written before this migration keeps its meaning.
--
-- `ALTER TYPE ... ADD VALUE` is inherited by the existing array columns on
-- "GuardDecisionRecord", so no table or row is rewritten and the earlier guard migrations are
-- left exactly as they were applied. No statement here *uses* a new value: PostgreSQL refuses
-- to use a value in the transaction that added it, so a CHECK or an INSERT naming one would
-- fail. The codes are used by the application, after this migration has committed.

ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_policy_denied';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_approval_missing';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_scope_mismatch';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_ownership_handoff';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_verification_expired';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_confirmation_stale';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_terminal_operation';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_reconciliation_required';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_policy_superseded';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_policy_unavailable';
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'dispatch_connector_weakened';
