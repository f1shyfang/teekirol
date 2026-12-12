#!/usr/bin/env bash
# conversations-prepared-lane.sh — dispatch the boundary, then compare the two stores it used.
#
#   bash .github/ci/conversations-prepared-lane.sh run
#   bash .github/ci/conversations-prepared-lane.sh check app
#   bash .github/ci/conversations-prepared-lane.sh check provider
#
# `run` sources the private inputs the earlier steps wrote (0600: the commit, the staged toolchain,
# the packed archive and the two DSNs), gives the launcher a fresh private report directory and runs
# it once. The launcher's own fixed lines are the only child-visible text that reaches the job log
# and the manifest; its raw stdout and stderr stay in a private log beside the report.
#
# `check` is one read-only `docker exec psql` on the image's own loopback endpoint, applied to the
# scoped SQL this repository checks in — `prepared-recovery-app.sql` for the application tuple,
# `prepared-recovery-provider.sql` for the provider ledger. Each check is its own process and its
# own transaction, and must print the one line this file fixes for that selection. The counts it
# read and its own exit status are recorded as separate rows; a refusal names a bounded token.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
CI="$ROOT/.github/ci/conversations-ci.sh"
EVIDENCE="${EVIDENCE_DIR:-${RUNNER_TEMP:-/tmp}/conversations-ci-evidence-k7q2}"

LAUNCHER="$ROOT/.github/ci/conversations-prepared-recovery.sh"
TOOLS_ENV="$EVIDENCE/prepared-tools.env"
DSN_FILE="$EVIDENCE/prepared-dsn.env"
REPORT="$EVIDENCE/prepared-report"
APP_SQL="$ROOT/.github/ci/prepared-recovery-app.sql"
PROVIDER_SQL="$ROOT/.github/ci/prepared-recovery-provider.sql"

note() { bash "$CI" note "$@"; }
die() { printf 'prepared-lane: %s\n' "$*" >&2; exit 2; }
# One selection's BLOCKED row: the name is the selection and the reason is a sentence this file
# words itself, so no child text and no database answer is ever reprinted.
cblocked() { bash "$CI" blocked "prepared-recovery-check-$1=$2"; }

# The one successful line each selection must produce. The scoped SQL asserts every count it prints,
# so the passing row is a constant here rather than a pattern matched against the database's answer.
want_line() {
  case "$1" in
    app)
      printf '%s\n' 'PREPARED_APP ok conversations=1 cases=1 receipts=1 intents=1 admissions=1 withdrawals=1 refusals=2 turns=0 handles=0 proofs=0'
      ;;
    provider) printf '%s\n' 'PREPARED_PROVIDER ok invocations=0 acceptances=0 checks=0 results=0' ;;
    *) die "check: expected app or provider: $1" ;;
  esac
}

# The private inputs are the previous steps' only handover; an absent one is a precondition, not a
# zero, so nothing is guessed.
load() {
  [ -f "$TOOLS_ENV" ] || bash "$CI" blocked 'prepared-recovery=the staged toolchain inputs are absent'
  [ -f "$DSN_FILE" ] || bash "$CI" blocked 'prepared-recovery=the private application and ledger pair is absent'
  # shellcheck disable=SC1090,SC1091 # the two 0600 files are this lane's own handover
  . "$TOOLS_ENV"
  # shellcheck disable=SC1090,SC1091
  . "$DSN_FILE"
}

