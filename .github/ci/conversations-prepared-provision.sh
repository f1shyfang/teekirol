#!/usr/bin/env bash
# conversations-prepared-provision.sh — the pinned, private application and ledger pair.
#
#   bash .github/ci/conversations-prepared-provision.sh bwrap   # provide bubblewrap, outside only
#   bash .github/ci/conversations-prepared-provision.sh up      # provision the pair
#   bash .github/ci/conversations-prepared-provision.sh stop    # remove this lane's container
#
# `up` is the small host step the prepared-recovery job needs before it dispatches the lane. It pulls
# the already pinned `postgres@sha256:38fc…` linux/amd64 image once and then runs it with
# `--pull=never`, on the proven private relay's shape: one dynamically published literal loopback
# port, a 512 MiB /dev/shm, a random synthetic user and password, a fresh `prepared_app` database,
# `createdb prepared_ledger`, no volume and no data retained anywhere. The application store is then
# migrated by the repository's own `pnpm --filter @teekirol/db db:migrate:deploy` (the filter level,
# because the root wrapper reads a `.env` this lane never writes), the fixture ledger DDL is applied
# with the image's own psql, and readiness, the two distinct databases and the exact number of
# available migrations are all read back before anything is dispatched.
#
# `stop` removes only the container this run generated and labeled, by the full ID that a conclusive
# enumeration of that exact name returned; a Docker error is reported unverified, keeps the ownership
# marker for a retry and returns nonzero. `up` keeps the pair alive for the steps that follow and
# removes it itself if it fails; the job calls `stop` unconditionally afterwards.
#
# No DSN, password, log, host path, fixture identifier or container name reaches the manifest: the
# private inputs are written once to `prepared-dsn.env` (0600) for the lane to source, and only
# counts, verdicts and exit codes are recorded.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
CI="$ROOT/.github/ci/conversations-ci.sh"
EVIDENCE="${EVIDENCE_DIR:-${RUNNER_TEMP:-/tmp}/conversations-ci-evidence-k7q2}"

PG='postgres@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6'
SHM_WANT=536870912
# The one daemon endpoint this step may use: the same fixed local Unix socket, reached through the
# shared helper's empty private config directory, that the launcher and the lane's readback use.
DOCKER_SOCKET='unix:///var/run/docker.sock'
APP_DB='prepared_app'
LEDGER_DB='prepared_ledger'
LEDGER_SQL="$ROOT/tests/acceptance/conversations/fixture-issuance-ledger.sql"
CONTAINER_FILE="$EVIDENCE/prepared-container"
DSN_FILE="$EVIDENCE/prepared-dsn.env"
# The one ownership mark this lane puts on its container: the generated name, as the label's value,
# so an enumeration can ask for this run's own resource and never for a neighbour's.
LABEL_KEY='teekirol-prepared-recovery'
NAME_RE='^conversations-prepared-pg-[0-9a-f]{12}$'

note() { bash "$CI" note "$@"; }
die() { printf 'prepared-provision: %s\n' "$*" >&2; exit 2; }
hex() { od -An -N6 -tx1 /dev/urandom | tr -d ' \n'; }

# Every pair operation below — the pull, the run, the field readbacks, the psql sessions, the
# enumeration and the removal — goes through the shared helper's one private transport, so the
# container this step creates, reads and disposes of is the one the launcher later enters and no
# ambient host, context or certificate can select another engine in between.
drun() { bash "$CI" prepared-docker -- "$@"; }

# One read-only statement on the image's own loopback endpoint, printed without a header.
dpsql() {
  local db="$1" sql="$2"
  drun exec -e PGPASSWORD="$secret" "$name" \
    psql -h 127.0.0.1 -U "$user" -d "$db" -X -q -A -t -c "$sql"
}

# ---------------------------------------------------------------------------- bubblewrap, outside
bwrap_mode() {
  if command -v bwrap > /dev/null 2>&1; then
    note 'prepared-bwrap  present=yes  source=runner'
    return 0
  fi
  # The launcher's own tool, installed outside the boundary only. There is no fallback inside: if
  # this leaves bwrap absent, the lane scores a visible blocked precondition and nothing runs.
  if command -v apt-get > /dev/null 2>&1 && command -v sudo > /dev/null 2>&1; then
    sudo apt-get update -qq > /dev/null 2>&1 || true
    sudo apt-get install -y --no-install-recommends bubblewrap > /dev/null 2>&1 || true
  fi
  if command -v bwrap > /dev/null 2>&1; then
    note 'prepared-bwrap  present=yes  source=install'
  else
    note 'prepared-bwrap  present=no  the lane will report a blocked precondition'
  fi
}

