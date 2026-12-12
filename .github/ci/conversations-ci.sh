#!/usr/bin/env bash
# conversations-ci.sh — helper for .github/workflows/conversations-verification.yml.
#   assert-head | run <stage> -- <cmd...> | note <text...> | setup-tools [--tsc] | db-seeded |
#   db-api | venv-lint <reqs> | sdk-pack | isolated | blocked <name>=<reason>... | aggregate
# `run` captures stdout+stderr privately, prints the stage, the shell-escaped command and the exit
# code, appends one manifest row and returns that code: captured output may hold addresses and
# passwords, so it is never printed and never uploaded. sdk-in-namespace is the private half of
# `isolated` and is not called from the workflow.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
EVIDENCE="${EVIDENCE_DIR:-${RUNNER_TEMP:-/tmp}/conversations-ci-evidence-k7q2}"
NODE_WANT='22.24.0'; NPM_WANT='10.9.9'; PNPM_WANT='10.12.1'; TSC_WANT='5.8.3'; PY_WANT='3.12.16'
PG_WANT='postgres@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6'
SHM_WANT=536870912
mkdir -p "$EVIDENCE"; chmod 700 "$EVIDENCE"

hex() { od -An -N6 -tx1 /dev/urandom | tr -d ' \n'; }
manifest() { printf '%s\n' "$*" | tee -a "$EVIDENCE/manifest.tsv" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
note() { manifest "note  $*"; }
die() { printf '%s\n' "$*" >&2; exit 2; }
standing() { manifest "selection  $1  $2  $3"; printf '%s [%s] %s\n' "$2" "$1" "$3" >&2; }
usage() { sed -n '2,5p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//'; }

run() {
  local stage="$1" log rendered rc=0
  shift; [ "${1:-}" = '--' ] || die 'run: expected <stage> -- <cmd...>'
  shift; [ "$#" -ge 1 ] || die 'run: no command'
  log="$EVIDENCE/stage-$stage.log"; rendered="$(printf '%q ' "$@")"
  "$@" > "$log" 2>&1 || rc=$?; chmod 600 "$log" 2>/dev/null || true
  manifest "stage  $stage  exit=$rc  $rendered"; printf 'stage=%s exit=%s\ncommand=%s\n' "$stage" "$rc" "$rendered"
  return "$rc"
}

assert_head() {
  local head runner
  head="$(git -C "$ROOT" rev-parse HEAD)"
  [ -n "${GITHUB_SHA:-}" ] || die 'assert-head: GITHUB_SHA is not set'
  [ "$head" = "$GITHUB_SHA" ] || die "assert-head: HEAD $head is not the workflow revision $GITHUB_SHA"
  runner="${ImageOS:-unknown}/${ImageVersion:-unknown}"
  printf 'repository=%s\nref=%s\nevent=%s\nhead=%s\narch=%s\nkernel=%s\ngit=%s\nrunner.image=%s\n' \
    "${GITHUB_REPOSITORY:-}" "${GITHUB_REF:-}" "${GITHUB_EVENT_NAME:-}" "$head" "$(uname -m)" \
    "$(uname -sr)" "$(git --version | cut -d' ' -f3)" "$runner"
  manifest "checkout  $head  repo=${GITHUB_REPOSITORY:-}  ref=${GITHUB_REF:-}  arch=$(uname -m)  kernel=$(uname -sr)  git=$(git --version | cut -d' ' -f3)  runner=$runner"
}

npm_install() { npm install --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --prefix "$1" "$2"; }

setup_tools() {
  local want_tsc=0 pnpm_home="$RUNNER_TEMP/pnpm-$PNPM_WANT" tsc_home="$RUNNER_TEMP/tsc-$TSC_WANT" tsc
  [ "${1:-}" != '--tsc' ] || want_tsc=1
  { [ "$(node --version)" = "v$NODE_WANT" ] && [ "$(npm --version)" = "$NPM_WANT" ]; } \
    || die "setup-tools: node/npm are not $NODE_WANT / $NPM_WANT"
  npm_install "$pnpm_home" "pnpm@$PNPM_WANT"
  [ "$("$pnpm_home/node_modules/.bin/pnpm" --version)" = "$PNPM_WANT" ] || die 'setup-tools: pnpm is not the pin'
  [ -z "${GITHUB_PATH:-}" ] || printf '%s\n' "$pnpm_home/node_modules/.bin" >> "$GITHUB_PATH"
  if [ "$want_tsc" = 1 ]; then
    npm_install "$tsc_home" "typescript@$TSC_WANT"; tsc="$tsc_home/node_modules/.bin/tsc"
    [ "$("$tsc" --version)" = "Version $TSC_WANT" ] || die "setup-tools: tsc is not $TSC_WANT"
    case "$(readlink -f "$tsc")" in "$ROOT"/*) die 'setup-tools: tsc resolves inside the checkout' ;; esac
  fi
  manifest "tools  node=$(node --version)  npm=$(npm --version)  pnpm=$PNPM_WANT@$pnpm_home  tsc=$([ "$want_tsc" = 1 ] && printf '%s' "$TSC_WANT" || printf absent)"
}

db_seeded() {
  local identity
  run seeded-pull -- docker pull postgres:16-alpine
  identity="$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{join .RepoDigests ","}}' postgres:16-alpine)"
  manifest "existing-seeded-image  $identity  arch=$(uname -m)  shm=default-64MiB-not-measured"
  note 'the existing seeded lane keeps the mutable postgres:16-alpine and dockerd default 64 MiB /dev/shm; the pinned 512 MiB lane is separate'
  run seeded-postgres -- pnpm --filter @teekirol/db verify:postgres
}

db_api() {
  local name user='conversations_ci' db='conversations_ci' secret
  name="conversations-ci-pg-$(hex)"; secret="$(hex)$(hex)"
  (
    local identity shm port dsn ready=1 cleanup_status attempt ready_status docker_client docker_server compose
    # shellcheck disable=SC2329 # reached only through the EXIT trap below
    cleanup() { docker rm -fv "$name" > /dev/null 2>&1 || true; }
    trap 'cleanup_status=$?; cleanup; exit "$cleanup_status"' EXIT
    trap 'exit 130' INT; trap 'exit 143' TERM
    docker_client="$(docker version --format '{{.Client.Version}}')"
    docker_server="$(docker version --format '{{.Server.Version}}')"
    compose="$(docker compose version --short 2>/dev/null || docker compose version 2>/dev/null | awk '{print $NF}')"
    manifest "docker  client=$docker_client  server=$docker_server  compose=$compose"
    run pull-pinned-image -- docker pull --platform linux/amd64 "$PG_WANT"
    identity="$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{join .RepoDigests ","}}' "$PG_WANT")"
    manifest "pinned-image  $identity"
    case "$identity" in *'linux/amd64'*"${PG_WANT#*@}"*) : ;; *) die "db-api: the observed image is not the pinned linux/amd64 digest: $identity" ;; esac
    docker run -d --name "$name" --platform linux/amd64 --shm-size 512m -e POSTGRES_USER="$user" \
      -e POSTGRES_PASSWORD="$secret" -e POSTGRES_DB="$db" -p '127.0.0.1::5432' "$PG_WANT" > /dev/null
    shm="$(docker inspect --format '{{.HostConfig.ShmSize}}' "$name")"
    [ "$shm" = "$SHM_WANT" ] || die "db-api: .HostConfig.ShmSize is $shm, expected $SHM_WANT"
    port="$(docker port "$name" 5432/tcp | head -n 1)"; port="${port##*:}"
    case "$port" in ''|*[!0-9]*) die 'db-api: no dynamic loopback port was published' ;; esac
    manifest "api-db  $PG_WANT  arch=linux/amd64  shm_bytes=$shm  port=$port"
    # Readiness is the container's own loopback psql: `psql -h 127.0.0.1` runs inside the pinned
    # container and needs no published port. The migration and the API suite then run on the host
    # against the dynamic port that container published on 127.0.0.1; that is a different endpoint.
    for ((attempt = 0; attempt < 90; attempt++)); do
      docker exec -e PGPASSWORD="$secret" "$name" psql -h 127.0.0.1 -U "$user" -d "$db" -tAc 'select 1' > /dev/null 2>&1 && { ready=0; break; }
      sleep 1
    done
    # The readiness row is allowlisted: verdict, bounded window and probe shape only.
    if [ "$ready" = 0 ]; then ready_status=answered; else ready_status='no-answer'; fi
    manifest "api-db-readiness  $ready_status  failed_probes=$attempt  window=90s  probe=psql-select-1-loopback"
    [ "$ready" = 0 ] || die 'db-api: the pinned container never answered psql on its own loopback endpoint'
    # Both variables below are exported into the named command and never spelled as arguments, so the
    # printed and recorded command carries no password and the manifest carries no DSN.
    dsn="postgresql://$user:$secret@127.0.0.1:$port/$db?schema=public"
    DATABASE_URL="$dsn" run api-migrate -- pnpm --filter @teekirol/db db:migrate:deploy
    TEST_DATABASE_URL="$dsn" run api-test -- pnpm --filter @teekirol/api test
  )
}

venv_lint() {
  local req="${1:?venv-lint: expected the requirements file}" venv="$EVIDENCE/venv-lint"
  local site="$venv/lib/python3.12/site-packages" python="$venv/bin/python"
  [ -f "$req" ] || die "venv-lint: no requirements file at $req"
  [ "$(python -c 'import sys;print("%d.%d.%d"%sys.version_info[:3])')" = "$PY_WANT" ] || die "venv-lint: python is not $PY_WANT"
  rm -rf "$venv" "$EVIDENCE/wheelhouse"; mkdir -p "$EVIDENCE/wheelhouse"; python -m venv "$venv"
  [ -d "$site" ] || die 'venv-lint: the environment has no python3.12 site-packages'
  run pip-download -- env PYTHONPATH= PIP_CONFIG_FILE=/dev/null "$python" -m pip download --require-hashes --only-binary=:all: --disable-pip-version-check -r "$req" -d "$EVIDENCE/wheelhouse"
  run pip-install -- env PYTHONPATH= PIP_CONFIG_FILE=/dev/null "$python" -m pip install --no-index --find-links "$EVIDENCE/wheelhouse" --require-hashes --disable-pip-version-check -r "$req"
  PYTHONPATH="$site" "$python" - <<'PY'
import sys, yaml, openapi_spec_validator as v
print(f"python={sys.version.split()[0]} site={sys.path[1]} validator={getattr(v, '__version__', 'unknown')} pyyaml={yaml.__version__}")
PY
  printf '%s\n%s\n' "$python" "$site" > "$EVIDENCE/lint-paths.txt"
  manifest "venv-lint  python=$python  site=$site  requires=$req"
}

# The independent openapi-lint.sh gate, using only the dedicated venv's interpreter and site-packages.
lint_installed() {
  local paths="$EVIDENCE/lint-paths.txt" python site
  python="$(sed -n 1p "$paths")"; site="$(sed -n 2p "$paths")"
  manifest "lint-artifact  $1  sha256=$(sha256sum "$1" | cut -d' ' -f1)"
  env -u PYTHONHOME PYTHONPATH="$site" CONVERSATIONS_OPENAPI_LINT_PYTHON="$python" \
    CONVERSATIONS_OPENAPI_LINT_PYTHONPATH="$site" CONVERSATIONS_OPENAPI_LINT_NODE=node \
    bash "$ROOT/tests/acceptance/conversations/openapi-lint.sh" --artifact "$1" --package-dir "$2"
}

sdk_pack() {
  local pkg="$ROOT/packages/conversations" tarball meta files sha openapi
  run sdk-tests -- pnpm --filter @teekirol/conversations test
  rm -rf "$EVIDENCE/pack" "$EVIDENCE/packed"; mkdir -p "$EVIDENCE/pack"
  tarball="$(cd "$pkg" && npm pack --ignore-scripts --pack-destination "$EVIDENCE/pack" | tail -n 1)"
  tarball="$EVIDENCE/pack/${tarball##*/}"; [ -f "$tarball" ] || die 'sdk-pack: npm pack produced no tarball'
  printf '%s\n' "$tarball" > "$EVIDENCE/sdk-tarball.txt"
  tar -xzf "$tarball" -C "$EVIDENCE" --one-top-level=packed
  cmp "$EVIDENCE/packed/package/openapi/v1.yaml" "$pkg/openapi/v1.yaml"
  # shellcheck disable=SC2016 # the template literal belongs to the Node program, not to this shell
  meta="$(node -e 'const m=require(process.argv[1]);process.stdout.write(`${m.name} ${m.version}`)' "$EVIDENCE/packed/package/package.json")"
  files="$(tar -tzf "$tarball" | wc -l | tr -d ' ')"
  sha="$(sha256sum "$tarball" | cut -d' ' -f1)"; openapi="$(sha256sum "$pkg/openapi/v1.yaml" | cut -d' ' -f1)"
  printf 'name=%s version=%s files=%s\n' "${meta% *}" "${meta#* }" "$files"
  manifest "sdk-pack  name=${meta% *}  version=${meta#* }  files=$files  tarball=$tarball  tarball_sha256=$sha  openapi_sha256=$openapi"
  run openapi-lint-packed -- lint_installed "$EVIDENCE/packed/package/openapi/v1.yaml" "$EVIDENCE/packed/package"
}

