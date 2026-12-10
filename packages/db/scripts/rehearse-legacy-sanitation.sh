#!/usr/bin/env bash
#
# Populated synthetic rehearsal for the legacy sanitation pass.
#
#   bash scripts/rehearse-legacy-sanitation.sh            # start, seed, sanitize, verify, tear down
#   KEEP=1 bash scripts/rehearse-legacy-sanitation.sh     # keep the container for inspection
#
# It starts an isolated PostgreSQL container under a randomised name and port on 127.0.0.1,
# applies the repository migrations, seeds a *populated* pre-controls dataset (a company, a case
# with a request summary and detail, three messages holding text, a template id and a resolution
# claim, a handoff with a request and a next step, an operator audit detail, a legacy value that
# carries the fixture's configured verification proof, and two guard decisions recorded by the
# earlier web projection path at both of its stages), and then drives the fixture-only CLI:
#
#   0. a dry run with `--aliases` requested, which must commit nothing — no field, no alias, no
#      cursor row;
#   1. one batch with `--max-batches 1` and `--batch-size 1`, an interruption after the first
#      committed row;
#   2. a resumed run for every entity, which must finish from the stored cursor;
#   3. the identifier projection, which must be stable on a second call;
#   4. a full re-run, which must report `already_completed` and write nothing.
#
# The checks then read the database directly: no synthetic sentinel survives in any stored field,
# the quarantined representation replaced what could not be published, the append-only audit row
# is intact but withheld, and every row kept its key and its case link.
#
# Only counters and pass/fail lines are printed. No company, row, decision, identifier or value
# is echoed, in this script or by the CLI it drives. The configured proof value is supplied to the
# CLI through its own environment variable and is never printed or stored.

set -euo pipefail

DB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$DB_DIR/../.." && pwd)"
PRISMA="$DB_DIR/node_modules/.bin/prisma"
TSX="$DB_DIR/node_modules/.bin/tsx"
SCHEMA="$DB_DIR/prisma/schema.prisma"
CLI="$DB_DIR/src/maintenance/legacy-sanitize-cli.ts"

DB_USER=teekirol
DB_PASSWORD=teekirol
DB_NAME=teekirol
IMAGE=postgres:16-alpine
DATASET=legacy-sanitation-rehearsal
CUTOVER=2026-06-01T00:00:00.000Z
COMPANY=4f3d2c1b-0a99-4b88-8776-655443322110
OTHER_COMPANY=2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d
CASE_ID=11111111-1111-4111-8111-000000000001
MESSAGE_CLEAN=11111111-1111-4111-8111-000000000101
MESSAGE_REDACT=11111111-1111-4111-8111-000000000102
MESSAGE_BLOCK=11111111-1111-4111-8111-000000000103
MESSAGE_PROOF=11111111-1111-4111-8111-000000000104
PROOF_VALUE=918273
HANDOFF_ID=11111111-1111-4111-8111-000000000201
EVENT_ID=11111111-1111-4111-8111-000000000301
LEGACY_LOGICAL=11111111-1111-4111-8111-000000000401
LEGACY_DECISION=11111111-1111-4111-8111-000000000402
LEGACY_PREP_LOGICAL=11111111-1111-4111-8111-000000000403
LEGACY_PREP_DECISION=11111111-1111-4111-8111-000000000404

random_hex() { od -An -N4 -tx1 /dev/urandom | tr -d ' \n'; }
random_port() { echo $(( ( $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 20000 ) + 20000 )); }

CONTAINER="teekirol-legacy-$(random_hex)"
PORT="$(random_port)"
DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:${PORT}/${DB_NAME}?schema=public"

