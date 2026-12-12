#!/usr/bin/env bash
# conversations-prepared-lane.sh — dispatch the boundary, then compare the two stores it used.
#
#   bash .github/ci/conversations-prepared-lane.sh identity
#   bash .github/ci/conversations-prepared-lane.sh run
#   bash .github/ci/conversations-prepared-lane.sh check app
#   bash .github/ci/conversations-prepared-lane.sh check provider
#
# `identity` records the candidate commit and the native identifiers this runner reports: a hosted run
# keeps its own Actions run, attempt, job, repository and server, and a local invocation is labeled
# local instead of borrowing them. `run` sources the private inputs the earlier steps wrote (0600: the
# commit, the staged toolchain, the packed archive and the two DSNs), gives the launcher a fresh
# private report directory and runs it once. The launcher's own fixed lines are the only child-visible
# text that reaches the job log and the manifest, each matched here as a whole against the vocabulary
# below; its raw stdout and stderr stay in a private log beside the report.
#
# `check` is one read-only `docker exec psql` on the image's own loopback endpoint, applied to the
# scoped SQL this repository checks in — `prepared-recovery-app.sql` for the application tuple,
# `prepared-recovery-provider.sql` for the provider ledger. Each check is its own process and its own
# transaction, and must print the one line this file fixes for that selection. Docker's transport
# status, psql's own status and the comparison verdict are recorded apart in one bounded row, so an
# unavailable connection (2), an executed assertion that failed (1) and a lost readback are never
# reported as each other.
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

# The tool versions and the check count the launcher attests, spelled here so its VERSIONS and SUBSET
# lines are matched as complete literals instead of by shape.
VERSIONS_WANT='node=22.24.0 npm=10.9.9 pnpm=10.12.1 python=3.12.16 fastapi=0.115.12 uvicorn=0.34.2 pyyaml=6.0.4 tsc=5.8.3'
CHECKS_WANT=66

# Every file whose digest the launcher may publish, and nothing else: the compiled inputs it binds,
# the relay, its own file and the staged archive. These are repository-relative names the launcher
# measures, so no host path can be paired with a digest here.
DIGEST_PATHS=(
  'apps/api/dist/main.js'
  'apps/api/dist/conversations/provision.js'
  'apps/api/dist/conversations/database-url.js'
  'packages/conversations/dist/cli/main.js'
  'packages/conversations/openapi/v1.yaml'
  'tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs'
  'tests/acceptance/conversations/retention-prepared-issuance-acceptance.mjs'
  'tests/acceptance/conversations/offline-consumer.sh'
  '.github/ci/conversations-prepared-relay.py'
  '.github/ci/conversations-prepared-recovery.sh'
  'bundle/teekirol-conversations.tgz'
)

# The one daemon endpoint this lane may read through: the fixed local Unix socket, reached through the
# shared helper's empty private config directory, so a readback cannot land on a daemon the launcher
# never entered and no ambient host, context or certificate can redirect it.
DOCKER_SOCKET='unix:///var/run/docker.sock'

note() { bash "$CI" note "$@"; }
die() { printf 'prepared-lane: %s\n' "$*" >&2; exit 2; }
drun() { bash "$CI" prepared-docker -- "$@"; }

# One selection's whole outcome, as a single bounded row: Docker's transport status, psql's own status
# and the comparison verdict stay apart, and the exit is the one this process is about to return.
cstatus() {
  local row="selection=$1  docker=$2  transport=$3  psql=$4  assertion=$5  exit=$6"
  [ -z "${7:-}" ] || row="$row  token=$7"
  printf 'prepared-check: %s\n' "$row"
  note "prepared-check  $row"
}

# A status a child can return as bash reports it: one bounded decimal in 0..255.
bounded() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 3 ] || return 1
  [ "$((10#$1))" -le 255 ] || return 1
  return 0
}

digest_path_known() {
  local candidate="$1" known
  for known in "${DIGEST_PATHS[@]}"; do
    if [ "$candidate" = "$known" ]; then return 0; fi
  done
  return 1
}