# ------------------------------------------------------------------------------------------ up
up() {
  local name secret user identity shm port ready=1 attempt=0 available='' applied='' present='' rc=0

  command -v docker > /dev/null 2>&1 || die 'no docker client is installed'
  [ -S "${DOCKER_SOCKET#unix://}" ] || die 'the fixed local Docker Unix socket is absent'
  [ -f "$LEDGER_SQL" ] || die 'the fixture ledger DDL is absent'
  mkdir -p "$EVIDENCE"
  chmod 700 "$EVIDENCE"
  # A marker an earlier attempt left behind names a container that may still exist. It is never
  # overwritten here: `stop` settles it first, so a retry in the same evidence directory cannot lose
  # the only record of the resource it owns.
  [ ! -e "$CONTAINER_FILE" ] \
    || die 'the marker of an earlier container is present; stop must settle it before another start'

  name="conversations-prepared-pg-$(hex)"
  [[ $name =~ $NAME_RE ]] || die 'the generated container name is not the required strict form'
  secret="$(hex)$(hex)"
  user="prepared_$(hex)"
  # shellcheck disable=SC2329 # reached only through the EXIT trap below
  cleanup() {
    rc=$?
    if [ "$rc" != 0 ]; then stop_pair || true; fi
    exit "$rc"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf '%s\n' "$name" > "$CONTAINER_FILE"
  chmod 600 "$CONTAINER_FILE"

  # One pull by the pinned name through that same transport, one container that may not pull anything
  # of its own, and the pinned identity read back through the prepared inspector rather than the
  # ambient client.
  bash "$CI" run prepared-pull -- prepared_docker pull --platform linux/amd64 "$PG"
  identity="$(bash "$CI" prepared-inspect-postgres)" \
    || die 'the pinned image is not the requested identity'
  note "prepared-image  $identity"

  drun run -d --name "$name" --label "$LABEL_KEY=$name" --pull=never --platform linux/amd64 \
    --shm-size 512m \
    -e POSTGRES_USER="$user" -e POSTGRES_PASSWORD="$secret" -e POSTGRES_DB="$APP_DB" \
    -p '127.0.0.1::5432' "$PG" > /dev/null
  shm="$(drun inspect --format '{{.HostConfig.ShmSize}}' "$name")"
  [ "$shm" = "$SHM_WANT" ] || die '.HostConfig.ShmSize is not the pinned 512 MiB'
  # The whole of `docker port` must be one literal loopback binding before it is split: a wildcard,
  # a second binding or a second line is a refusal, not a port to prefer.
  port="$(drun port "$name" 5432/tcp)" || die 'the published binding cannot be read'
  [[ $port =~ ^127\.0\.0\.1:[0-9]{1,5}$ ]] \
    || die 'the published binding is not exactly one 127.0.0.1:<port> port'
  port="${port##*:}"
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((10#$port <= 65535)) \
    || die 'the published loopback port is not a usable port'
  note "prepared-db  platform=linux/amd64  shm_bytes=$shm  published=loopback-dynamic  pair=fresh"

  # Readiness is the container's own loopback psql, and the lane then dials the dynamic port this
  # container published on the host's 127.0.0.1 — a different endpoint, bridged by the private relay.
  for ((attempt = 0; attempt < 90; attempt++)); do
    drun exec -e PGPASSWORD="$secret" "$name" \
      psql -h 127.0.0.1 -U "$user" -d "$APP_DB" -tAc 'select 1' > /dev/null 2>&1 \
      && { ready=0; break; }
    sleep 1
  done
  note "prepared-db-readiness  $([ "$ready" = 0 ] && printf answered || printf 'no-answer')  failed_probes=$attempt  window=90s"
  [ "$ready" = 0 ] || die 'the pinned container never answered psql on its own loopback endpoint'

  drun exec -e PGPASSWORD="$secret" "$name" createdb -h 127.0.0.1 -U "$user" "$LEDGER_DB" \
    || die 'the fixture ledger database could not be created'
  present="$(dpsql "$APP_DB" "SELECT count(*) FROM pg_database WHERE datname IN ('$APP_DB','$LEDGER_DB') AND datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)")"
  [ "$present" = 2 ] || die 'the pair is not two distinct databases of this synthetic user'
  note "prepared-databases  count=2  distinct=yes  owner=synthetic  retained=no"

  # The repository's own migration command, at the filter level so no `.env` is needed. The DSN is
  # exported into the child and never spelled as an argument, so neither the printed command nor the
  # manifest row can carry it.
  DATABASE_URL="postgresql://$user:$secret@127.0.0.1:$port/$APP_DB?schema=public" \
    bash "$CI" run prepared-migrate -- pnpm --filter @teekirol/db db:migrate:deploy

  available="$(find "$ROOT/packages/db/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
  applied="$(dpsql "$APP_DB" 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')"
  case "$available" in ''|*[!0-9]*) die 'the migration directory could not be counted' ;; esac
  [ "$available" = "$applied" ] || die 'the application store does not carry every available migration'
  note "prepared-migrate  applied=$applied  available=$available  exit=0"

  drun exec -i -e PGPASSWORD="$secret" "$name" \
    psql -h 127.0.0.1 -U "$user" -d "$LEDGER_DB" -X -q -v ON_ERROR_STOP=1 -f - \
    < "$LEDGER_SQL" > "$EVIDENCE/stage-prepared-ledger.log" 2>&1 || rc=$?
  chmod 600 "$EVIDENCE/stage-prepared-ledger.log" 2>/dev/null || true
  note "prepared-ledger  tables=4  exit=$rc"
  [ "$rc" = 0 ] || die 'the fixture ledger DDL did not apply'

  # The lane's private inputs, written once: it sources these instead of receiving them as arguments.
  {
    printf 'PREPARED_CONTAINER=%q\n' "$name"
    printf 'PREPARED_PG_USER=%q\n' "$user"
    printf 'PREPARED_PG_PASSWORD=%q\n' "$secret"
    printf 'PREPARED_APP_DB=%q\n' "$APP_DB"
    printf 'PREPARED_LEDGER_DB=%q\n' "$LEDGER_DB"
    printf 'PREPARED_APP_DSN=%q\n' "postgresql://$user:$secret@127.0.0.1:$port/$APP_DB"
    printf 'PREPARED_LEDGER_DSN=%q\n' "postgresql://$user:$secret@127.0.0.1:$port/$LEDGER_DB"
  } > "$DSN_FILE"
  chmod 600 "$DSN_FILE"
  note 'prepared-provision  exit=0  dbs=2  migrations=exact'
}

# ---------------------------------------------------------------------------------------- stop
# Absence is only ever concluded from a successful enumeration of this run's own name. A Docker that
# answers with an error leaves the container's existence unknown, so nothing is claimed, the ownership
# marker is kept for a retry and the step returns nonzero. Only the container this lane named and
# labeled is ever removed, and only by the full immutable ID that enumeration returned.
#
# The trap calls `stop || true`, so errexit is disabled for the whole function: every unverified
# branch therefore returns on its own line. A status left to errexit would fall through to the next
# step, which could drop the only ownership evidence this run has and report an unexamined container
# as absent. `unverified` keeps its reason and, when there is one, the raw Docker status, both as
# bounded tokens.
unverified() {
  local reason="$1" status="${2:-}" row
  row="prepared-cleanup  container=unverified  dbs=unverified  exit=2  reason=$reason"
  case "$status" in ''|*[!0-9]*) : ;; *) row="$row  docker=$status" ;; esac
  note "$row"
  printf 'prepared-provision: the removal is unverified (%s); the marker is retained\n' "$reason" >&2
  return 2
}