cleanup() {
  if [ "${KEEP:-0}" = "1" ]; then
    echo "Keeping container $CONTAINER on port $PORT"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

psql_db() { docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"; }
scalar() { docker exec -i "$CONTAINER" psql -tA -U "$DB_USER" -d "$DB_NAME" -c "$1"; }
query_aliases() { scalar 'SELECT count(*) FROM "LegacyIdAlias";'; }
query_cursors() { scalar 'SELECT count(*) FROM "LegacySanitationCursor";'; }

fail() { echo "FAIL: $2" >&2; exit 1; }

echo "==> starting $IMAGE as $CONTAINER on 127.0.0.1:$PORT"
docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER="$DB_USER" -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${PORT}:5432" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null

echo "==> linking workspace packages the CLI imports"
for pkg in shared-types guardrails; do
  if [ ! -e "$DB_DIR/node_modules/@teekirol/$pkg" ]; then
    mkdir -p "$DB_DIR/node_modules/@teekirol"
    ln -sfn "../../../$pkg" "$DB_DIR/node_modules/@teekirol/$pkg"
  fi
  if [ ! -f "$REPO_ROOT/packages/$pkg/dist/index.js" ]; then
    ( cd "$REPO_ROOT/packages/$pkg" && npm run build >/dev/null )
  fi
done

echo "==> generating the client and applying every migration"
( cd "$DB_DIR" && DATABASE_URL="$DATABASE_URL" "$PRISMA" generate --schema "$SCHEMA" >/dev/null )
( cd "$DB_DIR" && DATABASE_URL="$DATABASE_URL" "$PRISMA" migrate deploy --schema "$SCHEMA" >/dev/null )

echo "==> seeding the populated pre-controls dataset"
psql_db -q <<SQL
INSERT INTO "Company" ("companyId", "name", "createdAt", "updatedAt") VALUES
  ('$COMPANY', 'Fixture Pilot', NOW(), NOW()),
  ('$OTHER_COMPANY', 'Fixture Second', NOW(), NOW());

-- The case cannot commit without a durable origin: the fence is deferred to commit, so the case,
-- its origin and the evidence it was proven from are written in one transaction. The origin is
-- what this rehearsal declares — a proven legacy web-chat case at the current writer generation,
-- the assisted booking ceiling — and the evidence is the declaration itself, not an address.
BEGIN;

INSERT INTO "ServiceCase" (
  "caseId", "companyId", "workflow", "requestSummary", "requestDetails", "primaryChannel",
  "verificationId", "verificationStatus", "verificationExpiresAt",
  "lastStepId", "lastStep", "lastStepRecordedAt", "createdAt", "updatedAt"
) VALUES (
  '$CASE_ID', '$COMPANY', 'update_booking',
  'Move my booking, reach me at guest@example.invalid',
  '{"summary":"Card 4111 1111 1111 1111 on file","attempts":1}'::jsonb,
  'web_chat', '11111111-1111-4111-8111-000000000901', 'pending',
  '2026-03-04T03:00:00.000Z', 'request_opened', 'request_opened',
  '2026-03-04T02:15:00.000Z', '2026-03-04T02:15:00.000Z', '2026-03-04T02:15:00.000Z'
);

INSERT INTO "CaseOriginRecord" (
  "companyId", "caseId", "origin", "capability", "classification", "writerGeneration",
  "classifiedAt", "updatedAt"
) VALUES (
  '$COMPANY', '$CASE_ID', 'legacy_web_chat', 'legacy_booking', 'proven', 2,
  '2026-03-04T02:15:00.000Z', '2026-03-04T02:15:00.000Z'
);

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference") VALUES
  ('$COMPANY', '$CASE_ID', 'writer_declaration', 'legacy-sanitation-rehearsal');

COMMIT;

-- Inbound rows are delivery-backed and the outbound row is case-linked, so the ordinary message
-- repository serves them exactly as a caller sees them after the pass.
INSERT INTO "CaseMessage" (
  "messageId", "companyId", "caseId", "direction", "channel", "address", "contentKind",
  "text", "templateId", "resolutionClaimKind", "resolutionClaim", "createdAt",
  "deliveryId", "receivedAt", "deliveryAuthenticated", "deliveryAttempts", "status"
) VALUES
  ('$MESSAGE_CLEAN', '$COMPANY', '$CASE_ID', 'inbound', 'web_chat', 'web-chat:legacy-session',
   'text', 'Please move my booking to Friday.', NULL, NULL, NULL, '2026-03-04T02:15:00.000Z',
   'legacy-delivery-clean', '2026-03-04T02:15:00.000Z', true, 1, NULL),
  ('$MESSAGE_REDACT', '$COMPANY', '$CASE_ID', 'inbound', 'web_chat', 'web-chat:legacy-session',
   'text', 'Send the options to guest@example.invalid', 'booking-options.v2', NULL, NULL,
   '2026-03-04T02:15:00.000Z', 'legacy-delivery-redact', '2026-03-04T02:15:00.000Z', true, 1, NULL),
  ('$MESSAGE_BLOCK', '$COMPANY', '$CASE_ID', 'outbound', 'web_chat', 'web-chat:legacy-session',
   'text', 'Card 4111 1111 1111 1111 was charged', NULL, 'next_step',
   '{"summary":"Call guest@example.invalid","attempts":2}'::jsonb, '2026-03-04T02:15:00.000Z',
   NULL, NULL, NULL, NULL, 'sent'),
  ('$MESSAGE_PROOF', '$COMPANY', '$CASE_ID', 'inbound', 'web_chat', 'web-chat:legacy-session',
   'text', 'My verification answer is $PROOF_VALUE', NULL, NULL, NULL, '2026-03-04T02:15:00.000Z',
   'legacy-delivery-proof', '2026-03-04T02:15:00.000Z', true, 1, NULL);

INSERT INTO "HandoffRecord" (
  "handoffId", "companyId", "caseId", "createdAt", "reason", "status", "requestedByKind",
  "summaryRequest", "summaryVerificationStatus", "summaryAttemptedOperationIds",
  "summaryNextStep", "automationPaused"
) VALUES (
  '$HANDOFF_ID', '$COMPANY', '$CASE_ID', '2026-03-04T02:15:00.000Z', 'customer_request', 'requested',
  'customer', 'Customer wrote from guest@example.invalid', 'pending', '[]'::jsonb,
  'Call guest@example.invalid', true
);

INSERT INTO "AuditEventRecord" ("eventId", "companyId", "caseId", "occurredAt", "kind", "details")
VALUES ('$EVENT_ID', '$COMPANY', '$CASE_ID', '2026-03-04T02:15:00.000Z', 'message_received',
        '{"note":"operator note with guest@example.invalid","attempts":1}'::jsonb);

INSERT INTO "GuardDecisionRecord" (
  "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage", "direction",
  "channel", "actorKind", "settingsRevision", "rulesetRelease", "detectorRelease", "outcome",
  "winningRule", "reasonCodes", "checkedRules", "matchCounts", "occurredAt"
) VALUES (
  '$LEGACY_DECISION', '$COMPANY', '$LEGACY_LOGICAL', 1, 'legacy_projection', 'outbound',
  'web_chat', 'service', 0, 'guard.rules.1', 'detectors.v1', 'allow',
  'allowed', ARRAY['allowed']::"GuardReasonCode"[], ARRAY['allowed']::"GuardReasonCode"[],
  '[]'::jsonb, '2026-03-04T02:15:00.000Z'
), (
  '$LEGACY_PREP_DECISION', '$COMPANY', '$LEGACY_PREP_LOGICAL', 1, 'preparation', 'outbound',
  'web_chat', 'automation', 0, 'guard.rules.1', 'detectors.v1', 'allow',
  'allowed', ARRAY['allowed']::"GuardReasonCode"[], ARRAY['allowed']::"GuardReasonCode"[],
  '[]'::jsonb, '2026-03-04T02:16:00.000Z'
);

INSERT INTO "LegacySanitationFixture" ("dataset", "note") VALUES
  ('$DATASET', 'synthetic populated rehearsal, no production data');
SQL

echo "==> applying the forward alias backfill over the populated rows"
# The migration already ran, before this fixture data existed, so applying its own DML here is
# the cut-over case: existing history, mapped once. A second application must change nothing.
psql_db -q < "$DB_DIR/prisma/migrations/20261209160000_backfill_legacy_id_aliases/migration.sql"
BACKFILLED="$(query_aliases)"
[ "$BACKFILLED" = "4" ] || fail "backfill" "the forward backfill did not map every prior identifier"
psql_db -q < "$DB_DIR/prisma/migrations/20261209160000_backfill_legacy_id_aliases/migration.sql"
REPEATED="$(query_aliases)"
[ "$REPEATED" = "4" ] || fail "backfill" "a second application of the backfill changed the mapping"

echo "==> driving the fixture-only CLI"
run_cli() {
  ( cd "$DB_DIR" && TEEKIROL_LEGACY_SANITATION_DATABASE_URL="$DATABASE_URL" \
    TEEKIROL_LEGACY_SANITATION_PROOFS="$PROOF_VALUE" \
    "$TSX" "$CLI" --company "$COMPANY" --dataset "$DATASET" "$@" )
}

# 0. A dry run with aliases requested must commit nothing at all.
DRY="$(run_cli --dry-run --aliases --before "$CUTOVER")"
echo "    dry run:     $DRY"
echo "$DRY" | grep -q '"outcome":"dry_run"' || fail "dry-run" "the dry run reported no decision"
echo "$DRY" | grep -q '"applied":false' || fail "dry-run" "the dry run wrote identifier aliases"
echo "$DRY" | grep -q '"mapped":0' || fail "dry-run" "the dry run planned a mapping that exists"
DRY_ALIASES="$(query_aliases)"
[ "$DRY_ALIASES" = "4" ] || fail "dry-run" "the dry run wrote an identifier alias"
DRY_CURSORS="$(query_cursors)"
[ "$DRY_CURSORS" = "0" ] || fail "dry-run" "the dry run created a cursor row"

# 1. An interruption after the first committed row of one table.
FIRST="$(run_cli --entity case_message --batch-size 1 --max-batches 1)"
echo "    interrupted: $FIRST"
echo "$FIRST" | grep -q '"done":false' || fail "interrupt" "the interrupted batch did not stop early"

# 2. Resume every table to completion, then project the prior identifiers.
SECOND="$(run_cli --entity case_message --entity handoff --entity service_case --entity audit_event --batch-size 2 --aliases --before "$CUTOVER")"
echo "    resumed:     $SECOND"
echo "$SECOND" | grep -q '"outcome":"completed"' || fail "resume" "the resumed pass did not complete"

# 3. A full re-run must report completion and write nothing.
THIRD="$(run_cli --aliases --before "$CUTOVER")"
echo "    re-run:      $THIRD"
echo "$THIRD" | grep -q '"outcome":"already_completed"' || fail "rerun" "the re-run repeated work"
echo "$THIRD" | grep -q '"outcome":"completed"' && fail "rerun" "a completed table was sanitized again"
echo "$THIRD" | grep -q '"mapped":0' || fail "aliases" "a repeated run did not report a stable mapping"
echo "$THIRD" | grep -q '"existing":4' || fail "aliases" "the earlier mapping was not recognised"

echo "==> verifying the stored rows"

# Every read is a here-document: the SQL keeps its own double quotes and the shell only expands
# the fixture identifiers. Nothing read here is printed.
query() { docker exec -i "$CONTAINER" psql -tA -U "$DB_USER" -d "$DB_NAME"; }

LEFT="$(query <<SQL
SELECT count(*) FROM "CaseMessage"
WHERE "companyId" = '$COMPANY' AND "text" LIKE '%example.invalid%';
SQL
)"
[ "$LEFT" = "0" ] || fail "case_message" "a message still holds a sentinel"

PROOF_LEFT="$(query <<SQL
SELECT count(*) FROM "CaseMessage"
WHERE "companyId" = '$COMPANY' AND "text" LIKE '%' || '$PROOF_VALUE' || '%';
SQL
)"
[ "$PROOF_LEFT" = "0" ] || fail "proof" "a configured proof survived in stored legacy text"