# The complete set of reasons the launcher may report. Anything else is not a token this lane knows,
# so a line carrying it is not forwarded and not recorded.
reason_known() {
  case "$1" in
    app-slot-absent|app-slot-address|app-slot-port) : ;;
    ledger-slot-absent|ledger-slot-address|ledger-slot-port) : ;;
    tool|relay-python|expected-sha|git|checkout|checkout-dirty|sha-mismatch|compiled|sealed|sealed-after-child) : ;;
    toolchain|toolchain-tool|toolchain-target|bundle|report-dir|work-dir|relay-start|relay-close|fixture-claim|cleanup) : ;;
    slot-database|slot-port|port-flag|port-conflict|timeout|usage|sandbox|confined|engine-pre-entry|engine-protocol|engine-status-mismatch) : ;;
    docker|runtime|postgres|pair|pair-label|pair-state|pair-image|pair-shm|pair-port) : ;;
    acl|secrets|stage|stage-link) : ;;
    preflight|env|network|privacy|root|ns|markers|env-file) : ;;
    dsn|dsn-slot|dsn-address|dsn-port|dsn-database|identity) : ;;
    port-busy|port-open|relay) : ;;
    version-node|version-npm|version-pnpm|version-python|version-awk) : ;;
    version-fastapi|version-uvicorn|version-pyyaml|version-tsc) : ;;
    sdk-install|sdk-unexpected|consumer|yaml|subset-precondition|subset|assertions) : ;;
    *) return 1 ;;
  esac
  return 0
}