# Constant root-side shell: loopback up only, then drop to the numeric identity with no supplementary
# groups, no capabilities and no new privileges before `env -i "$@"`. Nothing in it is built from
# arguments or the environment, and sudo never has to preserve one.
# shellcheck disable=SC2016 # the dollar references are the confined shell's own, expanded there
ROOT_SETUP='set -eu
ip link set lo up
uid="$1"; gid="$2"; shift 2
case "$uid$gid" in *[!0-9]*) echo "isolated: non-numeric identity" >&2; exit 1 ;; esac
exec /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups --bounding-set=-all --no-new-privs /usr/bin/env -i "$@"'

# Launcher: unique marker, cleared first. No marker means no attestation, so the named BLOCKED exit
# stands and there is no unrestricted fallback; when it exists the confined exit code is preserved.
isolated() {
  local tarball uid gid marker rc=0
  tarball="$(cat "$EVIDENCE/sdk-tarball.txt" 2>/dev/null || true)"
  [ -n "$tarball" ] && [ -f "$tarball" ] || die 'isolated: no packed tarball has been recorded'
  uid="$(id -u)"; gid="$(id -g)"; marker="$EVIDENCE/isolation-attest-$(hex)"
  rm -rf "$EVIDENCE/isolation"; rm -f "$marker"
  mkdir -p "$EVIDENCE/isolation/home" "$EVIDENCE/isolation/tmp"
  sudo -n true 2>/dev/null \
    || blocked 'egress-isolation=passwordless sudo is unavailable, so no confined namespace can be entered'
  sudo -n /usr/bin/unshare --net -- /bin/true 2>/dev/null \
    || blocked 'egress-isolation=the network namespace could not be created, so the confined run cannot be entered'
  sudo -n /usr/bin/unshare --net -- /bin/bash -c "$ROOT_SETUP" _ "$uid" "$gid" "PATH=$PATH" \
    "HOME=$EVIDENCE/isolation/home" "TMPDIR=$EVIDENCE/isolation/tmp" "RUNNER_TEMP=$RUNNER_TEMP" \
    /bin/bash "$ROOT/.github/ci/conversations-ci.sh" sdk-in-namespace "$marker" "$tarball" || rc=$?
  [ -f "$marker" ] || { standing egress-isolation BLOCKED 'the namespace attestation marker was never created'; return 2; }
  manifest "isolation  ATTESTED  marker=$(basename "$marker")  confined_exit=$rc"
  return "$rc"
}

