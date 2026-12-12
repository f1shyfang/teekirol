#!/usr/bin/env bash
# conversations-ci.sh — helper for .github/workflows/conversations-verification.yml.
#   assert-head | run <stage> -- <cmd...> | note <text...> | setup-tools [--tsc] | db-seeded |
#   db-api | inspect-pinned-postgres | prepared-docker -- <cmd...> | prepared-inspect-runtime |
#   prepared-inspect-postgres | prepared-pull-runtime | prepared-fixture-claim <name> |
#   prepared-fixture-cleanup | venv-lint <reqs> | sdk-pack | isolated |
#   blocked <name>=<reason>... | aggregate
# `run` captures stdout+stderr privately, prints the stage, the shell-escaped command and the exit
# code, appends one manifest row and returns that code: captured output may hold addresses and
# passwords, so it is never printed and never uploaded. sdk-in-namespace is the container half of
# `isolated`: `isolated` binds one read-only allowlist into a pinned, network-less container and runs
# that subcommand there. The workflow calls only the outer launcher.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
SELF="$ROOT/.github/ci/conversations-ci.sh"
EVIDENCE="${EVIDENCE_DIR:-${RUNNER_TEMP:-/tmp}/conversations-ci-evidence-k7q2}"
NODE_WANT='22.24.0'; NPM_WANT='10.9.9'; PNPM_WANT='10.12.1'; TSC_WANT='5.8.3'; PY_WANT='3.12.16'
PG_WANT='postgres@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6'
SHM_WANT=536870912
mkdir -p "$EVIDENCE"; chmod 700 "$EVIDENCE"

# The prepared fixture child's one ownership record, its one label and its one name. The record carries
# the generated name and nothing else — no path, no credential, no log — and only the two fixture
# commands below write it or clear it.
FIXTURE_OWNER="$EVIDENCE/prepared-fixture-owner"
FIXTURE_LABEL='teekirol-prepared-recovery-child'
FIXTURE_NAME_RE='^conversations-prepared-run-[0-9a-f]{12}$'
FIXTURE_DOCKER_TIMEOUT=30