# One public line of the launcher, after its fixed prefix, accepted only as one of these complete
# forms: each is this lane's own literal, or an enum with a bounded number, or an allowlisted digest.
# There is no prefix rule, so nothing the launcher might append can ride along with a known form.
public_text() {
  local text="$1" path=''
  case "${text%% *}" in
    ATTEST)
      [[ $text =~ ^ATTEST\ sha=[0-9a-f]{40}\ checkout=bound-readonly$ ]] || return 1
      ;;
    INPUTS)
      [[ $text =~ ^INPUTS\ compiled=[1-9][0-9]{0,2}\ digests=sha256$ ]] || return 1
      ;;
    SEALED)
      # The sealed-copy pass, once before the boundary is entered and once after it exits: the phase is
      # one of these two tokens, the count is the allowlist's own length, and only a matched verdict is
      # a line this lane accepts — a difference is the launcher's own BLOCKED reason instead.
      [[ $text =~ ^SEALED\ phase=(staged|after-child)\ files=${#DIGEST_PATHS[@]}\ digests=sha256\ verdict=matched$ ]] \
        || return 1
      ;;
    ENGINE)
      [[ $text =~ ^ENGINE\ exit=(0|[1-9][0-9]{0,2})\ phase=(configured|entered|relay|stores|sdk|subset|ended)\ outcome=(pre-entry|protocol|status-mismatch|timeout-or-kill|exited)$ ]] \
        || return 1
      bounded "${BASH_REMATCH[1]}" || return 1
      ;;
    CLEANUP)
      [[ $text =~ ^CLEANUP\ child=(absent|removed|unverified|unrun)\ relay=(closed|unverified|unrun)\ material=(removed|unverified|unrun)$ ]] \
        || return 1
      ;;
    DIGEST)
      [[ $text =~ ^DIGEST\ path=[A-Za-z0-9._/-]{1,120}\ sha256=[0-9a-f]{64}$ ]] || return 1
      path="${text#DIGEST path=}"; path="${path%% sha256=*}"
      digest_path_known "$path" || return 1
      ;;
    RUNTIME)
      [[ $text =~ ^RUNTIME\ id=sha256:[0-9a-f]{64}\ platform=linux/amd64\ ref=pinned$ ]] || return 1
      ;;
    POSTGRES)
      [[ $text =~ ^POSTGRES\ id=sha256:[0-9a-f]{64}\ platform=linux/amd64\ ref=pinned$ ]] || return 1
      ;;
    PAIR)
      [[ $text =~ ^PAIR\ container=[a-z0-9-]{1,64}\ state=running\ image=pinned\ shm=536870912\ port=loopback$ ]] \
        || return 1
      ;;
    BOUNDARY)
      [ "$text" = 'BOUNDARY configured=yes runtime=pinned platform=linux/amd64 pull=never network=none ipc=none root=readonly cap_drop=ALL no_new_privs=1 uid=65532 env=cleared mounts=repo,tools,bundle,relay,secrets' ] || return 1
      ;;
    TOPOLOGY)
      [ "$text" = 'TOPOLOGY relay=private-unix-socket inside=127.0.0.1' ] || return 1
      ;;
    VERSIONS)
      [ "$text" = "VERSIONS $VERSIONS_WANT" ] || return 1
      ;;
    NETWORK)
      [ "$text" = 'NETWORK interfaces=lo ipv4_egress=none ipv6_egress=none loopback=ok no_new_privs=1 capabilities=zero' ] || return 1
      ;;
    ROOT)
      [ "$text" = 'ROOT root=readonly mounts=readonly tmpfs=bounded' ] || return 1
      ;;
    NS)
      [ "$text" = 'NS ipc=private pid=private' ] || return 1
      ;;
    DSN)
      [ "$text" = 'DSN slots=2 loopback=same port=matched databases=prepared' ] || return 1
      ;;
    IDENTITY)
      [ "$text" = 'IDENTITY app=prepared_app ledger=prepared_ledger' ] || return 1
      ;;
    MARKERS)
      [ "$text" = 'MARKERS docker_socket=absent sentinel=absent github_env=absent env_file=absent' ] || return 1
      ;;
    PORTS)
      [ "$text" = 'PORTS app=free ai=free db=free closed_before_relay=yes' ] || return 1
      ;;
    SDK_INSTALL)
      # Two forms and only two. The first is the exact literal the boundary prints when it stops
      # before the install started, so no number stands in for a stage that never ran; the second is
      # a status the launcher measured, one bounded decimal with the two consumer and contract
      # verdicts beside it. A mixed form — `unrun` for one field and a measured value for another —
      # matches neither line whole.
      if [ "$text" = 'SDK_INSTALL exit=unrun consumer=absent yaml=unrun' ]; then
        return 0
      fi
      [[ $text =~ ^SDK_INSTALL\ exit=(0|[1-9][0-9]{0,2})\ consumer=(outside-repo|absent)\ yaml=(matched|unmatched|unrun)$ ]] \
        || return 1
      bounded "${BASH_REMATCH[1]}" || return 1
      ;;
    SUBSET)
      if [ "$text" = "SUBSET exit=0 assertions=$CHECKS_WANT/$CHECKS_WANT verdict=subset-passed" ]; then
        return 0
      fi
      if [[ $text =~ ^SUBSET\ exit=([0-9]{1,3})\ verdict=(subset-failed|unscored)$ ]]; then
        bounded "${BASH_REMATCH[1]}" || return 1
        return 0
      fi
      [ "$text" = 'SUBSET verdict=unrun' ] || return 1
      ;;
    VERDICT)
      [ "$text" = 'VERDICT PASSED' ] || return 1
      ;;
    BLOCKED|FAILED)
      [[ $text =~ ^(BLOCKED|FAILED)\ reason=[a-z0-9]+(-[a-z0-9]+)*$ ]] || return 1
      reason_known "${text#* reason=}" || return 1
      ;;
    *) return 1 ;;
  esac
  return 0
}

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

# The diagnostics the two checked-in SQL files raise, each only for the selection that runs it: a
# provider token in the application readback is not a failure this lane can name, and a token outside
# both files is no verdict at all.
token_known() {
  case "$1:$2" in
    app:case-count|app:conversation-count|app:receipt-count|app:intent-count) : ;;
    app:binding|app:receipt-binding|app:admission|app:intent-lifecycle) : ;;
    app:withdrawal|app:refusals|app:blocks|app:writes) : ;;
    provider:tables-absent|provider:issuance-invocations|provider:issuance-acceptances) : ;;
    provider:proof-invocations|provider:proof-results) : ;;
    *) return 1 ;;
  esac
  return 0
}

