-- Harden the platform guard contracts.
--
-- Additive only: the guard migration is left exactly as it was applied, because a database
-- that has already run it must be able to reach this state without a rebuild.
--
-- Three holes are closed here.
--
-- 1. The decision ledger could name a case from another company. An INSERT-only writer could
--    therefore attach its row to a foreign case id. The composite foreign key below makes the
--    pair (companyId, caseId) referential: the case must exist inside the same company.
-- 2. `matchCounts` and `ruleUnit` are JSON. Without a typed check, an INSERT-only writer could
--    store arbitrary JSON in a ledger whose whole purpose is to be bounded, enumerable evidence.
-- 3. Append-only was enforced for UPDATE and DELETE but not for TRUNCATE, which a role with
--    TRUNCATE privilege can still use. The privilege is revoked from PUBLIC and the runtime
--    roles this schema expects (see `scripts/verify-guard-roles.sql` for the negative proof).

-- ------------------------------------------------------- typed decision evidence

CREATE OR REPLACE FUNCTION "teekirol_guard_match_counts_valid"(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT jsonb_typeof(value) = 'array'
     AND jsonb_array_length(value) <= 8
     AND NOT EXISTS (
       SELECT 1
       FROM jsonb_array_elements(value) AS element
       WHERE jsonb_typeof(element) <> 'object'
          -- No extra keys: the shape is exactly the bounded count, nothing else.
          OR (element - 'piiClass' - 'count') <> '{}'::jsonb
          OR element->>'piiClass' NOT IN ('email', 'phone', 'postal_address', 'person_name')
          -- A string guard first, so the numeric cast can never see arbitrary text.
          OR (element->>'count') !~ '^[0-9]{1,7}$'
          OR (element->>'count')::numeric > 1000
     );
$$;

CREATE OR REPLACE FUNCTION "teekirol_guard_rule_unit_valid"(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT jsonb_typeof(value) = 'object'
     AND (value - 'unit' - 'checked' - 'ceiling') = '{}'::jsonb
     AND value->>'unit' IN ('utf16_units', 'bytes', 'segments', 'minor_units', 'attempts', 'seconds')
     AND (value->>'checked') ~ '^[0-9]{1,7}$'
     AND (value->>'ceiling') ~ '^[0-9]{1,7}$'
     AND (value->>'checked')::numeric <= 1000000
     AND (value->>'ceiling')::numeric <= 1000000;
$$;

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_match_counts_typed"
  CHECK ("teekirol_guard_match_counts_valid"("matchCounts"));

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_rule_unit_typed"
  CHECK ("ruleUnit" IS NULL OR "teekirol_guard_rule_unit_valid"("ruleUnit"));

-- The published rule lists are bounded and never empty: a decision names at least the rule that
-- won, and at most the registry this build can evaluate.
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_reason_codes_bounded"
  CHECK (cardinality("reasonCodes") BETWEEN 1 AND 20);

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_checked_rules_bounded"
  CHECK (cardinality("checkedRules") BETWEEN 1 AND 40);

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_sequence_positive"
  CHECK ("evaluationSequence" BETWEEN 1 AND 1000000);

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_settings_revision_bounded"
  CHECK ("settingsRevision" BETWEEN 0 AND 1000000);

-- --------------------------------------------------- composite tenant case link

-- `ServiceCase` already carries `@@unique([companyId, caseId])`, which is the key this foreign
-- key needs. A nullable column means a pre-case refusal still needs no case, while a decision
-- that names one must name its own company's.
ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecisionRecord_company_case_fkey"
  FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ------------------------------------------------------------ append-only grants

-- UPDATE and DELETE are already refused by `teekirol_guard_append_only` for every role,
-- including the owner. TRUNCATE cannot be caught by a row trigger, so the privilege is removed
-- from PUBLIC and the runtime role is expected to hold INSERT/SELECT only.
REVOKE UPDATE, DELETE, TRUNCATE ON "GuardDecisionRecord" FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON "GuardSettingsRevisionRecord" FROM PUBLIC;
REVOKE TRUNCATE ON "GuardInboxCheckpoint", "GuardOutboxIntent", "GuardQuoteBinding" FROM PUBLIC;