stop_pair() {
  local name='' ids='' id='' count=0 rc=0 owner=''
  # The credentials never outlive the step, whatever the container's state turns out to be.
  rm -f -- "$DSN_FILE"
  if [ ! -f "$CONTAINER_FILE" ]; then
    note 'prepared-cleanup  container=absent  dbs=none  exit=0  reason=no-marker'
    return 0
  fi
  name="$(cat -- "$CONTAINER_FILE" 2>/dev/null || true)"
  [[ $name =~ $NAME_RE ]] || { unverified marker; return; }
  # The enumeration asks for this run's exact name and nothing else, before any label is consulted,
  # so a Docker error leaves the container unknown rather than absent.
  ids="$(drun ps -aq --no-trunc --filter "name=^/$name\$" 2>/dev/null)" \
    || { rc=$?; unverified enumeration "$rc"; return; }
  for id in $ids; do
    [[ $id =~ ^[0-9a-f]{64}$ ]] || { unverified enumeration-format; return; }
    count=$((count + 1))
  done
  [ "$count" -le 1 ] || { unverified enumeration-count; return; }
  if [ "$count" = 0 ]; then
    note 'prepared-cleanup  container=absent  dbs=none  exit=0  reason=enumerated'
    rm -f -- "$CONTAINER_FILE"
    return 0
  fi
  # The owner is read back from the full immutable ID before anything is removed: this run's name and
  # this run's label. A same-name row carrying another label, a missing label or a Docker that cannot
  # answer is an unverified owner mismatch — never a conclusive absence.
  owner="$(drun inspect --format "{{.Name}} {{index .Config.Labels \"$LABEL_KEY\"}}" "$id" 2>/dev/null)" \
    || { rc=$?; unverified inspection "$rc"; return; }
  [ "$owner" = "/$name $name" ] || { unverified owner-mismatch; return; }
  rc=0
  drun rm -fv "$id" > /dev/null 2>&1 || rc=$?
  if [ "$rc" != 0 ]; then
    note "prepared-cleanup  container=remove-failed  dbs=retained  exit=$rc  reason=removal"
    return 2
  fi
  note 'prepared-cleanup  container=removed  dbs=discarded  volumes=none  exit=0  reason=removal'
  rm -f -- "$CONTAINER_FILE"
}

# The same fixture-owner check the launcher's exit handler uses runs first on the workflow's
# always-run path. Dispose of the database handover even if child cleanup needs another retry.
stop() {
  local fixture_status=0 pair_status=0
  bash "$CI" prepared-fixture-cleanup || fixture_status=$?
  stop_pair || pair_status=$?
  [ "$fixture_status" = 0 ] || return "$fixture_status"
  return "$pair_status"
}

case "${1:-}" in
  bwrap) bwrap_mode ;;
  up) up ;;
  stop) stop ;;
  ''|-h|--help) sed -n '2,24p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' ;;
  *) die "unknown mode: ${1:-}" ;;
esac
