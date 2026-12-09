-- Bound the audit JSON and bind the named references that are safe to bind.
--
-- Additive only, and applied after `harden_guard_contracts`: a database that has already run
-- that migration must reach this state without a rebuild.
--
-- Two holes are closed here.
--
-- 1. The typed audit checks were written as a disjunction of "this looks wrong" predicates. In
--    SQL a missing JSON key makes `element->>'piiClass'` NULL, and a NULL inside the OR chain
--    makes the whole predicate NULL — which `WHERE` treats as "not a match". An INSERT-only
--    writer could therefore store `[{}]` in `matchCounts`, or `{}` in `ruleUnit`, and the check
--    passed. The functions below invert the test: a row is flagged unless the required keys are
--    present with the required type, so absence is a violation rather than an unknown.
--
-- 2. `caseId` was the only reference bound to its tenant. The proposal, operation and decision
--    references are named by ids that always exist before the row that cites them, so they are
--    bound to a composite key as well. References that are written before their target exists
--    (`messageId` on an intake decision, which the message row follows) stay unbound and
--    nullable, exactly as the pre-case refusal does.

-- ------------------------------------------------------- typed decision evidence

CREATE OR REPLACE FUNCTION "teekirol_guard_match_counts_valid"(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN jsonb_typeof(value) IS DISTINCT FROM 'array' THEN false
    WHEN jsonb_array_length(value) > 8 THEN false
    ELSE NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(value) AS element
      WHERE (
          jsonb_typeof(element) = 'object'
          -- Both keys must be present: an absent key is a violation, never an unknown.
          AND (element ? 'piiClass')
          AND (element ? 'count')
          -- No extra keys: the shape is exactly the bounded count, nothing else.
          AND (element - 'piiClass' - 'count') = '{}'::jsonb
          AND jsonb_typeof(element->'piiClass') = 'string'
          AND jsonb_typeof(element->'count') = 'number'
          AND (element->>'piiClass') IN ('email', 'phone', 'postal_address', 'person_name')
          -- A string guard first, so the numeric cast can never see arbitrary text.
          AND (element->>'count') ~ '^[0-9]{1,7}$'
          AND (element->>'count')::numeric <= 1000
        ) IS NOT TRUE
    )
  END;
$$;

CREATE OR REPLACE FUNCTION "teekirol_guard_rule_unit_valid"(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN jsonb_typeof(value) IS DISTINCT FROM 'object' THEN false
    ELSE (
        (value ? 'unit')
        AND (value ? 'checked')
        AND (value ? 'ceiling')
        AND (value - 'unit' - 'checked' - 'ceiling') = '{}'::jsonb
        AND jsonb_typeof(value->'unit') = 'string'
        AND jsonb_typeof(value->'checked') = 'number'
        AND jsonb_typeof(value->'ceiling') = 'number'
        AND (value->>'unit') IN ('utf16_units', 'bytes', 'segments', 'minor_units', 'attempts', 'seconds')
        AND (value->>'checked') ~ '^[0-9]{1,7}$'
        AND (value->>'ceiling') ~ '^[0-9]{1,7}$'
        AND (value->>'checked')::numeric <= 1000000
        AND (value->>'ceiling')::numeric <= 1000000
      ) IS TRUE
  END;
$$;

ALTER TABLE "GuardDecisionRecord"
  DROP CONSTRAINT "GuardDecision_match_counts_typed";
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_match_counts_typed"
  CHECK ("teekirol_guard_match_counts_valid"("matchCounts") IS TRUE);

ALTER TABLE "GuardDecisionRecord"
  DROP CONSTRAINT "GuardDecision_rule_unit_typed";
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_rule_unit_typed"
  CHECK ("ruleUnit" IS NULL OR "teekirol_guard_rule_unit_valid"("ruleUnit") IS TRUE);

-- A JSON `null` is not a missing unit: only SQL NULL means "no bounded unit was recorded".
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_rule_unit_not_json_null"
  CHECK (jsonb_typeof("ruleUnit") IS DISTINCT FROM 'null');

-- ------------------------------------------------------- composite tenant links

-- The proposal and the operation both exist before the decision that cites them: an evaluation
-- follows a confirmed proposal, and an effect claim names the operation it is claiming. Binding
-- the pair makes a cross-tenant citation impossible for a writer that holds only INSERT.
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecisionRecord_company_proposal_fkey"
  FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecisionRecord_company_operation_fkey"
  FOREIGN KEY ("companyId", "operationId") REFERENCES "Operation"("companyId", "operationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- A quote binding is recorded with the admitted evaluation of one proposal.
ALTER TABLE "GuardQuoteBinding"
  ADD CONSTRAINT "GuardQuoteBinding_company_proposal_fkey"
  FOREIGN KEY ("companyId", "proposalId") REFERENCES "ActionProposalRecord"("companyId", "proposalId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- A checkpoint or an intent is written after the decision that authorized it, in the same
-- transaction, so the decision is present when the row lands.
ALTER TABLE "GuardInboxCheckpoint"
  ADD CONSTRAINT "GuardInboxCheckpoint_company_decision_fkey"
  FOREIGN KEY ("companyId", "decisionId") REFERENCES "GuardDecisionRecord"("companyId", "decisionId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "GuardOutboxIntent"
  ADD CONSTRAINT "GuardOutboxIntent_company_decision_fkey"
  FOREIGN KEY ("companyId", "decisionId") REFERENCES "GuardDecisionRecord"("companyId", "decisionId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