hex() { od -An -N6 -tx1 /dev/urandom | tr -d ' \n'; }
manifest() { printf '%s\n' "$*" | tee -a "$EVIDENCE/manifest.tsv" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
note() { manifest "note  $*"; }
die() { printf '%s\n' "$*" >&2; exit 2; }
standing() { manifest "selection  $1  $2  $3"; printf '%s [%s] %s\n' "$2" "$1" "$3" >&2; }
usage() { sed -n '2,6p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//'; }

run() {
  local stage="$1" log rendered rc=0
  case "$stage" in ''|*[!a-z0-9-]*) die "run: stage name must match [a-z0-9-]+: $stage" ;; esac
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

# One allowlisted identity for exactly one inspected image: `inspect_image <ref> <docker command>`.
# The raw `docker image inspect` JSON is parsed by the pinned Node rather than by a Go template,
# because `join .RepoDigests` fails on clients that decode the field as []interface {}. The command is
# passed in, so the isolated lane reuses its own drun. The printed line keeps the old layout,
# `id os/arch refs`, but each field is rebuilt from validated values, and a refusal is one bounded
# token on stderr: the raw JSON never leaves this function.
inspect_image() {
  local ref="${1:?inspect-image: expected an image reference}"; shift
  [ "$#" -ge 1 ] || die 'inspect-image: expected the docker command to use: <ref> <docker|drun>'
  local json identity
  json="$("$@" image inspect "$ref" 2>/dev/null)" \
    || die "inspect-image: the image cannot be inspected: $ref"
  identity="$(printf '%s' "$json" | node -e "$(cat <<'JS'
"use strict";

// The digest, RepoDigest and reference forms this allowlist accepts: one algorithm, lowercase hex.
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ENTRY = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/;

function fail(token) {
  process.stderr.write("inspect-image: " + token + " " + process.argv[1] + "\n");
  process.exit(3);
}

// The names one official-library repository may carry in its RepoDigests. Anything outside that
// family, another registry or a namespaced repository, is only ever matched by its own spelling.
function acceptedNames(name) {
  let leaf = name;
  for (const prefix of ["docker.io/library/", "index.docker.io/library/", "library/"]) {
    if (leaf.startsWith(prefix)) { leaf = leaf.slice(prefix.length); break; }
  }
  if (leaf === "" || leaf.includes("/")) return [name];
  return [name, leaf, "docker.io/library/" + leaf, "library/" + leaf, "index.docker.io/library/" + leaf];
}

const ref = process.argv[1];
if (typeof ref !== "string" || ref === "") fail("no-reference");
let name = ref;
let pinned = null;
const at = ref.indexOf("@");
if (at !== -1) {
  if (ref.indexOf("@", at + 1) !== -1) fail("reference-at");
  name = ref.slice(0, at);
  pinned = ref.slice(at + 1);
  if (!DIGEST.test(pinned)) fail("reference-digest");
}
if (name.lastIndexOf(":") > name.lastIndexOf("/")) name = name.slice(0, name.lastIndexOf(":"));
if (name === "") fail("reference-name");

let parsed;
try {
  parsed = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
} catch (error) {
  fail("inspect-parse");
}
const images = Array.isArray(parsed) ? parsed : [parsed];
if (images.length !== 1) fail("inspect-count");
const image = images[0];
if (image === null || typeof image !== "object" || Array.isArray(image)) fail("inspect-shape");

if (typeof image.Id !== "string" || image.Id.length !== 71 || !DIGEST.test(image.Id)) fail("image-id");
const os = image.Os !== undefined ? image.Os : image.OS;
const arch = image.Architecture !== undefined ? image.Architecture : image.Arch;
if (os !== "linux") fail("image-os");
if (arch !== "amd64") fail("image-arch");
if (!Array.isArray(image.RepoDigests)) fail("repo-digests");

const names = new Set(acceptedNames(name));
const matched = [];
for (const entry of image.RepoDigests) {
  const parts = ENTRY.exec(typeof entry === "string" ? entry : "");
  if (parts === null || entry !== parts[0]) fail("repo-digest-entry");
  if (!names.has(parts[1])) continue;
  if (pinned !== null && parts[2] !== pinned) continue;
  matched.push(entry);
}
if (matched.length === 0) fail("repo-digest-absent");
matched.sort();
process.stdout.write(image.Id + " " + os + "/" + arch + " " + matched.join(",") + "\n");
JS
)" "$ref")" || die "inspect-image: the inspected image is not the requested identity: $ref"
  printf '%s\n' "$identity"
}

# The pinned PostgreSQL identity, through that one validator and nothing else: the prepared lane
# names this digest and starts it with `--pull=never`, so the image it runs is the image it inspected.
inspect_pinned_postgres() { inspect_image "$PG_WANT" docker; }

# The one private daemon transport every prepared host step uses: the runner's own local Docker Unix
# socket through an empty private config directory, with the ambient DOCKER_* routing and TLS names
# dropped first. Nothing is exported, so no host, context or certificate can redirect or wrap a
# prepared boundary, and no credential of the runner's Docker setup is read.
prepared_docker() {
  local config="$EVIDENCE/docker-config"
  mkdir -p "$config"; chmod 700 "$config"
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH -u DOCKER_TLS_CERTDIR \
    DOCKER_CONFIG="$config" docker --host unix:///var/run/docker.sock "$@"
}

# The pinned linux/amd64 runtime identity, through that same validator and that same transport: the
# prepared boundary runs exactly this digest with `--pull never`, so the image it enters is the image
# this line names.
prepared_inspect_runtime() { inspect_image "$RUNTIME_IMAGE" prepared_docker; }

# The pinned PostgreSQL identity, through that same validator and that same transport: the prepared
# pair the handover names runs exactly this image, and the launcher compares the container's own image
# ID with this line before it enters anything.
prepared_inspect_postgres() { inspect_image "$PG_WANT" prepared_docker; }

# The one cold-cache acquisition of the pinned runtime. The pull goes through that same private local
# transport, so its own Docker detail stays in one private stage log and the recorded row carries only
# the stage, that path-free command and its exit; a refused pull is one structured BLOCKED row with a
# fixed reason, and the stage row keeps Docker's own bounded status. The identity is then read back
# through the same validator and transport the launcher's `--pull never` boundary relies on: only the
# validated line is recorded, and an inspection refusal is one BLOCKED row, never raw output.
prepared_pull_runtime() {
  local identity
  run prepared-runtime-pull -- prepared_docker pull --platform linux/amd64 "$RUNTIME_IMAGE" \
    || blocked 'prepared-runtime=the pinned linux/amd64 runtime image could not be acquired from the public registry'
  identity="$(prepared_inspect_runtime 2>> "$EVIDENCE/stage-prepared-runtime-pull.log")" \
    || blocked 'prepared-runtime=the acquired linux/amd64 runtime image is not the pinned identity'
  manifest "prepared-runtime  $identity  platform=linux/amd64  pull=never"
}

# ------------------------------------------------- the prepared fixture child, in one owned place
# The launcher claims the record before it starts the container and settles it afterwards, and the
# workflow's always-run step runs the same cleanup when the launcher never reached its own teardown.

# One Docker call on the fixture's own private transport under a wall-clock bound of its own, so a
# wedged engine is one indeterminate result rather than a step that never returns.
fixture_docker() { timeout --kill-after=5 "$FIXTURE_DOCKER_TIMEOUT" bash "$SELF" prepared-docker -- "$@"; }

# One bounded outcome: a fixed state, a fixed reason and, when there is one, Docker's own status as a
# bounded decimal. The record's name, a Docker message and any path stay out of it, and the state is
# the only thing this prints on stdout for the caller to read.
fixture_result() {
  local state="$1" reason="$2" status="${3:-}"
  case "$status" in ''|*[!0-9]*) status='' ;; esac
  printf 'prepared-fixture: child=%s reason=%s%s\n' "$state" "$reason" "${status:+ docker=$status}" >&2
  manifest "prepared-fixture  child=$state  reason=$reason${status:+  docker=$status}"
  printf 'child=%s\n' "$state"
}

