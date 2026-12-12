#!/usr/bin/env bash
#
# Reproducible PostgreSQL check for @teekirol/db.
#
#   bash scripts/verify-postgres.sh          # start, migrate, test, tear down
#   KEEP=1 bash scripts/verify-postgres.sh   # keep the container for inspection
#
# It starts an isolated PostgreSQL container under a randomised name and port on
# 127.0.0.1 (never a fixed port, never a cloud service), applies the pre-existing
# workflow-engine migration, seeds a workflow, an execution and two traces, and
# only then applies the concierge migration. The schema signature of the existing
# tables is compared before and after, and the repository suite then runs against
# the migrated database, including the concurrent confirmation and claim races.

set -euo pipefail

DB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$DB_DIR/../.." && pwd)"
PRISMA="$DB_DIR/node_modules/.bin/prisma"
TSC="$DB_DIR/node_modules/.bin/tsc"
if [ ! -x "$TSC" ]; then
  TSC="$REPO_ROOT/node_modules/.bin/tsc"
fi
SCHEMA="$DB_DIR/prisma/schema.prisma"
BASELINE_MIGRATION="$DB_DIR/prisma/migrations/20261205125543_init_workflows"

DB_USER=teekirol
DB_PASSWORD=teekirol
DB_NAME=teekirol
IMAGE=postgres:16-alpine

random_hex() { od -An -N4 -tx1 /dev/urandom | tr -d ' \n'; }
random_port() { echo $(( ( $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 20000 ) + 20000 )); }

CONTAINER="teekirol-db-$(random_hex)"
PORT="$(random_port)"
DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:${PORT}/${DB_NAME}?schema=public"

LEGACY_WORKFLOW=7e5b1c9a-0000-4000-8000-000000000001
LEGACY_EXECUTION=7e5b1c9a-0000-4000-8000-000000000002
LEGACY_TRACE_START=7e5b1c9a-0000-4000-8000-000000000003
LEGACY_TRACE_END=7e5b1c9a-0000-4000-8000-000000000004

WORKDIR="$(mktemp -d)"
cleanup() {
  if [ "${KEEP:-0}" = "1" ]; then
    echo "Keeping container $CONTAINER on port $PORT (DATABASE_URL=$DATABASE_URL)"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

psql_container() {
  docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
}

echo "==> starting $IMAGE as $CONTAINER on 127.0.0.1:$PORT"
docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER="$DB_USER" \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" \
  -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${PORT}:5432" \
  "$IMAGE" >/dev/null

for _ in $(seq 1 60); do
  if docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null

echo "==> linking @teekirol/shared-types (pnpm normally does this; the link is gitignored)"
if [ ! -e "$DB_DIR/node_modules/@teekirol/shared-types" ]; then
  mkdir -p "$DB_DIR/node_modules/@teekirol"
  ln -sfn ../../../shared-types "$DB_DIR/node_modules/@teekirol/shared-types"
fi
if [ ! -f "$DB_DIR/node_modules/@teekirol/shared-types/dist/index.js" ]; then
  ( cd "$REPO_ROOT/packages/shared-types" && npm run build )
fi

echo "==> generating the Prisma client"
( cd "$DB_DIR" && DATABASE_URL="$DATABASE_URL" "$PRISMA" generate --schema "$SCHEMA" >/dev/null )

echo "==> applying the pre-existing migration and seeding pre-existing rows"
psql_container -q -f - < "$BASELINE_MIGRATION/migration.sql"
psql_container -q <<SQL
INSERT INTO "Workflow" ("id", "name", "description", "definition", "createdAt", "updatedAt")
VALUES ('$LEGACY_WORKFLOW', 'booking-change', 'Pilot workflow', '{"steps":["verify","quote","update"]}'::jsonb,
        '2026-03-04T02:00:00.000Z', '2026-03-04T02:00:00.000Z');

INSERT INTO "Execution" ("id", "workflowId", "status", "definitionSnapshot", "output", "createdAt", "startedAt", "finishedAt")
VALUES ('$LEGACY_EXECUTION', '$LEGACY_WORKFLOW', 'SUCCEEDED', '{"steps":["verify","quote","update"]}'::jsonb,
        '{"booking":"BK-88213","moved":true}'::jsonb,
        '2026-03-04T02:00:00.000Z', '2026-03-04T02:00:01.000Z', '2026-03-04T02:00:09.000Z');

INSERT INTO "Trace" ("id", "executionId", "event", "nodeId", "data", "createdAt")
VALUES ('$LEGACY_TRACE_START', '$LEGACY_EXECUTION', 'execution_started', 'verify', '{"booking":"BK-88213"}'::jsonb,
        '2026-03-04T02:00:01.000Z'),
       ('$LEGACY_TRACE_END', '$LEGACY_EXECUTION', 'execution_finished', 'update', '{"moved":true}'::jsonb,
        '2026-03-04T02:00:09.000Z');
SQL

SIGNATURE_SQL="SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN ('Workflow', 'Execution', 'Trace')
ORDER BY table_name, ordinal_position;"

psql_container -tA -c "$SIGNATURE_SQL" > "$WORKDIR/columns-before.txt"

echo "==> applying the concierge migration over the existing rows"
( cd "$DB_DIR" && DATABASE_URL="$DATABASE_URL" "$PRISMA" migrate resolve --applied 20261205125543_init_workflows --schema "$SCHEMA" >/dev/null )
( cd "$DB_DIR" && DATABASE_URL="$DATABASE_URL" "$PRISMA" migrate deploy --schema "$SCHEMA" )

psql_container -tA -c "$SIGNATURE_SQL" > "$WORKDIR/columns-after.txt"

echo "==> verifying the existing tables and records"
if ! diff -u "$WORKDIR/columns-before.txt" "$WORKDIR/columns-after.txt"; then
  echo "FAIL: the migration changed the columns of the pre-existing tables" >&2
  exit 1
fi
echo "    columns of Workflow, Execution and Trace are unchanged"

LEGACY_COUNTS="$(psql_container -tA -c "
SELECT (SELECT count(*) FROM \"Workflow\" WHERE id = '$LEGACY_WORKFLOW')
    || ',' || (SELECT count(*) FROM \"Execution\" WHERE id = '$LEGACY_EXECUTION' AND status = 'SUCCEEDED')
    || ',' || (SELECT count(*) FROM \"Trace\" WHERE \"executionId\" = '$LEGACY_EXECUTION');")"
if [ "$LEGACY_COUNTS" != "1,1,2" ]; then
  echo "FAIL: expected 1 workflow, 1 execution and 2 traces, found: $LEGACY_COUNTS" >&2
  exit 1
fi
echo "    seeded workflow, execution and both traces are still present (counts 1,1,2)"

echo "==> running the unit suite"
( cd "$DB_DIR" && npm run --silent test:unit )

echo "==> running the PostgreSQL suite"
( cd "$DB_DIR" && \
  TEST_DATABASE_URL="$DATABASE_URL" \
  TEST_LEGACY_EXECUTION_ID="$LEGACY_EXECUTION" \
  "$TSC" -p tsconfig.test.json && \
  TEST_DATABASE_URL="$DATABASE_URL" \
  TEST_LEGACY_EXECUTION_ID="$LEGACY_EXECUTION" \
  node --test --test-concurrency=1 "dist-test/test/postgres/*.test.js" )

echo "==> verification passed"