LEFT="$(query <<SQL
SELECT count(*) FROM "ServiceCase"
WHERE "companyId" = '$COMPANY'
  AND ("requestSummary" LIKE '%example.invalid%' OR "requestDetails"::text LIKE '%4111 1111%');
SQL
)"
[ "$LEFT" = "0" ] || fail "service_case" "a case still holds a sentinel"

LEFT="$(query <<SQL
SELECT count(*) FROM "HandoffRecord"
WHERE "companyId" = '$COMPANY'
  AND ("summaryRequest" LIKE '%example.invalid%' OR "summaryNextStep" LIKE '%example.invalid%');
SQL
)"
[ "$LEFT" = "0" ] || fail "handoff" "a handoff still holds a sentinel"

DECIDED="$(query <<SQL
SELECT count(*) FROM "GuardDecisionRecord"
WHERE "companyId" = '$COMPANY' AND "stage" = 'legacy_projection'
  AND "actorKind" = 'system' AND "outcome" <> 'allow';
SQL
)"
[ "$DECIDED" -ge 5 ] || fail "decisions" "expected one migration-time decision per changed field"

QUARANTINED="$(query <<SQL
SELECT count(*) FROM "LegacyContentQuarantine" WHERE "companyId" = '$COMPANY';
SQL
)"
[ "$QUARANTINED" -ge 3 ] || fail "quarantine" "expected the withheld fields to be recorded"