# One strict generated name, recorded exclusively before the container that carries it exists. A record
# already present is another attempt's unresolved ownership: it is never overwritten, so the retry that
# settles it still holds the only evidence of the child an earlier attempt started.
prepared_fixture_claim() {
  [ "$#" -eq 1 ] || die 'prepared-fixture-claim: expected one generated name'
  local name="$1" body=''
  [[ $name =~ $FIXTURE_NAME_RE ]] || die 'prepared-fixture-claim: the generated name is not the required strict form'
  ( set -o noclobber; printf '%s\n' "$name" > "$FIXTURE_OWNER" ) 2>/dev/null \
    || die 'prepared-fixture-claim: an unresolved ownership record is already present'
  chmod 600 "$FIXTURE_OWNER" 2>/dev/null \
    || die 'prepared-fixture-claim: the ownership record cannot be restricted to its owner'
  body="$(cat -- "$FIXTURE_OWNER" 2>/dev/null || true)"
  [ "$body" = "$name" ] || die 'prepared-fixture-claim: the ownership record does not carry this name'
}

# The one bounded cleanup. Only the container this record names, only by the full immutable ID that a
# conclusive enumeration of that exact generated name returned, and only after that ID's own name and
# this lane's own child label were read back from it. A removal is credited only when the same exact
# name and that same ID are both shown absent afterwards. Any Docker error, a second or malformed row, a
# foreign or unlabeled container and a record that cannot be read are indeterminate: exit 2, one fixed
# reason, and the record kept so a retry still owns the resource.
prepared_fixture_cleanup() {
  [ "$#" -eq 0 ] || die 'prepared-fixture-cleanup: no arguments'
  local name='' ids='' id='' count=0 owner='' rc=0 after='' byid=''
  [ ! -L "$FIXTURE_OWNER" ] || { fixture_result unverified marker; return 2; }
  if [ ! -e "$FIXTURE_OWNER" ]; then
    fixture_result absent no-record
    return 0
  fi
  [ -f "$FIXTURE_OWNER" ] || { fixture_result unverified marker; return 2; }
  name="$(cat -- "$FIXTURE_OWNER" 2>/dev/null || true)"
  [[ $name =~ $FIXTURE_NAME_RE ]] || { fixture_result unverified marker; return 2; }
  # The enumeration asks for this one exact name and nothing else, before any label is consulted, so a
  # Docker that cannot answer leaves the container unknown rather than absent.
  ids="$(fixture_docker ps -aq --no-trunc --filter "name=^/$name\$" 2>/dev/null)" \
    || { rc=$?; fixture_result unverified enumeration "$rc"; return 2; }
  for id in $ids; do
    [[ $id =~ ^[0-9a-f]{64}$ ]] || { fixture_result unverified enumeration-format; return 2; }
    count=$((count + 1))
  done
  [ "$count" -le 1 ] || { fixture_result unverified enumeration-count; return 2; }
  if [ "$count" = 0 ]; then
    rm -f -- "$FIXTURE_OWNER" || { fixture_result unverified marker-clear; return 2; }
    fixture_result absent enumerated
    return 0
  fi
  owner="$(fixture_docker inspect --format "{{.Name}} {{index .Config.Labels \"$FIXTURE_LABEL\"}}" "$id" 2>/dev/null)" \
    || { rc=$?; fixture_result unverified inspection "$rc"; return 2; }
  [ "$owner" = "/$name $name" ] || { fixture_result unverified owner-mismatch; return 2; }
  rc=0
  fixture_docker rm -fv "$id" > /dev/null 2>&1 || rc=$?
  [ "$rc" = 0 ] || { fixture_result unverified removal "$rc"; return 2; }
  # Both readbacks must be conclusive and empty: the exact name and the very ID that was removed.
  after="$(fixture_docker ps -aq --no-trunc --filter "name=^/$name\$" 2>/dev/null)" \
    || { rc=$?; fixture_result unverified verification "$rc"; return 2; }
  byid="$(fixture_docker ps -aq --no-trunc --filter "id=$id" 2>/dev/null)" \
    || { rc=$?; fixture_result unverified verification "$rc"; return 2; }
  [ -z "$after" ] || { fixture_result unverified still-present; return 2; }
  [ -z "$byid" ] || { fixture_result unverified still-present; return 2; }
  rm -f -- "$FIXTURE_OWNER" || { fixture_result unverified marker-clear; return 2; }
  fixture_result removed verified
  return 0
}

db_seeded() {
  local identity
  run seeded-pull -- docker pull postgres:16-alpine
  identity="$(inspect_image postgres:16-alpine docker)"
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
    identity="$(inspect_image "$PG_WANT" docker)"
    manifest "pinned-image  $identity"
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

# One pinned public runtime for the real installed-SDK checks. There is no alternative image: the
# boundary runs exactly this linux/amd64 digest, and an image that is not it is refused rather than
# substituted.
RUNTIME_IMAGE='ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486'

# The one line the host accepts as evidence. The child prints it once, after every precondition below
# has been read back from the kernel; the host matches it with `grep -Fxq`, so no partial, reordered or
# absent line can stand in for it.
ATTEST="CONVERSATIONS_EGRESS_ISOLATION_ATTESTED container=$RUNTIME_IMAGE lo-only no-egress-route loopback-tcp-ok uid=65532 gid=65532 caps=zero nnp=1 docker-socket-absent allowlist-only repo-ro root-ro"

# Container-side refusal: one bounded token the host matches against its own fixed list. It exits 2
# with no marker, and nothing is retried on the host.
preflight_fail() { printf 'PREFLIGHT %s\n' "$1" >&2; exit 2; }

# Every capability set this process holds must be present and empty: all five of the kernel's own
# /proc/self/status fields are counted, so a missing one fails here as well as a populated one.
capabilities_zero() {
  awk '$1 == "CapInh:" || $1 == "CapPrm:" || $1 == "CapEff:" || $1 == "CapBnd:" || $1 == "CapAmb:" {
         seen++
         if ($2 != "0000000000000000") bad = 1
       }
       END { if (seen != 5 || bad) exit 1; exit 0 }' /proc/self/status
}

# Every NoNewPrivs field the kernel reports must say 1, and at least one must be there.
no_new_privs() {
  awk '$1 == "NoNewPrivs:" { seen++; if ($2 != "1") bad = 1 }
       END { if (seen < 1 || bad) exit 1; exit 0 }' /proc/self/status
}

# `/proc/net/ipv6_route` has no header line and, in a container network namespace, holds at most ::1/128
# on lo plus the kernel's own unreachable defaults: an all-zero destination, prefix 00 and flags
# 00200200 on lo. An empty table is fine too. Any record naming another device, or one that could
# carry a packet off the host, is an egress route and fails here.
ipv6_no_egress_route() {
  awk 'NF == 0 { next }
       $1 == "00000000000000000000000000000001" && $2 == "80" && $10 == "lo" { next }
       $1 == "00000000000000000000000000000000" && $2 == "00" && $9 == "00200200" && $10 == "lo" { next }
       { exit 1 }' /proc/net/ipv6_route
}

# The outer half of the boundary. It builds one fresh private directory under RUNNER_TEMP holding a
# 0755 allowlist the container can read (the private parent stays 0700) and an empty Docker config
# directory the container never sees. Only that allowlist is bound into the container: the checkout,
# RUNNER_TEMP itself, the Git data, this evidence directory, the runner's reporting files and the
# daemon socket stay outside. The image is pulled once, by the pinned name, after the allowlist is staged.
isolated() (
  local tarball work stage repo config name sentinel log image_line npm_cli npm_root node_bin py_base
  local lint_python lint_site helper module absent rc=0
  local socket=/var/run/docker.sock
  tarball="$(cat "$EVIDENCE/sdk-tarball.txt" 2>/dev/null || true)"
  [ -n "$tarball" ] && [ -f "$tarball" ] \
    || blocked 'egress-isolation=the staged SDK tarball is unavailable'
  command -v docker > /dev/null 2>&1 \
    || blocked 'egress-isolation=no docker client is installed, so no container boundary can be entered'
  [ -S "$socket" ] \
    || blocked 'egress-isolation=the local Docker socket is not a Unix socket, so no container boundary can be entered'

  work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/conversations-sdk-docker.XXXXXXXX")"
  stage="$work/input"; repo="$stage/repo"; config="$work/config"
  sentinel="$work/sentinel-unmounted.txt"; name="conversations-sdk-$(hex)"
  # Every host daemon call below goes through this one explicitly local Unix socket and an empty
  # private config directory, with the runner's own DOCKER_* routing and TLS names dropped first, so
  # no ambient host, context or certificate can redirect or wrap this launcher. Nothing is exported:
  # the override lives only inside this subshell.
  drun() {
    env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
      -u DOCKER_TLS_CERTDIR DOCKER_CONFIG="$config" docker --host "unix://$socket" "$@"
  }
  # shellcheck disable=SC2329 # reached only through the EXIT trap below
  cleanup() { drun rm -f "$name" > /dev/null 2>&1 || true; rm -rf -- "$work"; }
  trap 'rc=$?; cleanup; exit "$rc"' EXIT
  trap 'exit 130' INT; trap 'exit 143' TERM
  mkdir -p "$config"; chmod 700 "$work" "$config"

  # ------------------------------------------------------------ the allowlist, as fresh copies only
  # The candidate repository is staged as its own subtree, /input/repo, so every toolchain this
  # launcher provides sits beside it instead of inside the prefix the staged scripts read as ROOT.
  mkdir -p "$repo/.github/ci" "$repo/tests/acceptance/conversations/lib" \
    "$repo/packages/conversations/openapi" "$stage/sdk" "$stage/node/bin" \
    "$stage/node/lib/node_modules" "$stage/tsc/bin" "$stage/python/bin" "$stage/python/lib"
  cp "$ROOT/.github/ci/conversations-ci.sh" "$repo/.github/ci/conversations-ci.sh"
  for helper in offline-consumer.sh openapi-lint.sh packaging-artifact-parity.test.mjs \
    contract-response-matcher.test.mjs offline-cli-journey.test.mjs; do
    cp "$ROOT/tests/acceptance/conversations/$helper" "$repo/tests/acceptance/conversations/$helper"
  done
  # The three modules the staged units import, and nothing else from lib.
  for module in contract-artifact contract-answers installed-artifact; do
    cp "$ROOT/tests/acceptance/conversations/lib/$module.mjs" "$repo/tests/acceptance/conversations/lib/$module.mjs"
  done
  # The candidate artifact keeps its path below the staged repository.
  cp "$ROOT/packages/conversations/openapi/v1.yaml" "$repo/packages/conversations/openapi/v1.yaml"
  cp "$tarball" "$stage/sdk/$(basename "$tarball")"

  # The npm package root is the parent of the bin directory holding the resolved npm CLI, so that CLI
  # is exactly <root>/bin/npm-cli.js; both the host resolution and the staged copy are read back.
  node_bin="$(readlink -f "$(command -v node)")"
  npm_cli="$(readlink -f "$(command -v npm)")"
  npm_root="$(cd "$(dirname "$npm_cli")/.." && pwd -P)"
  [ "$npm_cli" = "$npm_root/bin/npm-cli.js" ] \
    || die "isolated: the resolved npm CLI is not <root>/bin/npm-cli.js: $npm_cli"
  cp "$node_bin" "$stage/node/bin/node"; chmod 0755 "$stage/node/bin/node"
  cp -a "$npm_root" "$stage/node/lib/node_modules/npm"
  [ -f "$stage/node/lib/node_modules/npm/bin/npm-cli.js" ] \
    || die "isolated: the staged npm tree has no bin/npm-cli.js below $npm_root"
  ln -s ../lib/node_modules/npm/bin/npm-cli.js "$stage/node/bin/npm"

  # The standalone TypeScript compiler the outer stage installed, symlinked at bin/tsc.
  [ -d "$RUNNER_TEMP/tsc-$TSC_WANT/node_modules/typescript" ] \
    || die "isolated: no standalone TypeScript $TSC_WANT tree in the runner temp"
  cp -a "$RUNNER_TEMP/tsc-$TSC_WANT/node_modules/typescript" "$stage/typescript"
  ln -s ../../typescript/bin/tsc "$stage/tsc/bin/tsc"

  # The interpreter is the dedicated lint venv's own base binary, copied by its resolved path; its
  # standard library is the base prefix's, minus the host's site-packages, and the independently
  # staged lint site-packages is the only one this prefix resolves.
  lint_python="$(sed -n 1p "$EVIDENCE/lint-paths.txt")"
  lint_site="$(sed -n 2p "$EVIDENCE/lint-paths.txt")"
  [ -n "$lint_python" ] && [ -x "$lint_python" ] || die 'isolated: the lint interpreter is not recorded'
  [ -n "$lint_site" ] && [ -d "$lint_site" ] || die 'isolated: the lint site-packages are not recorded'
  py_base="$("$lint_python" -c 'import sys; print(sys.base_prefix)')"
  [ -f "$py_base/lib/python3.12/os.py" ] || die "isolated: no standard library at $py_base/lib/python3.12"
  cp "$(readlink -f "$lint_python")" "$stage/python/bin/python3.12"
  chmod 0755 "$stage/python/bin/python3.12"
  # That binary carries an absolute compiled libpython RUNPATH for
  # /opt/hostedtoolcache/Python/$PY_WANT/x64/lib, which does not exist in the container: the linker's
  # libpython is staged at /input/python/lib. An inherited LD_LIBRARY_PATH is not enough, because a
  # child may replace its whole environment (contract-artifact.mjs keeps only PATH and
  # PYTHONDONTWRITEBYTECODE), so the interpreter is reached through this fixed wrapper, which sets
  # the path itself and passes nothing else on. The raw binary keeps its staged path.
  printf '%s\n' '#!/bin/sh' 'export LD_LIBRARY_PATH=/input/python/lib' \
    'exec /input/python/bin/python3.12 "$@"' > "$stage/python/bin/python"
  chmod 0755 "$stage/python/bin/python"
  tar -C "$py_base/lib" --exclude='python3.12/site-packages' -cpf - python3.12 \
    | tar -C "$stage/python/lib" -xpf -
  cp -a "$py_base"/lib/libpython3.12.so* "$stage/python/lib/" 2> /dev/null || true
  cp -a "$lint_site" "$stage/site-packages"
  ln -s /input/site-packages "$stage/python/lib/python3.12/site-packages"

  chmod -R a+rX "$stage"; chmod 0755 "$stage"

  # ------------------------------------------------------------ one pinned image, by name only
  if ! drun image inspect "$RUNTIME_IMAGE" > /dev/null 2>&1; then
    run runtime-pull -- drun pull --platform linux/amd64 "$RUNTIME_IMAGE" \
      || blocked 'egress-isolation=the pinned linux/amd64 runtime image could not be acquired from the public registry'
  fi
  image_line="$(inspect_image "$RUNTIME_IMAGE" drun)"
  manifest "runtime-image  $image_line  platform=linux/amd64  pull=never  docker=unix:$socket"

  printf 'conversations-ci sentinel: this file is never mounted and must stay unreadable and unwritable\n' > "$sentinel"
  chmod 600 "$sentinel"

  # ------------------------------------------------------------ one bounded container, no fallback
  log="$EVIDENCE/stage-containment.log"
  drun run --name "$name" --rm \
    --platform linux/amd64 --pull never \
    --network none --ipc none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user 65532:65532 \
    --mount "type=bind,source=$stage,target=/input,readonly" \
    --tmpfs '/scratch:rw,nosuid,nodev,exec,uid=65532,gid=65532,mode=0700,size=128m' \
    --entrypoint /usr/bin/env "$RUNTIME_IMAGE" -i \
    PATH=/input/node/bin:/usr/bin:/bin HOME=/scratch/home TMPDIR=/scratch/tmp RUNNER_TEMP=/scratch \
    PYTHONPATH=/input/site-packages LD_LIBRARY_PATH=/input/python/lib \
    /bin/bash /input/repo/.github/ci/conversations-ci.sh sdk-in-namespace \
    "/input/sdk/$(basename "$tarball")" "$sentinel" \
    "$ROOT" "$EVIDENCE" "${GITHUB_ENV:-}" "${GITHUB_PATH:-}" "${GITHUB_OUTPUT:-}" \
    "${GITHUB_STEP_SUMMARY:-}" > "$log" 2>&1 || rc=$?
  chmod 600 "$log"

  # No marker means no attestation: the child's own output, the start failure or a missing
  # precondition all stay private, and only a bounded reason token is reported.
  if ! grep -Fxq "$ATTEST" "$log"; then
    # The optional token is read with sed, which succeeds when there is none, so a child that
    # printed no PREFLIGHT line cannot replace this BLOCKED row with a bare filter status.
    absent="$(sed -n 's/^PREFLIGHT \([a-z0-9-]\{1,40\}\)$/\1/p' "$log" | head -n 1)"
    manifest "selection  egress-isolation  BLOCKED  exit=2  the container boundary did not attest${absent:+ (preflight $absent)}"
    printf 'BLOCKED [egress-isolation] the pinned container boundary did not attest%s; its output stayed private\n' \
      "${absent:+ (preflight $absent)}" >&2
    exit 2
  fi
  manifest "isolation  $ATTEST  confined_exit=$rc"
  printf 'containment=%s\nisolation=ATTESTED uid=65532 gid=65532 network=none confined_exit=%s\n' \
    "$RUNTIME_IMAGE" "$rc"
  # Fixed stage statuses only, from the child's own stage rows and this file's list of stage names.
  # sed exits 0 with no match, so a log holding no known row leaves the child's exit untouched.
  sed -n 's/^stage=\([a-z0-9-]\{1,40\}\) \{1,2\}exit=\([0-9]\{1,3\}\)$/\1 \2/p' "$log" \
    | while read -r absent row; do
      case "$absent" in
        sdk-offline-consumer|namespace-parity|namespace-matcher|namespace-openapi-lint|namespace-cli) : ;;
        *) continue ;;
      esac
      manifest "confined-stage  $absent  exit=$row"
      printf 'stage=%s exit=%s\n' "$absent" "$row"
    done
  # Count records are forwarded under the same rule: the line must match this exact shape, the name
  # must be one of the three suites that emit it, and the row is rebuilt from the five fields alone,
  # so nothing else the child wrote can reach the host log.
  sed -n 's/^count=\([a-z0-9-]\{1,40\}\) \{1,2\}tests=\([0-9]\{1,6\}\) \{1,2\}pass=\([0-9]\{1,6\}\) \{1,2\}fail=\([0-9]\{1,6\}\) \{1,2\}skip=\([0-9]\{1,6\}\)$/\1 \2 \3 \4 \5/p' "$log" \
    | while read -r name tests pass fail skip; do
      case "$name" in
        namespace-parity|namespace-matcher|namespace-cli) : ;;
        *) continue ;;
      esac
      manifest "confined-count  $name  tests=$tests  pass=$pass  fail=$fail  skip=$skip"
      printf 'count=%s tests=%s pass=%s fail=%s skip=%s\n' "$name" "$tests" "$pass" "$fail" "$skip"
    done
  exit "$rc"
)

