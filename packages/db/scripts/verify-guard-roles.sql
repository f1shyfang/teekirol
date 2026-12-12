-- Negative privilege probe for the platform guard tables.
--
-- Run as a superuser (or a role that can create roles) against a disposable database that has
-- all migrations applied:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-guard-roles.sql
--
-- It creates an INSERT-only writer role, exactly the shape the application writer is meant to
-- have, and then proves that the role cannot:
--
--   1. attach a decision to a case belonging to another company;
--   2. store arbitrary JSON in `matchCounts` or `ruleUnit`;
--   3. update or delete an appended decision, or a published settings revision;
--   4. truncate the ledger.
--
-- Every probe asserts that the statement failed for the *expected* reason. If a statement
-- unexpectedly succeeds, the probe raises and the script exits non-zero, so a regression cannot
-- look like a pass.

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teekirol_guard_writer') THEN
    CREATE ROLE teekirol_guard_writer NOLOGIN;
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA public TO teekirol_guard_writer;
GRANT SELECT, INSERT ON
  "GuardDecisionRecord", "GuardSettingsRevisionRecord", "GuardInboxCheckpoint",
  "GuardOutboxIntent", "GuardQuoteBinding", "GuardReplayFingerprint",
  "GuardSettingsCurrent"
TO teekirol_guard_writer;
GRANT SELECT ON "Company", "ServiceCase" TO teekirol_guard_writer;

-- Two companies, each with one case. The probe writer belongs to company A.
INSERT INTO "Company" ("companyId", "name", "updatedAt") VALUES
  ('11111111-0000-4000-8000-0000000000a1', 'probe company a', NOW()),
  ('22222222-0000-4000-8000-0000000000b2', 'probe company b', NOW())
ON CONFLICT DO NOTHING;

-- A case only commits with a durable origin, and the fence is deferred to commit, so each case,
-- its origin and the evidence it was proven from are written in one transaction. The origin is
-- the probe's own declaration: a proven legacy web-chat case at the current writer generation.
BEGIN;

INSERT INTO "ServiceCase" (
  "caseId", "companyId", "workflow", "requestSummary", "primaryChannel",
  "verificationId", "verificationStatus", "verificationExpiresAt",
  "lastStepId", "lastStep", "lastStepRecordedAt", "updatedAt"
) VALUES
  ('aaaaaaaa-0000-4000-8000-00000000ca01', '11111111-0000-4000-8000-0000000000a1',
   'update_booking', 'probe case a', 'web_chat',
   'aaaaaaaa-0000-4000-8000-00000000dd01', 'succeeded', NOW(),
   'probe-step', 'identity_verified', NOW(), NOW()),
  ('bbbbbbbb-0000-4000-8000-00000000cb02', '22222222-0000-4000-8000-0000000000b2',
   'update_booking', 'probe case b', 'web_chat',
   'bbbbbbbb-0000-4000-8000-00000000dd02', 'succeeded', NOW(),
   'probe-step', 'identity_verified', NOW(), NOW())
ON CONFLICT DO NOTHING;

INSERT INTO "CaseOriginRecord" (
  "companyId", "caseId", "origin", "capability", "classification", "writerGeneration",
  "classifiedAt", "updatedAt"
) VALUES
  ('11111111-0000-4000-8000-0000000000a1', 'aaaaaaaa-0000-4000-8000-00000000ca01',
   'legacy_web_chat', 'legacy_booking', 'proven', 2, NOW(), NOW()),
  ('22222222-0000-4000-8000-0000000000b2', 'bbbbbbbb-0000-4000-8000-00000000cb02',
   'legacy_web_chat', 'legacy_booking', 'proven', 2, NOW(), NOW())
ON CONFLICT DO NOTHING;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference") VALUES
  ('11111111-0000-4000-8000-0000000000a1', 'aaaaaaaa-0000-4000-8000-00000000ca01',
   'writer_declaration', 'guard-role-probe'),
  ('22222222-0000-4000-8000-0000000000b2', 'bbbbbbbb-0000-4000-8000-00000000cb02',
   'writer_declaration', 'guard-role-probe')
ON CONFLICT DO NOTHING;

COMMIT;

-- ---------------------------------------------------------------- probe 1: cross-tenant case

