-- Provider-owned Conversations issuance ledger — synthetic fixture only.
--
-- This is not an application migration. It lives outside packages/db/prisma, no application
-- command applies it, and it must be created in the dedicated loopback database named by
-- CONVERSATIONS_FIXTURE_LEDGER_DSN, which is a different database from the application's:
--
--   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
--     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
--
-- Both tables are append-only. They hold opaque server identifiers, the issued deadline and the
-- instant the provider accepted it, and nothing else: no challenge handle, proof, contact, raw
-- subject or request.

CREATE SCHEMA IF NOT EXISTS conversations_fixture;

-- One row per actual issue entry. It is committed before the connector validates anything, so the
-- count is independent of the outcome, of a client retry and of any read-only lookup. The identity
-- slots are canonical server UUIDs; a slot a command could not supply one for is null metadata, so
-- the count never depends on an identifier being well formed.
CREATE TABLE IF NOT EXISTS conversations_fixture.issuance_invocation (
  invocation_id   uuid PRIMARY KEY,
  company_id      uuid,
  verification_id uuid,
  issue_key       uuid,
  entered_at      timestamptz NOT NULL
);

-- The one realized acceptance per scoped (tenant, issue key).
--
-- The primary key is the key alone: it stops a second realization under one issue key *even when a
-- caller presents a different verification identity*, because uniqueness belongs to the key the
-- provider was asked to issue under and not to the binding a caller claims for it. The verification
-- identity is part of the row, so a read still has to match tenant, key and the exact verification;
-- a key realized for another identity is a mismatch — a nonacceptance — and this row is never
-- rewritten for it.
CREATE TABLE IF NOT EXISTS conversations_fixture.issuance_acceptance (
  company_id      uuid NOT NULL,
  verification_id uuid NOT NULL,
  issue_key       uuid NOT NULL,
  expires_at      timestamptz NOT NULL,
  accepted_at     timestamptz NOT NULL,
  PRIMARY KEY (company_id, issue_key)
);

-- Append-only: neither record may be rewritten or removed, so a reviewer's counts stay evidence.
CREATE OR REPLACE FUNCTION conversations_fixture.refuse_append_only_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS issuance_invocation_append_only ON conversations_fixture.issuance_invocation;
CREATE TRIGGER issuance_invocation_append_only
  BEFORE UPDATE OR DELETE ON conversations_fixture.issuance_invocation
  FOR EACH ROW EXECUTE FUNCTION conversations_fixture.refuse_append_only_mutation();

DROP TRIGGER IF EXISTS issuance_invocation_no_truncate ON conversations_fixture.issuance_invocation;
CREATE TRIGGER issuance_invocation_no_truncate
  BEFORE TRUNCATE ON conversations_fixture.issuance_invocation
  FOR EACH STATEMENT EXECUTE FUNCTION conversations_fixture.refuse_append_only_mutation();

DROP TRIGGER IF EXISTS issuance_acceptance_append_only ON conversations_fixture.issuance_acceptance;
CREATE TRIGGER issuance_acceptance_append_only
  BEFORE UPDATE OR DELETE ON conversations_fixture.issuance_acceptance
  FOR EACH ROW EXECUTE FUNCTION conversations_fixture.refuse_append_only_mutation();

DROP TRIGGER IF EXISTS issuance_acceptance_no_truncate ON conversations_fixture.issuance_acceptance;
CREATE TRIGGER issuance_acceptance_no_truncate
  BEFORE TRUNCATE ON conversations_fixture.issuance_acceptance
  FOR EACH STATEMENT EXECUTE FUNCTION conversations_fixture.refuse_append_only_mutation();

-- Reviewer counts, on a connection of their own:
--   SELECT count(*) FROM conversations_fixture.issuance_invocation;
--   SELECT company_id, verification_id, issue_key, expires_at, accepted_at
--     FROM conversations_fixture.issuance_acceptance;