# The one credit condition for a Node suite, read from that suite's private log. Only the four summary
# integers are read, each must be a bounded decimal, and the record is rebuilt from them alone, so no
# other text from the log can reach the host. Both summary markers node --test may use are accepted,
# the TAP comment ("# tests 3") and the spec bullet, and a line needs three fields, so a test's own
# output cannot pass for one. node --test exits 0 for a file whose only test was skipped, so the exit
# code cannot tell a real run from an absent one: a suite that reported no tests, any failure or any
# skip earns nothing here.
tap_counts() {
  local name="$1" log="$EVIDENCE/stage-$1.log" record tests pass fail skip
  [ -f "$log" ] || die "tap-counts: no private log for $name"
  record="$(awk 'NF != 3 { next }
    $1 != "#" && $1 != "\342\204\271" { next }
    $3 !~ /^[0-9][0-9]*$/ { next }
    $2 == "tests" { tests = $3 }
    $2 == "pass" { pass = $3 }
    $2 == "fail" { fail = $3 }
    $2 == "skipped" { skip = $3 }
    $2 == "skip" && skip == "" { skip = $3 }
    END {
      if (tests !~ /^[0-9][0-9]*$/ || pass !~ /^[0-9][0-9]*$/ ||
          fail !~ /^[0-9][0-9]*$/ || skip !~ /^[0-9][0-9]*$/) exit 1
      printf "%s %s %s %s\n", tests, pass, fail, skip
    }' "$log")" || die "tap-counts: $name printed no TAP summary"
  read -r tests pass fail skip <<< "$record"
  printf 'count=%s tests=%s pass=%s fail=%s skip=%s\n' "$name" "$tests" "$pass" "$fail" "$skip"
  if [ "$tests" -lt 1 ] || [ "$pass" -ne "$tests" ] || [ "$fail" -ne 0 ] || [ "$skip" -ne 0 ]; then
    printf 'tap-counts: %s tests=%s pass=%s fail=%s skip=%s earns no credit\n' \
      "$name" "$tests" "$pass" "$fail" "$skip" >&2
    return 1
  fi
}