DO $$
BEGIN
  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    INSERT INTO "GuardDecisionRecord" (
      "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
      "actorKind", "caseId", "settingsRevision", "rulesetRelease", "outcome",
      "winningRule", "reasonCodes", "checkedRules", "matchCounts", "occurredAt"
    ) VALUES (
      'cccccccc-0000-4000-8000-00000000de01', '11111111-0000-4000-8000-0000000000a1',
      'cccccccc-0000-4000-8000-00000000df01', 1, 'intake',
      'customer', 'bbbbbbbb-0000-4000-8000-00000000cb02', 0, 'guard.rules.1', 'block',
      'pii_email', ARRAY['pii_email']::"GuardReasonCode"[],
      ARRAY['pii_email']::"GuardReasonCode"[], '[]'::jsonb, NOW()
    );
    RAISE EXCEPTION 'probe 1 failed: another tenant''s case was accepted';
  EXCEPTION
    WHEN foreign_key_violation THEN
      RAISE NOTICE 'probe 1 ok: a cross-tenant case link is refused';
  END;
END;
$$;

-- ------------------------------------------------------------- probe 2: arbitrary matchCounts

DO $$
BEGIN
  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    INSERT INTO "GuardDecisionRecord" (
      "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
      "actorKind", "settingsRevision", "rulesetRelease", "outcome",
      "winningRule", "reasonCodes", "checkedRules", "matchCounts", "occurredAt"
    ) VALUES (
      'cccccccc-0000-4000-8000-00000000de02', '11111111-0000-4000-8000-0000000000a1',
      'cccccccc-0000-4000-8000-00000000df02', 2, 'intake',
      'customer', 0, 'guard.rules.1', 'block',
      'pii_email', ARRAY['pii_email']::"GuardReasonCode"[],
      ARRAY['pii_email']::"GuardReasonCode"[],
      '[{"piiClass":"email","count":1,"note":"guest@example.invalid"}]'::jsonb, NOW()
    );
    RAISE EXCEPTION 'probe 2a failed: extra JSON in matchCounts was accepted';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'probe 2a ok: a match count with extra fields is refused';
  END;

  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    INSERT INTO "GuardDecisionRecord" (
      "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
      "actorKind", "settingsRevision", "rulesetRelease", "outcome",
      "winningRule", "reasonCodes", "checkedRules", "matchCounts", "occurredAt"
    ) VALUES (
      'cccccccc-0000-4000-8000-00000000de03', '11111111-0000-4000-8000-0000000000a1',
      'cccccccc-0000-4000-8000-00000000df03', 3, 'intake',
      'customer', 0, 'guard.rules.1', 'block',
      'pii_email', ARRAY['pii_email']::"GuardReasonCode"[],
      ARRAY['pii_email']::"GuardReasonCode"[],
      '[{"piiClass":"email","count":99999}]'::jsonb, NOW()
    );
    RAISE EXCEPTION 'probe 2b failed: an unbounded match count was accepted';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'probe 2b ok: an out-of-range match count is refused';
  END;

  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    INSERT INTO "GuardDecisionRecord" (
      "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
      "actorKind", "settingsRevision", "rulesetRelease", "outcome",
      "winningRule", "reasonCodes", "checkedRules", "matchCounts", "ruleUnit", "occurredAt"
    ) VALUES (
      'cccccccc-0000-4000-8000-00000000de04', '11111111-0000-4000-8000-0000000000a1',
      'cccccccc-0000-4000-8000-00000000df04', 4, 'intake',
      'customer', 0, 'guard.rules.1', 'block',
      'body_too_large', ARRAY['body_too_large']::"GuardReasonCode"[],
      ARRAY['body_too_large']::"GuardReasonCode"[], '[]'::jsonb,
      '{"unit":"utf16_units","checked":10,"ceiling":5,"sample":"free text"}'::jsonb, NOW()
    );
    RAISE EXCEPTION 'probe 2c failed: an extra rule-unit field was accepted';
  EXCEPTION
    WHEN check_violation THEN
      RAISE NOTICE 'probe 2c ok: a rule unit with extra fields is refused';
  END;
END;
$$;

-- ------------------------------------------------------- probe 3: legitimate insert, then edits

DO $$
BEGIN
  SET LOCAL ROLE teekirol_guard_writer;
  INSERT INTO "GuardDecisionRecord" (
    "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
    "actorKind", "caseId", "settingsRevision", "rulesetRelease", "outcome",
    "winningRule", "reasonCodes", "checkedRules", "matchCounts", "ruleUnit", "occurredAt"
  ) VALUES (
    'cccccccc-0000-4000-8000-00000000de05', '11111111-0000-4000-8000-0000000000a1',
    'cccccccc-0000-4000-8000-00000000df05', 5, 'intake',
    'customer', 'aaaaaaaa-0000-4000-8000-00000000ca01', 0, 'guard.rules.1', 'redact',
    'pii_email', ARRAY['pii_email','allowed']::"GuardReasonCode"[],
    ARRAY['pii_email']::"GuardReasonCode"[],
    '[{"piiClass":"email","count":1}]'::jsonb,
    '{"unit":"utf16_units","checked":26,"ceiling":8000}'::jsonb, NOW()
  );
  RAISE NOTICE 'probe 3 setup ok: the writer can append inside its own tenant';