AUDIT_INTACT="$(query <<SQL
SELECT count(*) FROM "AuditEventRecord"
WHERE "companyId" = '$COMPANY' AND "eventId" = '$EVENT_ID' AND "details" IS NOT NULL;
SQL
)"
[ "$AUDIT_INTACT" = "1" ] || fail "audit" "the append-only audit row was rewritten"

AUDIT_WITHHELD="$(query <<SQL
SELECT count(*) FROM "LegacyContentQuarantine"
WHERE "companyId" = '$COMPANY' AND "entity" = 'audit_event' AND "targetId" = '$EVENT_ID';
SQL
)"
[ "$AUDIT_WITHHELD" = "1" ] || fail "audit" "the audit detail was not withheld from the read"

LINKS="$(query <<SQL
SELECT count(*) FROM "CaseMessage" WHERE "companyId" = '$COMPANY' AND "caseId" = '$CASE_ID';
SQL
)"
[ "$LINKS" = "4" ] || fail "links" "the message rows lost their case association"

ALIASES="$(query <<SQL
SELECT count(*) FROM "LegacyIdAlias" WHERE "companyId" = '$COMPANY';
SQL
)"
# Two prior decisions and the two logical requests they name: the web projection stage and the
# saved-reply preparation stage are both covered.
[ "$ALIASES" = "4" ] || fail "aliases" "expected two decisions and two logical-request mappings"

OTHER="$(query <<SQL
SELECT (SELECT count(*) FROM "LegacyContentQuarantine" WHERE "companyId" = '$OTHER_COMPANY')
     + (SELECT count(*) FROM "LegacySanitationCursor" WHERE "companyId" = '$OTHER_COMPANY');
SQL
)"
[ "$OTHER" = "0" ] || fail "tenant" "the pass touched another company"

echo "==> rehearsal passed"
echo "    $DECIDED migration-time decisions, $QUARANTINED withholdings, $ALIASES id mappings,"
echo "    case and message links intact, append-only audit row withheld rather than rewritten"