# The confined lab. Everything here runs inside the pinned container: no checkout, no runner temp, no
# reporting file, no daemon socket, and no environment beyond the six names the launcher set. The
# arguments are the staged tarball, the host sentinel's absolute path and canonical host locations
# that must not be visible; no argument's contents are ever read. Loopback is the only interface,
# neither family has an egress route, and a bounded Node round trip on 127.0.0.1 must answer before
# the marker is printed.
sdk_in_namespace() {
  local tarball="$1" sentinel="$2" consumer python site='/input/site-packages' absent tsc_real rc=0
  shift 2
  mkdir -p "$HOME" "$TMPDIR" "$EVIDENCE"
  python='/input/python/bin/python'
  [ "$(id -u)" = '65532' ] && [ "$(id -g)" = '65532' ] || preflight_fail identity-not-65532
  capabilities_zero || preflight_fail capabilities-present
  no_new_privs || preflight_fail no-new-privileges-unset
  # Interfaces come from the kernel through the staged interpreter, not from a mounted /sys tree.
  [ "$("$python" -c 'import socket; print(" ".join(sorted(name for _, name in socket.if_nameindex())))')" = 'lo' ] \
    || preflight_fail interfaces-not-loopback
  [ "$(wc -l < /proc/net/route)" -le 1 ] || preflight_fail ipv4-route-present
  ipv6_no_egress_route || preflight_fail ipv6-route-present
  node -e 'const net=require("node:net");const server=net.createServer((c)=>{c.end("ok")});const timer=setTimeout(()=>{console.error("no loopback answer");process.exit(1)},15000);server.listen(0,"127.0.0.1",()=>{const client=net.connect(server.address().port,"127.0.0.1");let seen="";client.on("data",(d)=>{seen+=d});client.on("error",()=>process.exit(1));client.on("end",()=>{clearTimeout(timer);server.close();process.exit(seen==="ok"?0:1)})});' \
    || preflight_fail loopback-tcp-failed
  for absent in /var/run/docker.sock /run/docker.sock; do
    if [ -e "$absent" ]; then preflight_fail docker-socket-present; fi
  done
  # The launcher passes an explicit environment; nothing else may have survived, and no GITHUB_* or
  # ACTIONS_* name is among what is left.
  if env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' \
    | grep -Ev '^(PATH|HOME|TMPDIR|RUNNER_TEMP|PYTHONPATH|LD_LIBRARY_PATH|PWD|OLDPWD|SHLVL|_)$' \
    | grep -q .; then
    preflight_fail environment-not-whitelisted
  fi
  [ "$PATH" = '/input/node/bin:/usr/bin:/bin' ] || preflight_fail path-not-the-launcher-path
  # Canonical host locations are opaque here: they must simply not exist, and none of their contents is
  # read whether they do or not.
  for absent in "$@"; do
    [ -n "$absent" ] || continue
    if [ -e "$absent" ]; then preflight_fail host-path-visible; fi
  done
  # The sentinel lives in the host's own temp and is not mounted: reading it and appending to it must
  # both fail, and neither probe may create anything.
  case "$sentinel" in
    /scratch/*) preflight_fail sentinel-inside-scratch ;;
    /*) : ;;
    *) preflight_fail sentinel-not-absolute ;;
  esac
  if [ -e "$sentinel" ] || [ -d "$(dirname "$sentinel")" ]; then preflight_fail sentinel-visible; fi
  if head -c 1 -- "$sentinel" > /dev/null 2>&1; then preflight_fail sentinel-readable; fi
  if printf 'conversations-ci probe\n' 2> /dev/null >> "$sentinel"; then preflight_fail sentinel-appendable; fi
  if [ ! -e "$sentinel" ]; then : ; else preflight_fail sentinel-created; fi
  # The staged allowlist is read-only, the container root filesystem is read-only, and only the
  # private scratch is writable and removable by this uid.
  if ( : > /input/repo/.github/ci/write-probe ) 2> /dev/null; then preflight_fail input-writable; fi
  [ ! -e /input/repo/.github/ci/write-probe ] || preflight_fail input-write-created
  if ( printf 'probe\n' > /tmp/conversations-ci-write-probe ) 2> /dev/null; then
    preflight_fail root-writable
  fi
  [ ! -e /tmp/conversations-ci-write-probe ] || preflight_fail root-write-created
  printf 'probe\n' > /scratch/write-probe.txt || preflight_fail scratch-not-writable
  rm -f /scratch/write-probe.txt || preflight_fail scratch-not-removable
  # The staged toolchain answers with the exact versions the outer stage pinned.
  [ "$(node --version)" = "v$NODE_WANT" ] || preflight_fail node-version
  [ "$(npm --version)" = "$NPM_WANT" ] || preflight_fail npm-version
  [ "$(/input/tsc/bin/tsc --version)" = "Version $TSC_WANT" ] || preflight_fail tsc-version
  [ "$("$python" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')" = "$PY_WANT" ] \
    || preflight_fail python-version
  "$python" -c 'import yaml, openapi_spec_validator' || preflight_fail python-site-packages
  "$python" -c 'import sys; print(sys.base_prefix, sys.prefix)' > /dev/null \
    || preflight_fail python-prefix-unreadable
  # The consumer refuses a compiler that resolves inside the checkout, so the compiler is staged
  # beside the repository: /input/tsc/bin/tsc resolves to /input/typescript/bin/tsc, never below
  # $ROOT, which is /input/repo here.
  tsc_real="$(readlink -f /input/tsc/bin/tsc)" || preflight_fail tsc-unresolvable
  case "$tsc_real" in "$ROOT"/*) preflight_fail tsc-inside-checkout ;; esac

  printf '%s\n' "$ATTEST"
  # The staged interpreter and the independently staged site-packages are what the measured stages
  # use, so this scratch-local record points at them and never at a host prefix.
  printf '%s\n%s\n' "$python" "$site" > "$EVIDENCE/lint-paths.txt"
  export npm_config_cache="$TMPDIR/npm-cache"; mkdir -p "$npm_config_cache"
  # `run` keeps the consumer's stdout and stderr private, prints and records the stage, the safe
  # command and its exit, and that exit is what this stage returns: a precondition refusal (2) is not
  # reported as an assertion failure (1), and neither is replaced by the launcher's own status.
  run sdk-offline-consumer -- env TSC=/input/tsc/bin/tsc \
    bash "$ROOT/tests/acceptance/conversations/offline-consumer.sh" "$tarball" --keep-consumer-dir || rc=$?
  [ "$rc" = 0 ] || {
    printf 'sdk-in-namespace: the offline install failed with exit %s; its output stayed private\n' "$rc" >&2
    return "$rc"
  }
  consumer="$(sed -n 's/^CONVERSATIONS_OFFLINE_CONSUMER_DIR=//p' "$EVIDENCE/stage-sdk-offline-consumer.log" | tail -n 1)"
  case "$consumer" in /*) : ;; *) die 'sdk-in-namespace: no absolute consumer directory was printed' ;; esac
  consumer="$(readlink -f -- "$consumer")"
  case "$consumer" in "$ROOT"|"$ROOT"/*) die 'sdk-in-namespace: the install landed inside the staged checkout' ;; esac
  [ -f "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" ] || die 'sdk-in-namespace: no installed OpenAPI'
  manifest "sdk-consumer  $consumer  outside_checkout=yes  openapi=installed"
  run namespace-parity -- node --test "$ROOT/tests/acceptance/conversations/packaging-artifact-parity.test.mjs"
  tap_counts namespace-parity || return 1
  CONVERSATIONS_HTTP_CONSUMER_DIR="$consumer" CONVERSATIONS_HTTP_PYTHON="$python" \
    run namespace-matcher -- node --test "$ROOT/tests/acceptance/conversations/contract-response-matcher.test.mjs"
  tap_counts namespace-matcher || return 1
  run namespace-openapi-lint -- lint_installed "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" \
    "$consumer/node_modules/@teekirol/conversations"
  CONVERSATIONS_OFFLINE_CONSUMER_DIR="$consumer" \
    run namespace-cli -- node --test "$ROOT/tests/acceptance/conversations/offline-cli-journey.test.mjs"
  tap_counts namespace-cli || return 1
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
  standing mounted-page-append DEFERRED 'this ordinary subset is unrun here and requires its own migrated application and ledger pair, Python fixture runtime and isolated mounted listener'
  standing proof-retry-deadline DEFERRED 'this ordinary compiled proof service subset is unrun here and requires its own migrated application and ledger pair'
  standing retention-active-hold DEFERRED 'this ordinary retention subset is unrun here and requires its own migrated application and ledger pair'
  blocked \
    'aggregate-gate=pnpm test:conversations is UNRUN because this workflow lacks the isolated fixture lab and the application and ledger pairs required by the ordinary selections' \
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
    inspect-pinned-postgres) inspect_pinned_postgres "$@" ;;
    prepared-docker)
      [ "${1:-}" = '--' ] || die 'prepared-docker: expected -- <docker command...>'
      shift
      [ "$#" -ge 1 ] || die 'prepared-docker: no docker command'
      prepared_docker "$@" ;;
    prepared-inspect-runtime) prepared_inspect_runtime "$@" ;;
    prepared-inspect-postgres) prepared_inspect_postgres "$@" ;;
    prepared-pull-runtime) prepared_pull_runtime "$@" ;;
    prepared-fixture-claim) prepared_fixture_claim "$@" ;;
    prepared-fixture-cleanup) prepared_fixture_cleanup "$@" ;;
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