# The private inputs are the previous steps' only handover; an absent one is a precondition, not a
# zero, so nothing is guessed. `LOAD_REASON` is this file's own sentence for the caller's row.
load() {
  if [ ! -f "$TOOLS_ENV" ]; then
    LOAD_REASON='the staged toolchain inputs are absent'
    return 2
  fi
  if [ ! -f "$DSN_FILE" ]; then
    LOAD_REASON='the private application and ledger pair is absent'
    return 2
  fi
  # shellcheck disable=SC1090,SC1091 # the two 0600 files are this lane's own handover
  . "$TOOLS_ENV"
  # shellcheck disable=SC1090,SC1091
  . "$DSN_FILE"
}

# The candidate commit and the runner's native identity. A hosted run must present the whole set, the
# runner's own literal boolean and every field exactly; a local invocation says so and claims no run,
# attempt, repository or server.
iinvalid() {
  note "prepared-job  sha=unverified  repo=unverified  server=unverified  run=unverified  attempt=unverified  job=prepared-recovery  verdict=invalid  reason=$1"
  printf 'prepared-job: verdict=invalid reason=%s\n' "$1" >&2
  exit 2
}

identity() {
  local sha='' field='' count=0 run='' attempt='' job='' repo='' server='' url=''
  sha="$(git -C "$ROOT" rev-parse --verify HEAD 2>/dev/null || true)"
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || iinvalid commit
  for field in GITHUB_RUN_ID GITHUB_RUN_ATTEMPT GITHUB_JOB GITHUB_REPOSITORY GITHUB_SERVER_URL \
    GITHUB_SHA; do
    [ -z "${!field:-}" ] || count=$((count + 1))
  done
  if [ "$count" = 0 ]; then
    # Local provenance is what an absent native context leaves and nothing else: a runner that says
    # it is hosted without naming its run is refused, never relabeled local.
    [ -z "${GITHUB_ACTIONS:-}" ] || iinvalid actions
    note "prepared-job  sha=$sha  repo=local  server=local  run=local  attempt=local  job=prepared-recovery  verdict=local"
    printf 'prepared-job sha=%s repo=local server=local run=local attempt=local job=prepared-recovery verdict=local\n' \
      "$sha"
    return 0
  fi
  # A partial set is neither hosted nor local: it is refused rather than half-reported.
  [ "$count" = 6 ] || iinvalid partial
  # Beside the whole identifier set, the hosted claim needs the runner's own literal `true`: no other
  # value of the native boolean is a hosted run this lane can name.
  [ "${GITHUB_ACTIONS:-}" = 'true' ] || iinvalid actions
  run="${GITHUB_RUN_ID:-}"; attempt="${GITHUB_RUN_ATTEMPT:-}"
  job="${GITHUB_JOB:-}"; repo="${GITHUB_REPOSITORY:-}"; server="${GITHUB_SERVER_URL:-}"
  [[ $run =~ ^[1-9][0-9]{0,19}$ ]] || iinvalid run-id
  [[ $attempt =~ ^[1-9][0-9]{0,3}$ ]] || iinvalid attempt
  [ "$job" = 'prepared-recovery' ] || iinvalid job
  [[ $repo =~ ^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$ ]] || iinvalid repository
  [ "$server" = 'https://github.com' ] || iinvalid server
  [ "${GITHUB_SHA:-}" = "$sha" ] || iinvalid sha
  url="$server/$repo/actions/runs/$run/attempts/$attempt"
  note "prepared-job  sha=$sha  repo=$repo  server=$server  run=$run  attempt=$attempt  job=prepared-recovery  url=$url  verdict=hosted"
  printf 'prepared-job sha=%s repo=%s server=%s run=%s attempt=%s job=prepared-recovery url=%s verdict=hosted\n' \
    "$sha" "$repo" "$server" "$run" "$attempt" "$url"
}