run_lane() {
  local log="$EVIDENCE/stage-prepared-lane.log" rc=0 line
  load
  # A report directory an earlier run left behind is refused rather than emptied: the launcher reads
  # this path as this run's own evidence, and stale files must never stand in for it.
  [ ! -e "$REPORT" ] || die 'the private report directory of an earlier run is present; refusing to reuse it'
  mkdir -m 700 -- "$REPORT" || die 'the private report directory cannot be created'
  export PREPARED_EXPECTED_SHA PREPARED_TOOLCHAIN PREPARED_SDK_TARBALL
  export PREPARED_REPORT_DIR="$REPORT"
  export CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN="$PREPARED_APP_DSN"
  export CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN="$PREPARED_LEDGER_DSN"
  bash "$LAUNCHER" > "$log" 2>&1 || rc=$?
  chmod 600 "$log" 2>/dev/null || true
  # Only the launcher's own fixed verdict lines are forwarded, and only those it could have built
  # from its own constants: no child output is printed and no DSN is ever formatted.
  while IFS= read -r line; do
    case "$line" in
      'prepared-recovery: '*) : ;;
      *) continue ;;
    esac
    printf '%s\n' "$line"
    note "$line"
  done < "$log"
  note "stage  prepared-lane  exit=$rc  conversations-prepared-recovery.sh"
  return "$rc"
}

check() {
  local which="${1:-}" db='' sql='' want='' log='' token='' out='' rc=0
  # The selector is validated on its own, before anything of the handover is read.
  case "$which" in
    app|provider) : ;;
    *) die 'check: expected app or provider' ;;
  esac
  load
  # One case, after `load` and only by name: no `PREPARED_*_DB` is read before the files that define
  # it, and an absent one is a named precondition instead of `set -u`'s own message.
  case "$which" in
    app) db="${PREPARED_APP_DB:-}"; sql="$APP_SQL" ;;
    provider) db="${PREPARED_LEDGER_DB:-}"; sql="$PROVIDER_SQL" ;;
  esac
  want="$(want_line "$which")"
  log="$EVIDENCE/stage-prepared-check-$which.log"
  [ -n "$db" ] || cblocked "$which" 'the database this selection reads is absent from the private handover'
  [ -n "${PREPARED_CONTAINER:-}" ] && [ -n "${PREPARED_PG_USER:-}" ] \
    && [ -n "${PREPARED_PG_PASSWORD:-}" ] \
    || cblocked "$which" 'the container or the credential of this readback is absent'
  command -v docker > /dev/null 2>&1 || cblocked "$which" 'no docker client is installed'
  [ -f "$sql" ] || cblocked "$which" 'the scoped SQL of this selection is absent'
  docker exec -i -e PGPASSWORD="$PREPARED_PG_PASSWORD" "$PREPARED_CONTAINER" \
    psql -h 127.0.0.1 -U "$PREPARED_PG_USER" -d "$db" -X -q -A -t -v ON_ERROR_STOP=1 -f - \
    < "$sql" > "$log" 2>&1 || rc=$?
  chmod 600 "$log" 2>/dev/null || true
  # Only the exact line this file fixes for this selection counts: no arbitrary row the database could
  # print is accepted in its place.
  out="$(grep -Fx -- "$want" "$log" 2>/dev/null | head -n 1)"
  if [ "$rc" != 0 ] || [ "$out" != "$want" ]; then
    note "stage  prepared-check-$which  exit=$rc"
    token="$(sed -n 's/.*prepared-\(app\|provider\): \([a-z-]\{1,40\}\).*/\2/p' "$log" | head -n 1)"
    # Only the tokens the two checked-in SQL files raise may be reprinted, and only these: any other
    # text reduces to the fixed sentence.
    case "$token" in
      case-count|conversation-count|receipt-count|intent-count|binding|receipt-binding|admission) ;;
      intent-lifecycle|withdrawal|refusals|blocks|writes) ;;
      tables-absent|issuance-invocations|issuance-acceptances|proof-invocations|proof-results) ;;
      *) cblocked "$which" 'the read-only comparison did not hold' ;;
    esac
    cblocked "$which" "the read-only comparison did not hold (prepared-$which: $token)"
  fi
  printf '%s\n' "$out"
  note "stage  prepared-check-$which  exit=0"
  note "prepared-readback  $which  $out"
}

case "${1:-}" in
  run) run_lane ;;
  check) check "${2:-}" ;;
  ''|-h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' ;;
  *) die "unknown mode: ${1:-}" ;;
esac