EXCEPTION
  WHEN unique_violation THEN
    RAISE NOTICE 'probe 3 setup: the row already exists';
END;
$$;

DO $$
BEGIN
  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    UPDATE "GuardDecisionRecord" SET "outcome" = 'allow'
      WHERE "decisionId" = 'cccccccc-0000-4000-8000-00000000de05';
    RAISE EXCEPTION 'probe 3a failed: an appended decision was rewritten';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 3a ok: updating an appended decision is refused';
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'probe 3a ok: the writer has no UPDATE privilege';
  END;

  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    DELETE FROM "GuardDecisionRecord" WHERE "decisionId" = 'cccccccc-0000-4000-8000-00000000de05';
    RAISE EXCEPTION 'probe 3b failed: an appended decision was deleted';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 3b ok: deleting an appended decision is refused';
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'probe 3b ok: the writer has no DELETE privilege';
  END;

  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    TRUNCATE TABLE "GuardDecisionRecord";
    RAISE EXCEPTION 'probe 4 failed: the ledger was truncated';
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'probe 4 ok: the writer cannot truncate the ledger';
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 4 ok: truncation is refused';
  END;
END;
$$;

DO $$
BEGIN
  SET LOCAL ROLE teekirol_guard_writer;
  INSERT INTO "GuardSettingsRevisionRecord" (
    "companyId", "revision", "contractVersion", "publishedAt", "publishedByKind",
    "previousRevision", "limits", "pii", "detectorRelease", "rulesetRelease"
  ) VALUES (
    '11111111-0000-4000-8000-0000000000a1', 999, '1.0', NOW(), 'operator',
    NULL, '{}'::jsonb, '[]'::jsonb, 'detectors.v1', 'guard.rules.1'
  );
EXCEPTION
  WHEN unique_violation THEN
    RAISE NOTICE 'probe 5 setup: the revision already exists';
END;
$$;

DO $$
BEGIN
  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    UPDATE "GuardSettingsRevisionRecord" SET "limits" = '{}'::jsonb
      WHERE "companyId" = '11111111-0000-4000-8000-0000000000a1' AND "revision" = 999;
    RAISE EXCEPTION 'probe 5 failed: a published revision was rewritten';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 5 ok: rewriting a published revision is refused';
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'probe 5 ok: the writer has no UPDATE privilege on revisions';
  END;

  BEGIN
    SET LOCAL ROLE teekirol_guard_writer;
    DELETE FROM "GuardSettingsRevisionRecord"
      WHERE "companyId" = '11111111-0000-4000-8000-0000000000a1' AND "revision" = 999;
    RAISE EXCEPTION 'probe 5b failed: a published revision was deleted';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 5b ok: deleting a published revision is refused';
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'probe 5b ok: the writer has no DELETE privilege on revisions';
  END;
END;
$$;

-- ------------------------------------- probe 6: the table owner is refused as well
--
-- A grant is not the whole guarantee: the connection the application uses is the owner, and an
-- owner would otherwise be free to rewrite history. The trigger has to stop it too.

DO $$
BEGIN
  BEGIN
    UPDATE "GuardDecisionRecord" SET "outcome" = 'allow'
      WHERE "decisionId" = 'cccccccc-0000-4000-8000-00000000de05';
    RAISE EXCEPTION 'probe 6a failed: the owner rewrote an appended decision';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 6a ok: even the owner cannot update an appended decision';
  END;

  BEGIN
    DELETE FROM "GuardDecisionRecord" WHERE "decisionId" = 'cccccccc-0000-4000-8000-00000000de05';
    RAISE EXCEPTION 'probe 6b failed: the owner deleted an appended decision';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 6b ok: even the owner cannot delete an appended decision';
  END;

  BEGIN
    DELETE FROM "GuardSettingsRevisionRecord"
      WHERE "companyId" = '11111111-0000-4000-8000-0000000000a1' AND "revision" = 999;
    RAISE EXCEPTION 'probe 6c failed: the owner deleted a published revision';
  EXCEPTION
    WHEN restrict_violation THEN
      RAISE NOTICE 'probe 6c ok: even the owner cannot delete a published revision';
  END;
END;
$$;

RESET ROLE;
