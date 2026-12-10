#!/usr/bin/env bash
#
# Run the team rehearsal against a dedicated, isolated PostgreSQL database.
#
#   TEAM_PYTHON=/path/to/venv/bin/python \
#   DATABASE_URL='postgresql://kingfisher:kingfisher@127.0.0.1:5432/teekirol_team?schema=public' \
#     tests/acceptance/team/run-team.sh
#
# It applies the committed migrations to that database, then hands the same environment to
# run-team.mjs. It never starts, stops or points at a shared or real service: the database must
# be a loopback database created for this rehearsal. Create one with, for example:
#
#   docker compose exec postgres createdb -U kingfisher teekirol_team
#
# The Python 3.12 environment is expected outside the repository; set TEAM_PYTHON to its
# interpreter.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

if [ -z "${TEAM_PYTHON:-}" ]; then
  echo "TEAM_PYTHON is required: set it to the Python 3.12 interpreter that runs apps/ai-service." >&2
  exit 2
fi
if [ ! -x "$TEAM_PYTHON" ]; then
  echo "TEAM_PYTHON does not name an executable interpreter: $TEAM_PYTHON" >&2
  exit 2
fi
if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required: set it to a dedicated loopback database." >&2
  exit 2
fi

HOST="$(node -e 'try { console.log(new URL(process.env.DATABASE_URL).hostname); } catch { console.log(""); }')"
case "$HOST" in
  127.0.0.1|localhost|::1) ;;
  *)
    echo "DATABASE_URL must point at a loopback database, not '${HOST:-an unparsable host}'." >&2
    exit 2
    ;;
esac

cd "$ROOT"

echo "==> applying the coordination migration to the dedicated database"
pnpm --filter @teekirol/db db:migrate:deploy

echo "==> running the team rehearsal"
exec node tests/acceptance/team/run-team.mjs