run_lane() {
  local log="$EVIDENCE/stage-prepared-lane.log" rc=0 line text rejected=0 saw_inputs=0
  local path='' sha='' complete=1 digests=matched
  local sealed_before=0 sealed_after=0 cleanup_ok=0 cleanup=matched
  local -A seen=()
  # Both slots the launcher needs, and the pair it inspects, start empty in this scope before the
  # private files are sourced, so an ambient value in the runner's environment cannot stand in for a
  # field the handover omits.
  local PREPARED_APP_DSN='' PREPARED_LEDGER_DSN='' PREPARED_CONTAINER=''
  # The handover is a precondition of the run, named here by this lane's own sentence.
  load || bash "$CI" blocked "prepared-recovery=$LOAD_REASON"
  # An absent or empty slot is one fixed reason per slot, stated before anything exists for the run:
  # no report directory, no stage log and no launcher invocation. The value itself is never printed
  # or recorded, only the sentence naming which slot the handover lacks.
  [ -n "$PREPARED_APP_DSN" ] \
    || bash "$CI" blocked 'prepared-recovery=the private handover carries no application DSN'
  [ -n "$PREPARED_LEDGER_DSN" ] \
    || bash "$CI" blocked 'prepared-recovery=the private handover carries no ledger DSN'
  # The pair the handover names is exported to the launcher, and only in the one shape this lane
  # accepts: a generated sibling of the container the provision step created and labeled.
  [[ ${PREPARED_CONTAINER:-} =~ ^conversations-prepared-pg-[0-9a-f]{12}$ ]] \
    || bash "$CI" blocked 'prepared-recovery=the private handover names no generated pair container'
  # A report directory an earlier run left behind is refused rather than emptied: the launcher reads
  # this path as this run's own evidence, and stale files must never stand in for it.
  [ ! -e "$REPORT" ] || die 'the private report directory of an earlier run is present; refusing to reuse it'
  mkdir -m 700 -- "$REPORT" || die 'the private report directory cannot be created'
  export PREPARED_EXPECTED_SHA PREPARED_TOOLCHAIN PREPARED_SDK_TARBALL
  export PREPARED_REPORT_DIR="$REPORT"
  export CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN="$PREPARED_APP_DSN"
  export CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN="$PREPARED_LEDGER_DSN"
  export PREPARED_CONTAINER
  # With job control disabled, Bash starts an async child with INT ignored. Reset the
  # dispositions before exec so the launcher can catch INT and TERM and run its cleanup.
  # Remember the first signal even if it arrives before the launcher PID is available.
  local child='' cancelled=0 pending=''
  forward() {
    [ "$cancelled" = 0 ] || return 0
    case "$1" in INT) cancelled=130 ;; TERM) cancelled=143 ;; esac
    if [ -n "$child" ]; then
      kill -s "$1" "$child" 2>/dev/null || true
    else
      pending="$1"
    fi
  }
  trap 'forward INT' INT
  trap 'forward TERM' TERM
  env --default-signal=INT,TERM bash "$LAUNCHER" > "$log" 2>&1 &
  child=$!
  if [ -n "$pending" ]; then kill -s "$pending" "$child" 2>/dev/null || true; fi
  # A trap can interrupt wait while the launcher is still cleaning up. Keep waiting
  # for that same child before reading its evidence.
  while :; do
    rc=0
    wait "$child" || rc=$?
    if [ "$cancelled" = 0 ] || ! kill -0 "$child" 2>/dev/null; then break; fi
  done
  child=''
  chmod 600 "$log" 2>/dev/null || true
  # Only the launcher's own lines are forwarded, and only as complete forms `public_text` accepts: no
  # child output is printed, no DSN is ever formatted and an unknown or extended line earns nothing.
  while IFS= read -r line; do
    case "$line" in
      'prepared-recovery: '*) text="${line#prepared-recovery: }" ;;
      *) continue ;;
    esac
    if ! public_text "$text"; then
      rejected=$((rejected + 1))
      continue
    fi
    printf '%s\n' "$line"
    case "$text" in
      'DIGEST '*)
        path="${text#DIGEST path=}"; path="${path%% sha256=*}"
        sha="${text##* sha256=}"
        note "prepared-digest  path=$path  sha256=$sha"
        seen[$path]=$(( ${seen[$path]:-0} + 1 ))
        ;;
      'INPUTS '*) saw_inputs=1; note "$line" ;;
      'SEALED phase=staged '*) sealed_before=$((sealed_before + 1)); note "$line" ;;
      'SEALED phase=after-child '*) sealed_after=$((sealed_after + 1)); note "$line" ;;
      'CLEANUP child=removed relay=closed material=removed'|'CLEANUP child=absent relay=closed material=removed')
        cleanup_ok=$((cleanup_ok + 1)); note "$line" ;;
      *) note "$line" ;;
    esac
  done < "$log"
  # Once the launcher has stated its input count, every allowlisted file must be measured exactly
  # once: a missing or repeated digest is not the evidence the manifest claims to carry.
  if [ "$saw_inputs" = 1 ]; then
    for path in "${DIGEST_PATHS[@]}"; do
      [ "${seen[$path]:-0}" = 1 ] || complete=0
    done
  fi
  [ "$cancelled" = 0 ] || rc="$cancelled"
  if [ "$rc" = 0 ]; then
    if [ "$sealed_before" != 1 ] || [ "$sealed_after" != 1 ]; then complete=0; fi
    [ "$cleanup_ok" = 1 ] || cleanup=unverified
  fi
  [ "$complete" = 1 ] || digests='incomplete'
  if [ "$rejected" != 0 ] || [ "$complete" = 0 ] || [ "$cleanup" != matched ]; then
    note "prepared-output  verdict=rejected  lines=$rejected  digests=$digests  cleanup=$cleanup"
    printf 'prepared-lane: the launcher printed output this lane does not accept\n' >&2
    [ "$rc" != 0 ] || rc=2
    return "$rc"
  fi
  note "stage  prepared-lane  exit=$rc  conversations-prepared-recovery.sh"
  return "$rc"
}

