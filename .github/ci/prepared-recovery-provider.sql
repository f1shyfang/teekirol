-- prepared-recovery-provider.sql — the provider ledger of one finished prepared-recovery run.
--
--   psql "$LEDGER_DSN" -X -q -A -t -v ON_ERROR_STOP=1 \
--     -f .github/ci/prepared-recovery-provider.sql
--
-- Read-only: every statement of this session runs as a read-only transaction. This is the separate
-- fixture provider database that `tests/acceptance/conversations/fixture-issuance-ledger.sql`
-- initialises — never the application store — and the scope is the same ordinary company fixture.
--
-- What one passing line means: all four initialised tables are present, and none of them holds a
-- single record for that company, so the run contacted no provider and realised no effect. The
-- counts are the provider's own, read on a connection of their own.
--
-- A mismatch raises `prepared-provider: <token>`; the one successful row is a fixed summary of
-- counts and names no identifier.
SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;
SET client_min_messages = warning;

DO $check$
DECLARE
  company uuid := '4f3d2c1b-0a99-4b88-8776-655443322110';
BEGIN
  -- ---- the ledger's four tables exist: an uninitialised database is a precondition, not a zero.
  IF EXISTS (
    SELECT 1
      FROM unnest(ARRAY[
        'conversations_fixture.issuance_invocation',
        'conversations_fixture.issuance_acceptance',
        'conversations_fixture.proof_check_invocation',
        'conversations_fixture.proof_check_result'
      ]) AS t(name)
     WHERE to_regclass(t.name) IS NULL
  ) THEN
    RAISE EXCEPTION 'prepared-provider: %', 'tables-absent';
  END IF;

  -- ---- one invocation and one effect, and neither was entered for this company.
  IF (SELECT count(*) FROM conversations_fixture.issuance_invocation WHERE company_id = company) <> 0 THEN
    RAISE EXCEPTION 'prepared-provider: %', 'issuance-invocations';
  END IF;
  IF (SELECT count(*) FROM conversations_fixture.issuance_acceptance WHERE company_id = company) <> 0 THEN
    RAISE EXCEPTION 'prepared-provider: %', 'issuance-acceptances';
  END IF;
  IF (SELECT count(*) FROM conversations_fixture.proof_check_invocation WHERE company_id = company) <> 0 THEN
    RAISE EXCEPTION 'prepared-provider: %', 'proof-invocations';
  END IF;
  IF (SELECT count(*) FROM conversations_fixture.proof_check_result WHERE company_id = company) <> 0 THEN
    RAISE EXCEPTION 'prepared-provider: %', 'proof-results';
  END IF;
END
$check$;

SELECT format('PREPARED_PROVIDER ok invocations=%s acceptances=%s checks=%s results=%s',
              facts.invocations, facts.acceptances, facts.checks, facts.results)
  FROM (
    SELECT
      (SELECT count(*) FROM conversations_fixture.issuance_invocation
        WHERE company_id = '4f3d2c1b-0a99-4b88-8776-655443322110') AS invocations,
      (SELECT count(*) FROM conversations_fixture.issuance_acceptance
        WHERE company_id = '4f3d2c1b-0a99-4b88-8776-655443322110') AS acceptances,
      (SELECT count(*) FROM conversations_fixture.proof_check_invocation
        WHERE company_id = '4f3d2c1b-0a99-4b88-8776-655443322110') AS checks,
      (SELECT count(*) FROM conversations_fixture.proof_check_result
        WHERE company_id = '4f3d2c1b-0a99-4b88-8776-655443322110') AS results
  ) AS facts;