# `/proc/net/ipv6_route` has no header line and, in a bare network namespace, holds at most ::1/128 on
# lo plus the kernel's own unreachable defaults: an all-zero destination, prefix 00 and flags 00200200
# on lo. An empty table is fine too. Any record naming another device, or one that could carry a
# packet off the host, is an egress route and fails here.
ipv6_no_egress_route() {
  awk 'NF == 0 { next }
       $1 == "00000000000000000000000000000001" && $2 == "80" && $10 == "lo" { next }
       $1 == "00000000000000000000000000000000" && $2 == "00" && $9 == "00200200" && $10 == "lo" { next }
       { exit 1 }' /proc/net/ipv6_route
}

# The unprivileged lab: loopback is the only interface, neither family has an egress route, and a
# bounded Node round trip on 127.0.0.1 earns the marker. No marker, no confined evidence.
sdk_in_namespace() {
  local marker="$1" tarball="$2" consumer python dev links='' rc=0
  [ "$(id -u)" != 0 ] || die 'sdk-in-namespace: refusing to run privileged'
  for dev in /sys/class/net/*; do links+="${dev##*/} "; done
  [ "$links" = 'lo ' ] || die "sdk-in-namespace: interfaces are ${links:-none}, expected loopback only"
  [ "$(wc -l < /proc/net/route)" -le 1 ] \
    || die 'sdk-in-namespace: an IPv4 route exists in the isolated namespace'
  ipv6_no_egress_route \
    || die 'sdk-in-namespace: an IPv6 egress route exists in the isolated namespace'
  node -e 'const net=require("node:net");const server=net.createServer((c)=>{c.end("ok")});const timer=setTimeout(()=>{console.error("no loopback answer");process.exit(1)},15000);server.listen(0,"127.0.0.1",()=>{const client=net.connect(server.address().port,"127.0.0.1");let seen="";client.on("data",(d)=>{seen+=d});client.on("error",()=>process.exit(1));client.on("end",()=>{clearTimeout(timer);server.close();process.exit(seen==="ok"?0:1)})});' \
    || die 'sdk-in-namespace: the bounded loopback TCP round trip failed'
  printf 'CONVERSATIONS_EGRESS_ISOLATION_ATTESTED lo-only no-egress-route loopback-tcp-ok\n'
  : > "$marker"; chmod 600 "$marker"
  export npm_config_cache="$TMPDIR/npm-cache"; mkdir -p "$npm_config_cache"
  python="$(sed -n 1p "$EVIDENCE/lint-paths.txt")"; log="$EVIDENCE/stage-sdk-offline-consumer.log"
  # `run` keeps the consumer's stdout and stderr private, prints and records the stage, the safe
  # command and its exit, and that exit is what this stage returns: a precondition refusal (2) is not
  # reported as an assertion failure (1), and neither is replaced by the launcher's own status.
  run sdk-offline-consumer -- env "TSC=$RUNNER_TEMP/tsc-$TSC_WANT/node_modules/.bin/tsc" \
    bash "$ROOT/tests/acceptance/conversations/offline-consumer.sh" "$tarball" --keep-consumer-dir || rc=$?
  [ "$rc" = 0 ] || {
    printf 'sdk-in-namespace: the offline install failed with exit %s; its output stayed private\n' "$rc" >&2
    return "$rc"
  }
  consumer="$(sed -n 's/^CONVERSATIONS_OFFLINE_CONSUMER_DIR=//p' "$log" | tail -n 1)"
  case "$consumer" in /*) : ;; *) die 'sdk-in-namespace: no absolute consumer directory was printed' ;; esac
  consumer="$(readlink -f -- "$consumer")"
  case "$consumer" in "$ROOT"|"$ROOT"/*) die 'sdk-in-namespace: the install landed inside the checkout' ;; esac
  [ -f "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" ] || die 'sdk-in-namespace: no installed OpenAPI'
  manifest "sdk-consumer  $consumer  outside_checkout=yes  openapi=installed"
  run namespace-parity -- node --test "$ROOT/tests/acceptance/conversations/packaging-artifact-parity.test.mjs"
  CONVERSATIONS_HTTP_CONSUMER_DIR="$consumer" CONVERSATIONS_HTTP_PYTHON="$python" \
    run namespace-matcher -- node --test "$ROOT/tests/acceptance/conversations/contract-response-matcher.test.mjs"
  run namespace-openapi-lint -- lint_installed "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" \
    "$consumer/node_modules/@teekirol/conversations"
  CONVERSATIONS_OFFLINE_CONSUMER_DIR="$consumer" \
    run namespace-cli -- node --test "$ROOT/tests/acceptance/conversations/offline-cli-journey.test.mjs"
}

blocked() {
  [ "$#" -ge 1 ] || die 'blocked: expected <name>=<reason>...'
  local entry
  for entry in "$@"; do
    case "$entry" in *=*) : ;; *) die "blocked: \"$entry\" is not <name>=<reason>" ;; esac
    printf 'BLOCKED [%s] %s\n' "${entry%%=*}" "${entry#*=}" >&2
    manifest "selection  ${entry%%=*}  BLOCKED  exit=2  ${entry#*=}"
  done
  exit 2
}

aggregate() {
  printf 'BLOCKED [aggregate-gate] the full Conversations gate is not run by this hosted lane.\n' >&2
  standing scope-and-bootstrap PAUSED "this lane does not run that group's own matrix; its stopped session-namespace and cross-owner checks stay uninvoked"
  standing proof-race UNMAPPED 'this tree has no approved mapping for that group; nothing is invoked'
  standing mounted-page-append DEFERRED 'the d06d17d-only subset stays deferred elsewhere, outside this lane'
  standing proof-retry-deadline DEFERRED 'the d06d17d-only subset stays deferred elsewhere, outside this lane'
  blocked \
    'aggregate-gate=pnpm test:conversations is UNRUN, not approximated: this workflow has no mounted lab, no migrated app/ledger pair and no provisioned selection' \
    'coach-approved-frozen-inputs=the approved frozen Coach input.json and adjudicated.json are unavailable in this tree' \
    'pilot-and-team=neither the Pilot nor the Team mounted inputs are provisioned here' \
    'pinned-compatible-build=the pinned compatible commit fb133fac83ee3a0bf977ce887a1039f0cdeb02fa is in this history, but a separate built checkout of it with its own dist is not provisioned here' \
    'old-cutover-image=the old cutover lane assumes the mutable postgres:16-alpine image and its unmeasured default 64 MiB /dev/shm' \
    'egress-isolated-app-ledger=no migrated app/ledger pair, no AI wheels and no signed loopback assistant exist here' \
    'booking-independent-counts=those counts are only required with its shared fixture, which is not provisioned'
}

# Explicit dispatch: no name is resolved to a function at runtime, so nothing else in this file can be
# reached from the command line.
main() {
  local command="${1:-}"
  [ "$#" -eq 0 ] || shift
  case "$command" in
    ''|-h|--help) usage; return 0 ;;
    assert-head) assert_head "$@" ;;
    run) run "$@" ;;
    note) note "$@" ;;
    setup-tools) setup_tools "$@" ;;
    db-seeded) db_seeded "$@" ;;
    db-api) db_api "$@" ;;
    venv-lint) venv_lint "$@" ;;
    sdk-pack) sdk_pack "$@" ;;
    isolated) isolated "$@" ;;
    sdk-in-namespace) sdk_in_namespace "$@" ;;
    blocked) blocked "$@" ;;
    aggregate) aggregate "$@" ;;
    *) die "conversations-ci: unknown subcommand \"$command\"" ;;
  esac
}

main "$@"