check() {
  local which="${1:-}" db='' sql='' want='' log='' rc=0 marker='' transport='not-entered'
  local psql_state='not-entered' matches='' tokens='' line=''
  case "$which" in
    app|provider) : ;;
    *) cstatus unknown not-run not-entered not-entered unrun 2 selector; exit 2 ;;
  esac
  log="$EVIDENCE/stage-prepared-check-$which.log"
  if ! load; then
    cstatus "$which" not-run not-entered not-entered unrun 2 handover
    printf 'prepared-check: %s\n' "$LOAD_REASON" >&2
    exit 2
  fi
  # One case, after `load` and only by name: no `PREPARED_*_DB` is read before the files that define
  # it, and an absent one is a named precondition instead of `set -u`'s own message.
  case "$which" in
    app) db="${PREPARED_APP_DB:-}"; sql="$APP_SQL" ;;
    provider) db="${PREPARED_LEDGER_DB:-}"; sql="$PROVIDER_SQL" ;;
  esac
  want="$(want_line "$which")"
  if [ -z "$db" ]; then
    cstatus "$which" not-run not-entered not-entered unrun 2 database
    printf 'prepared-check: the database this selection reads is absent from the private handover\n' >&2
    exit 2
  fi
  if [ -z "${PREPARED_CONTAINER:-}" ] || [ -z "${PREPARED_PG_USER:-}" ] \
    || [ -z "${PREPARED_PG_PASSWORD:-}" ]; then
    cstatus "$which" not-run not-entered not-entered unrun 2 credential
    printf 'prepared-check: the container or the credential of this readback is absent\n' >&2
    exit 2
  fi
  if ! command -v docker > /dev/null 2>&1; then
    cstatus "$which" absent not-entered not-entered unrun 2 docker
    printf 'prepared-check: no docker client is installed\n' >&2
    exit 2
  fi
  # The fixed socket the shared transport names is a precondition of its own: a client beside an
  # ambient DOCKER_HOST would read a different engine than the one the fixture ran on.
  if [ ! -S "${DOCKER_SOCKET#unix://}" ]; then
    cstatus "$which" absent not-entered not-entered unrun 2 docker
    printf 'prepared-check: the fixed local Docker Unix socket is absent\n' >&2
    exit 2
  fi
  if [ ! -f "$sql" ]; then
    cstatus "$which" not-run not-entered not-entered unrun 2 sql
    printf 'prepared-check: the scoped SQL of this selection is absent\n' >&2
    exit 2
  fi
  # The command is this file's own fixed text, and it runs through the one private transport the
  # launcher entered its fixture through. It prints one anchored marker holding psql's real status and
  # then returns that same status, so a `docker exec` that never entered the command is told apart
  # from a psql that ran.
  rc=0
  drun exec -i -e PGPASSWORD="$PREPARED_PG_PASSWORD" "$PREPARED_CONTAINER" \
    sh -c 'psql -h 127.0.0.1 -U "$1" -d "$2" -X -q -A -t -v ON_ERROR_STOP=1 -f -
           status=$?
           printf "PREPARED_PSQL_STATUS %s\n" "$status"
           exit "$status"' prepared-check "$PREPARED_PG_USER" "$db" \
    < "$sql" > "$log" 2>&1 || rc=$?
  chmod 600 "$log" 2>/dev/null || true
  transport="$rc"
  marker="$(sed -n 's/^PREPARED_PSQL_STATUS \([0-9]\{1,3\}\)$/\1/p' "$log" | tail -n 1)"
  if [ -z "$marker" ]; then
    cstatus "$which" failed "$transport" not-entered unrun 2 docker-exec
    printf 'prepared-check: the container never entered the readback command\n' >&2
    exit 2
  fi
  if ! bounded "$marker"; then
    cstatus "$which" failed "$transport" not-entered unrun 2 docker-exec
    exit 2
  fi
  psql_state="$((10#$marker))"
  if [ "$psql_state" != "$transport" ]; then
    cstatus "$which" failed "$transport" "$psql_state" unrun 2 status-mismatch
    printf 'prepared-check: the transport status is not the status psql returned\n' >&2
    exit 2
  fi
  case "$psql_state" in
    0)
      # Only the exact line this file fixes for this selection counts, and it must be a whole line
      # present exactly once: no arbitrary row the database could print is accepted in its place.
      matches="$(grep -Fxc -- "$want" "$log" 2>/dev/null || true)"
      case "$matches" in ''|*[!0-9]*) matches=0 ;; esac
      if [ "$matches" = 1 ]; then
        printf '%s\n' "$want"
        cstatus "$which" exec 0 0 matched 0
        note "prepared-readback  $which  $want"
        return 0
      fi
      cstatus "$which" exec 0 0 mismatch 1 result
      printf 'prepared-check: the expected row is not present exactly once\n' >&2
      exit 1
      ;;
    2)
      # psql's own refusal: the connection is unavailable, so no comparison was made.
      cstatus "$which" exec 2 2 unrun 2 connection
      printf 'prepared-check: the readback connection is unavailable\n' >&2
      exit 2
      ;;
    3)
      # The SQL ran and raised. Only a diagnostic of this selection's own scope counts, and only as
      # the whole line psql printed for it: `ERROR:  prepared-<selection>: <token>`, with psql's own
      # `<stdin>:<line>:` prefix allowed in front of it. Any other text is an unclassified readback,
      # not a comparison verdict, and a second diagnostic beside the first is not one token this lane
      # can name.
      tokens=''
      while IFS= read -r line; do
        [[ $line =~ ^(psql:<stdin>:[0-9]{1,6}: )?ERROR:\ \ prepared-$which:\ ([a-z-]{1,40})$ ]] \
          || continue
        case "$tokens" in
          '') tokens="${BASH_REMATCH[2]}" ;;
          *) tokens='' ; break ;;
        esac
      done < "$log"
      if [ -z "$tokens" ] || ! token_known "$which" "$tokens"; then
        cstatus "$which" exec 3 3 unrun 2 unclassified
        printf 'prepared-check: the executed SQL failed in a way this lane does not recognise\n' >&2
        exit 2
      fi
      cstatus "$which" exec 3 3 mismatch 1 "$tokens"
      printf 'prepared-check: the executed SQL reported prepared-%s: %s\n' "$which" "$tokens" >&2
      exit 1
      ;;
    *)
      cstatus "$which" exec "$psql_state" "$psql_state" unrun 2 unexpected-status
      printf 'prepared-check: psql returned a status this lane does not classify\n' >&2
      exit 2
      ;;
  esac
}

case "${1:-}" in
  identity) identity ;;
  run) run_lane ;;
  check) check "${2:-}" ;;
  ''|-h|--help) sed -n '2,23p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' ;;
  *) die "unknown mode: ${1:-}" ;;
esac
