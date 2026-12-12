-- The owned Conversations API answers a valid new message that arrives while the conversation's
-- single unresolved turn is occupied with an audited `409 turn_pending`. The audit is a bounded
-- guard decision, so its reason has to exist in the shared vocabulary; reusing an unrelated code
-- (a replay conflict, a challenge slot or a dispatch refusal) would say something false about why
-- nothing was admitted. `ALTER TYPE ... ADD VALUE` is inherited by the existing array columns, so
-- no table rewrite is needed and the earlier guard migrations stay untouched.
ALTER TYPE "GuardReasonCode" ADD VALUE IF NOT EXISTS 'turn_pending' AFTER 'replay_conflict';
