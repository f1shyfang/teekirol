#!/usr/bin/env bash
# conversations-prepared-recovery.sh — the isolated prepared-recovery lane.
#
#   PREPARED_EXPECTED_SHA=<40 hex>   PREPARED_TOOLCHAIN=/abs/staged/tools
#   PREPARED_SDK_TARBALL=/abs/x.tgz  PREPARED_REPORT_DIR=/abs/private   (optional)
#   PREPARED_CONTAINER=<generated name>          (the pinned pair an earlier step owns)
#   CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN=postgresql://…@127.0.0.1:<port>/<app>
#   CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN=postgresql://…@127.0.0.1:<port>/<ledger>
#   CONVERSATIONS_PREPARED_APP_PORT / _AI_PORT   (optional, 16482 / 16481)
#   CONVERSATIONS_PREPARED_TIMEOUT=<seconds>     (optional, 1500)
#   bash .github/ci/conversations-prepared-recovery.sh
#
# One file, two roles. From the host it is the outer launcher: it attests the exact checkout, the
# staged tools, the packed SDK and the two database slots, seals a private copy of its inputs behind
# POSIX ACLs for the confined uid, enters one pinned linux/amd64 container attached and prints fixed
# verdict lines. With `--confined` it is the half that runs inside that container: the environment,
# identity, read-only, network, namespace and marker preflights, the port proofs, the private relay's
# inside end, the two database URLs read from one mounted regular file, the two independent read-only
# Prisma identity reads, the offline SDK install and one `pnpm test:conversations --subset
# prepared-recovery`.
#
# The topology is fixed and nothing about it is guessed. Two pinned identities are inspected before
# anything is staged or run — the runtime `ubuntu@sha256:b752…` and the pair's `postgres@sha256:38fc…`
# — both through the shared `inspect_image` validator and the one private daemon transport, and the
# handed-over pair itself is inspected field by field: its generated name, its owner label, its
# running state, its image ID, its 512 MiB `/dev/shm` and exactly one `127.0.0.1:<db-port>` binding of
# `5432/tcp`. The child then runs the inspected runtime with `--platform linux/amd64 --pull never`,
# `--network none`, `--ipc none`, a read-only root filesystem, every capability dropped,
# `no-new-privileges:true`, uid/gid 65532, one dedicated bounded `/tmp` tmpfs, working directory
# `/repo` and `env -i`. Exactly five readonly binds reach it, at /repo, /tools,
# /bundle/teekirol-conversations.tgz, /relay and /secrets: no host /usr, /run, /var, daemon socket or
# reporting path is mounted. The run is attached under one bounded timeout and the container carries
# one fresh generated name and label and one exclusively persisted ownership record, so only this
# run's own container is ever settled.
#
# The two database URLs never appear in a Docker argument or in the container's environment — they
# reach it as two opaque lines in one regular file inside its own readonly DSN directory, and only the
# subset child is given them, under the two slot names the acceptance driver reads. The outside relay
# owns the one Unix socket and dials the single numeric loopback PostgreSQL port both DSNs name;
# inside, the same file listens on TCP 127.0.0.1 at that port. The host's libacl grants the confined
# uid read and traverse on the sealed tree, the two DSN lines and the socket directory, and read and
# write on the socket itself; no mode is widened and the caller's SDK artifact itself is never touched
# — it is copied into the sealed boundary first. There is no fallback: an absent image, interpreter,
# ACL, handover container or SQL slot is a refusal, never a wider bind.
#
# Exit codes: 0 the subset passed with every attested marker; 1 the subset ran and an assertion
# failed; 2 a missing or invalid precondition.
#
# Child output is never printed. The confined half's stdout and stderr go to one private 0600 log
# inside its own fresh 0700 `mktemp -d` directory under
# ${TMPDIR:-/tmp}/teekirol-prepared-recovery-logs.XXXXXXXX, kept apart from the staged material: the
# material is disposed on every exit and those raw logs are retained, and no line names either.
set -euo pipefail
umask 077
export LC_ALL=C

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$HERE/../.." && pwd -P)"
RELAY="$HERE/conversations-prepared-relay.py"
CI="$HERE/conversations-ci.sh"
PYTHON='/usr/bin/python3'

B_REPO='/repo'; B_TOOLS='/tools'; B_BUNDLE='/bundle/teekirol-conversations.tgz'
B_RELAY='/relay'; B_SOCKET='/relay/prepared-db.sock'; B_SECRETS='/secrets/prepared-dsn'
B_SECRETS_DIR='/secrets'
B_SCRIPT='/repo/.github/ci/conversations-prepared-recovery.sh'
B_PYTHON='/tools/bin/python'; B_AWK='/usr/bin/awk'; B_TSC='/tools/bin/tsc'; B_TMP='/tmp'

# Two pinned identities, one private daemon transport, and no fallback pull: both images are staged
# before this file runs and the child starts with `--pull never`.
RUNTIME_WANT='ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486'
POSTGRES_WANT='postgres@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6'
DOCKER_SOCKET='unix:///var/run/docker.sock'
SHM_WANT=536870912
TMPFS_SIZE='512m'
CHILD_LABEL='teekirol-prepared-recovery-child'
PAIR_LABEL='teekirol-prepared-recovery'
CHILD_NAME_RE='^conversations-prepared-run-[0-9a-f]{12}$'
PAIR_NAME_RE='^conversations-prepared-pg-[0-9a-f]{12}$'
TIME_WANT=1500

# The complete environment the boundary may hold: what the launcher sets and what bash adds to any
# child. Nothing else survives the entrypoint's `env -i`, and neither database URL is among it.
ENV_ALLOW='^(PATH|HOME|TMPDIR|LANG|LC_ALL|TSC|PREPARED_COMMON_PORT|CONVERSATIONS_HTTP_PYTHON|CONVERSATIONS_PREPARED_APP_PORT|CONVERSATIONS_PREPARED_AI_PORT|PWD|OLDPWD|SHLVL|_)$'

NODE_WANT='22.24.0'; NPM_WANT='10.9.9'; PNPM_WANT='10.12.1'; TSC_WANT='5.8.3'
PYTHON_WANT='3.12.16'; FASTAPI_WANT='0.115.12'; UVICORN_WANT='0.34.2'; YAML_WANT='6.0.4'
CHECKS_WANT=66

APP_SLOT='CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN'
LEDGER_SLOT='CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN'
APP_PORT_FLAG='CONVERSATIONS_PREPARED_APP_PORT'; AI_PORT_FLAG='CONVERSATIONS_PREPARED_AI_PORT'
APP_DB_WANT='prepared_app'; LEDGER_DB_WANT='prepared_ledger'

# The compiled inputs this lane runs: its evidence is about this checkout's own build, not a rebuild.
COMPILED_INPUTS=(
  'apps/api/dist/main.js'
  'apps/api/dist/conversations/provision.js'
  'apps/api/dist/conversations/database-url.js'
  'packages/conversations/dist/cli/main.js'
  'packages/conversations/openapi/v1.yaml'
  'tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs'
  'tests/acceptance/conversations/retention-prepared-issuance-acceptance.mjs'
  'tests/acceptance/conversations/offline-consumer.sh'
)

# What enters the sealed tree, all of it from the commit itself: the two scripts this lane runs, the
# root manifest and workspace file `pnpm test:conversations` reads, the trusted fixtures, the AI
# service the mounted driver starts, the API's manifest and the checksummed contract. The workspace
# manifests below it are added by their own index paths.
STAGE_PATHS=(
  '.github/ci/conversations-prepared-recovery.sh'
  '.github/ci/conversations-prepared-relay.py'
  'package.json'
  'pnpm-workspace.yaml'
  'apps/ai-service/app'
  'apps/api/package.json'
  'packages/conversations/openapi'
  'tests/acceptance/conversations'
)

# The packages the compiled listener and the driver import at run time: their build output and the
# links `pnpm install` already generated.
PACKAGE_TREES=(db conversations guardrails integrations shared-types workflow-engine)

WORK=''; RAW=''; LOG=''; RELAY_LOG=''; SOCKET_DIR=''; RUN_PID=''; RELAY_PID=''; RELAY_INSIDE=''
REPORT_DIR=''; STAGE=''; SENTINEL=''; CHILD_NAME=''; RUNTIME_ID=''; POSTGRES_ID=''
CLAIMED=0
STAGED_VERIFIED=0
CLEANUP_CHILD='unrun'; CLEANUP_RELAY='unrun'; CLEANUP_MATERIAL='unrun'
REPORT_LINES=(); DIGEST_LINES=()

usage() { sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; }

# One fresh identifier for this run's own container, from the kernel's own entropy.
hex() { od -An -N6 -tx1 /dev/urandom | tr -d ' \n'; }

# One fixed public line, kept in the report buffer as well: its text is always this file's own
# constant or a value this file validated, so no child output and no credential is formatted here.
say() {
  printf 'prepared-recovery: %s\n' "$*"
  REPORT_LINES+=("$*")
}

# A fixed token and the exit status its reason deserves: a caller learns which precondition failed,
# never a path, a value or a child's sentence.
refuse() { say "BLOCKED reason=$1"; exit 2; }
failed() { say "FAILED reason=$1"; exit 1; }

# One ACL text, applied through the relay's libacl helper: this runner has no `setfacl` executable but
# the kernel and libacl are there. Any failure is a refusal, never a wider mode, and the helper's own
# output stays private.
acl() {
  local kind="$1"
  shift
  [ "$#" -gt 0 ] || return 1
  "$PYTHON" "$RELAY" acl "$kind" "$@" > /dev/null 2>&1
}

# One generated tree, copied with `cp -a` so the staged links keep their own spelling and resolve
# inside the sealed tree instead of back into the checkout.
copy_tree() {
  [ -d "$1" ] || refuse stage
  cp -a -- "$1" "$2" || refuse stage
}

# Every link in the sealed tree resolves inside it: the boundary mounts these two roots and nothing
# else, so a link that left them would be a path the child could not reach — or one it should not.
check_stage_links() {
  local link target
  while IFS= read -r -d '' link; do
    target="$(readlink -m -- "$link" 2>/dev/null || true)"
    case "$target" in "$STAGE"/*) : ;; *) return 1 ;; esac
  done < <(find "$STAGE" -type l -print0)
}

# The two database slots, as the two opaque lines the child reads: no Docker argument and no container
# environment carries them, and this regular file is the only copy inside the boundary. The directory
# around it is mounted itself, so it is the directory the confined uid must be able to traverse.
stage_secrets() {
  local file="$STAGE/secrets/prepared-dsn"
  mkdir -m 700 -- "$STAGE/secrets" || refuse stage
  printf '%s=%s\n%s=%s\n' "$APP_SLOT" "$APP_DSN" "$LEDGER_SLOT" "$LEDGER_DSN" > "$file" \
    || refuse secrets
  chmod 600 -- "$file" || refuse secrets
  [ "$(wc -l < "$file")" = 2 ] || refuse secrets
  [ "$(ls -A -- "$STAGE/secrets")" = 'prepared-dsn' ] || refuse secrets
  acl tree "$STAGE/secrets" || refuse acl
}

# One fresh, private, sealed tree: the commit's own trusted inputs, the generated build output the
# earlier steps produced, and nothing else. No `.git`, no `.env` and no report enters it. The caller's
# SDK artifact is copied in — never modified where it lies — and the two roots and the two files the
# boundary mounts are gated for the confined uid by the ACLs above and by nothing wider.
stage_boundary() {
  local relative
  local -a paths=()
  STAGE="$WORK/stage"
  mkdir -m 700 -- "$STAGE" || refuse stage
  mkdir -m 700 -- "$STAGE/repo" "$STAGE/bundle" || refuse stage
  paths=("${STAGE_PATHS[@]}")
  while IFS= read -r relative; do paths+=("$relative"); done \
    < <(git -C "$ROOT" ls-files -- 'apps/*/package.json' 'packages/*/package.json')
  git -C "$ROOT" archive --format=tar HEAD -- "${paths[@]}" \
    | tar -x -C "$STAGE/repo" || refuse stage
  copy_tree "$ROOT/node_modules" "$STAGE/repo/node_modules"
  copy_tree "$ROOT/apps/api/dist" "$STAGE/repo/apps/api/dist"
  copy_tree "$ROOT/apps/api/node_modules" "$STAGE/repo/apps/api/node_modules"
  for relative in "${PACKAGE_TREES[@]}"; do
    copy_tree "$ROOT/packages/$relative/dist" "$STAGE/repo/packages/$relative/dist"
    copy_tree "$ROOT/packages/$relative/node_modules" "$STAGE/repo/packages/$relative/node_modules"
  done
  copy_tree "$TOOLCHAIN" "$STAGE/tools"
  cp -- "$PREPARED_SDK_TARBALL" "$STAGE/bundle/teekirol-conversations.tgz" || refuse bundle
  cmp -s -- "$PREPARED_SDK_TARBALL" "$STAGE/bundle/teekirol-conversations.tgz" || refuse bundle
  [ ! -e "$STAGE/repo/.git" ] && [ ! -e "$STAGE/repo/.env" ] || refuse stage
  [ -f "$STAGE/repo/package.json" ] || refuse stage
  [ -f "$STAGE/repo/.github/ci/conversations-prepared-recovery.sh" ] || refuse stage
  [ -f "$STAGE/repo/tests/acceptance/conversations/run.mjs" ] || refuse stage
  check_stage_links || refuse stage-link
  acl tree "$STAGE/repo" "$STAGE/tools" || refuse acl
  acl file "$STAGE/bundle/teekirol-conversations.tgz" || refuse acl
  stage_secrets
}

# The sealed bytes, measured against the digests taken from the checkout before anything was staged.
# One pass over the same fixed measured paths `check_checkout` and `check_bundle` recorded: each is
# read back at its one staged location — the bundle's own relative name is the copied artifact under
# the sealed bundle directory, every other name is repository-relative below the sealed repository —
# and any difference between the two is the one fixed reason of the phase that measured it. No byte
# read here is printed, and a missing or unreadable file is a difference like any other.
sealed_bytes_matched() {
  local entry digest relative sealed current
  for entry in "${DIGEST_LINES[@]}"; do
    digest="${entry%%  *}"; relative="${entry#*  }"
    case "$relative" in
      'bundle/teekirol-conversations.tgz') sealed="$STAGE/bundle/teekirol-conversations.tgz" ;;
      *) sealed="$STAGE/repo/$relative" ;;
    esac
    current="$(sha256sum -- "$sealed" 2>/dev/null | cut -d' ' -f1)" || current=''
    [ "$current" = "$digest" ] || return 1
  done
  return 0
}

# One sealed pass, stated once. `staged` is the pass that gates the entry, so its reason stays the one
# token it always was and it is the only pass the published manifest belongs to; a phase measured after
# the engine returned names itself in the reason, so a difference found there is never reported as the
# staged pass. The phase token is the only text printed.
verify_sealed() {
  local phase="$1"
  if ! sealed_bytes_matched; then
    case "$phase" in
      staged) refuse sealed ;;
      *) refuse "sealed-$phase" ;;
    esac
  fi
  [ "$phase" != staged ] || STAGED_VERIFIED=1
  say "SEALED phase=$phase files=${#DIGEST_LINES[@]} digests=sha256 verdict=matched"
}

# The one private daemon transport: the runner's own local Unix socket and an empty private config,
# through the shared helper, so the inspector, the run and the cleanup all reach the same engine and
# no ambient host, context or certificate can redirect them.
drun() { bash "$CI" prepared-docker -- "$@"; }

# One owned child of this shell, ended with a bounded TERM and then a bounded KILL, and reaped. The
# watchdog makes that window finite without polling a pid that is already a zombie, so an ordinary end
# costs nothing while a wedged child still cannot outlive it. The variable is cleared and the status
# says whether the process is really gone.
halt() {
  local variable="$1" pid="${!1:-}" watch=''
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  ( sleep 3; kill -KILL "$pid" 2>/dev/null ) > /dev/null 2>&1 &
  watch=$!
  wait "$pid" 2>/dev/null || true
  kill -TERM "$watch" 2>/dev/null || true
  wait "$watch" 2>/dev/null || true
  printf -v "$variable" '%s' ''
  ! kill -0 "$pid" 2>/dev/null
}

# The one fixed teardown line: three states, each one this file measured itself rather than assumed.
emit_cleanup() {
  say "CLEANUP child=$CLEANUP_CHILD relay=$CLEANUP_RELAY material=$CLEANUP_MATERIAL"
}

# One database slot, parsed and never echoed: the URL must name the literal loopback address with a
# numeric port and one database, so the port the relay bridges is the port the driver dials.
read_slot() {
  local variable="$1" label="$2" value port database
  value="${!variable:-}"
  [ -n "$value" ] || refuse "$label-slot-absent"
  [[ $value =~ ^postgres(ql)?://([^[:space:]/?#]+@)?127\.0\.0\.1:([0-9]{1,5})/([A-Za-z0-9_][A-Za-z0-9_.-]*)(\?[^[:space:]]*)?$ ]] \
    || refuse "$label-slot-address"
  port="${BASH_REMATCH[3]}"; database="${BASH_REMATCH[4]}"
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((10#$port <= 65535)) || refuse "$label-slot-port"
  SLOT_PORT=$((10#$port)); SLOT_DATABASE="$database"; SLOT_VALUE="$value"
}

# The staged tools are inspected, never executed, before the boundary exists. The child's `awk` is the
# pinned image's own /usr/bin/awk, so nothing about the runner's /etc/alternatives is needed there.
check_toolchain() {
  local tool real
  [ -n "${PREPARED_TOOLCHAIN:-}" ] || refuse toolchain
  case "$PREPARED_TOOLCHAIN" in /*) : ;; *) refuse toolchain ;; esac
  [ -d "$PREPARED_TOOLCHAIN" ] && [ -x "$PREPARED_TOOLCHAIN" ] || refuse toolchain
  TOOLCHAIN="$(cd "$PREPARED_TOOLCHAIN" && pwd -P)"
  [ -d "$TOOLCHAIN/bin" ] || refuse toolchain
  for tool in node npm pnpm tsc python; do
    [ -f "$TOOLCHAIN/bin/$tool" ] && [ -x "$TOOLCHAIN/bin/$tool" ] || refuse toolchain-tool
    real="$(readlink -f -- "$TOOLCHAIN/bin/$tool" 2>/dev/null || true)"
    # A tool that resolves inside the boundary is reachable there; one that resolves into a mutable
    # host directory would silently run a different build than the one staged.
    case "$real" in
      "$TOOLCHAIN"/*|/usr/*|/bin/*|/lib/*|/lib64/*) : ;;
      *) refuse toolchain-target ;;
    esac
  done
}

check_checkout() {
  local relative
  [[ ${PREPARED_EXPECTED_SHA:-} =~ ^[0-9a-f]{40}$ ]] || refuse expected-sha
  command -v git >/dev/null 2>&1 || refuse git
  HEAD_SHA="$(git -C "$ROOT" rev-parse --verify HEAD 2>/dev/null)" || refuse checkout
  [ "$HEAD_SHA" = "$PREPARED_EXPECTED_SHA" ] || refuse sha-mismatch
  # A tracked modification makes the bound checkout not the commit it attests. Untracked files are
  # left out of the question and the status text is only ever tested, never printed.
  [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || refuse checkout-dirty
  [ -f "$RELAY" ] && [ -d "$ROOT/node_modules" ] || refuse checkout
  for relative in "${COMPILED_INPUTS[@]}"; do
    [ -f "$ROOT/$relative" ] || refuse compiled
  done
  for relative in "${COMPILED_INPUTS[@]}"; do
    DIGEST_LINES+=("$(sha256sum -- "$ROOT/$relative" | cut -d' ' -f1)  $relative")
  done
  DIGEST_LINES+=("$(sha256sum -- "$RELAY" | cut -d' ' -f1)  .github/ci/conversations-prepared-relay.py")
  DIGEST_LINES+=("$(sha256sum -- "${BASH_SOURCE[0]}" | cut -d' ' -f1)  .github/ci/conversations-prepared-recovery.sh")
}

check_bundle() {
  [ -n "${PREPARED_SDK_TARBALL:-}" ] || refuse bundle
  case "$PREPARED_SDK_TARBALL" in /*.tgz|/*.tar.gz) : ;; *) refuse bundle ;; esac
  [ -f "$PREPARED_SDK_TARBALL" ] && [ -r "$PREPARED_SDK_TARBALL" ] && [ -s "$PREPARED_SDK_TARBALL" ] \
    || refuse bundle
  DIGEST_LINES+=("$(sha256sum -- "$PREPARED_SDK_TARBALL" | cut -d' ' -f1)  bundle/teekirol-conversations.tgz")
}

# Outside evidence is the operator's own directory, so it must be absolute, private to its owner,
# outside what this lane attests and what it runs. Anything it already holds is removed first: stale
# evidence must never be able to stand in for this run's.
check_report_dir() {
  local dir="${PREPARED_REPORT_DIR:-}" mode
  [ -n "$dir" ] || return 0
  case "$dir" in /*) : ;; *) refuse report-dir ;; esac
  [ -d "$dir" ] && [ ! -L "$dir" ] || refuse report-dir
  dir="$(cd "$dir" && pwd -P)"
  mode="$(stat -c '%a' -- "$dir")" || refuse report-dir
  case "$mode" in *00) : ;; *) refuse report-dir ;; esac
  case "$dir" in "$ROOT"|"$ROOT"/*|"$TOOLCHAIN"|"$TOOLCHAIN"/*) refuse report-dir ;; esac
  [ -w "$dir" ] || refuse report-dir
  rm -f -- "$dir/prepared-recovery-report.txt" "$dir/prepared-recovery-digests.tsv" \
    "$dir/prepared-recovery-verdict.txt" || refuse report-dir
  REPORT_DIR="$dir"
}

# The engine this boundary is entered through is the runner's own local one, or there is no boundary.
check_docker() {
  command -v docker >/dev/null 2>&1 || refuse docker
  [ -S "${DOCKER_SOCKET#unix://}" ] || refuse docker
}

# The pinned runtime, through the shared validator and the one private transport: the caller learns
# that the local image *is* the digest this file names, and the child is started by that same name
# with `--pull never`.
verify_runtime() {
  local line refs ref found=0
  local IFS=','
  line="$(bash "$CI" prepared-inspect-runtime 2>/dev/null)" || refuse runtime
  [[ $line =~ ^(sha256:[0-9a-f]{64})\ linux/amd64\ ([^[:space:]]+)$ ]] || refuse runtime
  RUNTIME_ID="${BASH_REMATCH[1]}"; refs="${BASH_REMATCH[2]}"
  for ref in $refs; do [ "$ref" != "$RUNTIME_WANT" ] || found=1; done
  [ "$found" = 1 ] || refuse runtime
  say "RUNTIME id=$RUNTIME_ID platform=linux/amd64 ref=pinned"
}

# The pair's own image, through that same validator and transport: the container the handover names
# must carry exactly this image ID, and nothing else about its image is taken on trust.
verify_postgres() {
  local line refs ref found=0
  local IFS=','
  line="$(bash "$CI" prepared-inspect-postgres 2>/dev/null)" || refuse postgres
  [[ $line =~ ^(sha256:[0-9a-f]{64})\ linux/amd64\ ([^[:space:]]+)$ ]] || refuse postgres
  POSTGRES_ID="${BASH_REMATCH[1]}"; refs="${BASH_REMATCH[2]}"
  for ref in $refs; do [ "$ref" != "$POSTGRES_WANT" ] || found=1; done
  [ "$found" = 1 ] || refuse postgres
  say "POSTGRES id=$POSTGRES_ID platform=linux/amd64 ref=pinned"
}

# The handed-over pair itself, read back field by field: its generated name, this lane's own owner
# label, its running state, the pinned image ID, a 512 MiB /dev/shm and exactly one loopback binding
# of 5432/tcp at the one database port both slots name. Each field is one refusal of its own, so an
# absent container and a container of the wrong shape are never reported as each other.
verify_pair() {
  local port_want="$1" name="${PREPARED_CONTAINER:-}" info='' owner='' running='' image='' shm='' label='' port=''
  [[ $name =~ $PAIR_NAME_RE ]] || refuse pair
  info="$(drun inspect --format "{{.Name}} {{.State.Running}} {{.Image}} {{.HostConfig.ShmSize}} {{index .Config.Labels \"$PAIR_LABEL\"}}" "$name" 2>/dev/null)" \
    || refuse pair
  read -r owner running image shm label <<<"$info" || refuse pair
  [ "$owner" = "/$name" ] || refuse pair
  [ "$label" = "$name" ] || refuse pair-label
  [ "$running" = 'true' ] || refuse pair-state
  [ "$image" = "$POSTGRES_ID" ] || refuse pair-image
  [ "$shm" = "$SHM_WANT" ] || refuse pair-shm
  port="$(drun port "$name" 5432/tcp 2>/dev/null)" || refuse pair-port
  [ "$port" = "127.0.0.1:$port_want" ] || refuse pair-port
  say "PAIR container=$name state=running image=pinned shm=$SHM_WANT port=loopback"
}

emit() {
  local file="$1"
  shift
  [ "$#" -gt 0 ] || return 0
  printf '%s\n' "$@" > "$file" 2>/dev/null || return 0
  chmod 600 "$file" 2>/dev/null || true
}

write_report() {
  local dir="${REPORT_DIR:-}"
  [ -n "$dir" ] || return 0
  [ "${#REPORT_LINES[@]}" -eq 0 ] || emit "$dir/prepared-recovery-report.txt" "${REPORT_LINES[@]}"
  # The private copy of the manifest is written for the staged bytes that were shown to match the
  # digests, and for no other pass: a run refused before that measurement has no pairing to record.
  if [ "${STAGED_VERIFIED:-0}" = 1 ] && [ "${#DIGEST_LINES[@]}" -gt 0 ]; then
    emit "$dir/prepared-recovery-digests.tsv" "${DIGEST_LINES[@]}"
  fi
  emit "$dir/prepared-recovery-verdict.txt" "exit=$1"
}

# The one exit path, for a pass, a refusal, a failure and a cancellation alike. The tracked run is
# ended and reaped; the shared ownership record is settled through the shared cleanup, before the host
# relay it dialled is closed; the relay is stopped with a bounded TERM/KILL, reaped, and shown to be a
# process no longer with no socket on its path; and the whole staged material is disposed and read back
# absent. Raw private logs live outside that material and are retained. The status this lane already
# had is preserved: an otherwise passing run that cannot show every one of those states is a
# nonpassing precondition, and a passing verdict follows a complete teardown or is not printed at all.
teardown() {
  local status=$? after='' state=''
  trap - EXIT
  trap : INT TERM
  if [ -n "${RUN_PID:-}" ]; then halt RUN_PID || true; fi
  # Only the record this run claimed is settled, and only through the shared command: a claim that was
  # itself refused belongs to an earlier attempt, whose resource is never touched from here. An
  # indeterminate ownership keeps its record, states unverified and stays nonpassing.
  if [ "${CLAIMED:-0}" = 1 ]; then
    state="$(bash "$CI" prepared-fixture-cleanup 2>/dev/null)" || state=''
    case "$state" in
      'child=absent') CLEANUP_CHILD='absent' ;;
      'child=removed') CLEANUP_CHILD='removed' ;;
      *) CLEANUP_CHILD='unverified' ;;
    esac
  fi
  if [ -n "$RELAY_PID" ] && [ -n "$SOCKET_DIR" ]; then
    if halt RELAY_PID; then : ; else CLEANUP_RELAY='unverified'; fi
    rm -f -- "$SOCKET_DIR/prepared-db.sock" 2>/dev/null || true
    if [ "$CLEANUP_RELAY" != unverified ] && [ ! -e "$SOCKET_DIR/prepared-db.sock" ]; then
      CLEANUP_RELAY='closed'
    else
      CLEANUP_RELAY='unverified'
    fi
  fi
  if [ -n "${STAGE:-}${SOCKET_DIR:-}" ]; then
    [ -z "${STAGE:-}" ] || rm -rf -- "$STAGE" 2>/dev/null || true
    [ -z "${SOCKET_DIR:-}" ] || rm -rf -- "$SOCKET_DIR" 2>/dev/null || true
    [ -z "${SENTINEL:-}" ] || rm -f -- "$SENTINEL" 2>/dev/null || true
    after='absent'
    if [ -n "${STAGE:-}" ] && [ -e "$STAGE" ]; then after='present'; fi
    if [ -n "${SOCKET_DIR:-}" ] && [ -e "$SOCKET_DIR" ]; then after='present'; fi
    if [ "$after" = absent ]; then CLEANUP_MATERIAL='removed'; else CLEANUP_MATERIAL='unverified'; fi
  fi
  [ -z "${WORK:-}" ] || rmdir -- "$WORK" 2>/dev/null || true
  emit_cleanup
  if [ "$status" = 0 ]; then
    case "$CLEANUP_CHILD" in absent|removed) : ;; *) status=2 ;; esac
    [ "$CLEANUP_RELAY" = closed ] || status=2
    [ "$CLEANUP_MATERIAL" = removed ] || status=2
    if [ "$status" = 0 ]; then say 'VERDICT PASSED'; else say 'BLOCKED reason=cleanup'; fi
  fi
  write_report "$status" || true
  exit "$status"
}

# Report the engine's actual bounded status and the latest whole marker reached in order.
# A configured boundary says nothing about entry. Agreement on one terminal marker is
# separate from the detailed fixture assertions checked by the caller.
engine_evidence() {
  local rc="$1" line phase=configured invalid=0 ended=0
  local begins=0 terminal='' outcome=exited
  while IFS= read -r line; do
    case "$line" in
      PREPARED_CONFINED_BEGIN)
        begins=$((begins + 1))
        if [ "$phase" = configured ] && [ "$ended" = 0 ]; then phase=entered; else invalid=1; fi
        ;;
      'PREPARED_RELAY loopback=inside')
        if [ "$phase" = entered ] && [ "$ended" = 0 ]; then phase=relay; else invalid=1; fi
        ;;
      'PREPARED_IDENTITY app=prepared_app ledger=prepared_ledger')
        if [ "$phase" = relay ] && [ "$ended" = 0 ]; then phase=stores; else invalid=1; fi
        ;;
      'PREPARED_SDK exit='*)
        if [ "$phase" = stores ] && [ "$ended" = 0 ] \
          && [[ $line =~ ^PREPARED_SDK\ exit=(0|[1-9][0-9]{0,2})\ consumer=(outside-repo|absent)\ yaml=(matched|unmatched|unrun)$ ]] \
          && [ "${BASH_REMATCH[1]}" -le 255 ]; then
          phase=sdk
        else
          invalid=1
        fi
        ;;
      'PREPARED_CHILD subset exit='*)
        if [ "$phase" = sdk ] && [ "$ended" = 0 ] \
          && [[ $line =~ ^PREPARED_CHILD\ subset\ exit=(0|[1-9][0-9]{0,2})$ ]] \
          && [ "${BASH_REMATCH[1]}" -le 255 ]; then
          phase=subset
        else
          invalid=1
        fi
        ;;
      PREPARED_CONFINED_END*)
        ended=$((ended + 1))
        if [ "$begins" = 1 ] && [[ $line =~ ^PREPARED_CONFINED_END\ exit=([012])$ ]]; then
          terminal="${BASH_REMATCH[1]}"
        else
          invalid=1
        fi
        ;;
    esac
  done < "$LOG"

  if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then
    outcome=timeout-or-kill
  elif [ "$begins" = 0 ] && [ "$invalid" = 0 ]; then
    outcome=pre-entry
  elif [ "$invalid" != 0 ] || [ "$begins" != 1 ] || [ "$ended" != 1 ] || [ -z "$terminal" ]; then
    outcome=protocol
  elif [ "$terminal" != "$rc" ]; then
    outcome=status-mismatch
  else
    phase=ended
  fi
  say "ENGINE exit=$rc phase=$phase outcome=$outcome"
  ENGINE_OUTCOME="$outcome"
  ENGINE_END="$terminal"
}

# ------------------------------------------------------------------------------------ outer launcher

outer() {
  local tool rc=0 end_rc='' token='' line attempt ENGINE_OUTCOME='' ENGINE_END=''
  local sdk_state='' sdk_consumer='' sdk_yaml='' subset_state=''
  local app_port ai_port db_port app_database ledger_database
  local time_want="${CONVERSATIONS_PREPARED_TIMEOUT:-$TIME_WANT}"
  local -a docker_args markers

  for tool in git sha256sum cmp readlink mktemp sed grep stat sleep timeout; do
    command -v "$tool" >/dev/null 2>&1 || refuse tool
  done
  [ -x "$PYTHON" ] || refuse relay-python

  check_checkout
  check_toolchain
  check_bundle
  check_docker

  read_slot "$APP_SLOT" app; APP_DSN="$SLOT_VALUE"; db_port="$SLOT_PORT"; app_database="$SLOT_DATABASE"
  read_slot "$LEDGER_SLOT" ledger; LEDGER_DSN="$SLOT_VALUE"; ledger_database="$SLOT_DATABASE"
  [ "$app_database" != "$ledger_database" ] || refuse slot-database
  [ "$app_database" = "$APP_DB_WANT" ] && [ "$ledger_database" = "$LEDGER_DB_WANT" ] || refuse slot-database
  [ "$SLOT_PORT" = "$db_port" ] || refuse slot-port

  app_port="${!APP_PORT_FLAG:-16482}"; ai_port="${!AI_PORT_FLAG:-16481}"
  for tool in "$app_port" "$ai_port"; do
    [[ $tool =~ ^[1-9][0-9]{0,4}$ ]] && ((10#$tool <= 65535)) || refuse port-flag
  done
  app_port=$((10#$app_port)); ai_port=$((10#$ai_port))
  [ "$app_port" != "$ai_port" ] || refuse port-conflict
  [ "$app_port" != "$db_port" ] && [ "$ai_port" != "$db_port" ] || refuse port-conflict

  # The one bounded window the attached run is given: a whole number of seconds, and never a word the
  # timeout command would read as a duration of its own.
  [[ $time_want =~ ^[1-9][0-9]{0,4}$ ]] || refuse timeout

  check_report_dir

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/teekirol-prepared-recovery.XXXXXXXX")" || refuse work-dir
  chmod 700 "$WORK"
  # The one exit path is installed before anything is staged into that directory and before one file is
  # written for the child, so every later refusal, failure and cancellation is disposed of by the same
  # code as a passing run.
  trap teardown EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # Raw logs are kept apart from the material this lane disposes: the staged tree and the socket
  # directory are removed on every exit, while these private 0600 logs are retained and never named on
  # stdout or in the report.
  RAW="$(mktemp -d "${TMPDIR:-/tmp}/teekirol-prepared-recovery-logs.XXXXXXXX")" || refuse work-dir
  chmod 700 "$RAW"
  LOG="$RAW/confined.log"; RELAY_LOG="$RAW/relay-outside.log"
  SOCKET_DIR="$WORK/socket"; SENTINEL="$WORK/sentinel-unmounted.txt"
  mkdir "$SOCKET_DIR"; chmod 700 "$SOCKET_DIR"
  : > "$LOG"; chmod 600 "$LOG"
  printf 'conversations-prepared-recovery sentinel: never mounted, never readable inside\n' > "$SENTINEL"
  chmod 600 "$SENTINEL"
  CHILD_NAME="conversations-prepared-run-$(hex)"
  [[ $CHILD_NAME =~ $CHILD_NAME_RE ]] || refuse work-dir

  say "ATTEST sha=$HEAD_SHA checkout=bound-readonly"

  # Both pinned identities and the handed-over pair are inspected before anything is staged for the
  # child, so a boundary is only ever built for the exact images and the exact container named here.
  verify_runtime
  verify_postgres
  verify_pair "$db_port"

  # One fresh sealed tree, one ACL for the confined uid over the sealed roots, the copied SDK artifact
  # and the two DSN lines.
  stage_boundary
  acl tree "$SOCKET_DIR" || refuse acl
  # The staged bytes are measured before any of them is entered; the same pass runs again the moment
  # the engine returns, so a file changed while the child ran is refused before any passing verdict can
  # be stated.
  verify_sealed staged

  # The manifest is published only now, after the staged bytes it names have matched: each measured file
  # is named by its repository-relative path with its own SHA-256, so the published pairing covers the
  # bytes the boundary actually mounts and not only the bytes that were read from the checkout. No host
  # path, DSN, credential or child text can reach these lines: the names are constants above and the
  # values are the digests `check_checkout` and `check_bundle` just measured.
  say "INPUTS compiled=${#COMPILED_INPUTS[@]} digests=sha256"
  for line in "${DIGEST_LINES[@]}"; do
    say "DIGEST path=${line#*  } sha256=${line%%  *}"
  done

  # No host mount beyond this allowlist and no fallback: five readonly binds, one bounded private
  # /tmp, /repo as the working directory and an empty environment that this list alone fills.
  docker_args=(run --name "$CHILD_NAME" --label "$CHILD_LABEL=$CHILD_NAME"
    --platform linux/amd64 --pull never
    --network none --ipc none --read-only --cap-drop ALL
    --security-opt no-new-privileges:true --user 65532:65532
    --workdir "$B_REPO"
    --mount "type=bind,source=$STAGE/repo,target=$B_REPO,readonly"
    --mount "type=bind,source=$STAGE/tools,target=$B_TOOLS,readonly"
    --mount "type=bind,source=$STAGE/bundle/teekirol-conversations.tgz,target=$B_BUNDLE,readonly"
    --mount "type=bind,source=$SOCKET_DIR,target=$B_RELAY,readonly"
    --mount "type=bind,source=$STAGE/secrets,target=$B_SECRETS_DIR,readonly"
    --tmpfs "$B_TMP:rw,nosuid,nodev,exec,uid=65532,gid=65532,mode=0700,size=$TMPFS_SIZE"
    --entrypoint /usr/bin/env "$RUNTIME_WANT" -i
    "PATH=$B_TOOLS/bin:/usr/bin:/bin" "HOME=$B_TMP/home" "TMPDIR=$B_TMP"
    "LANG=C.UTF-8" "LC_ALL=C.UTF-8" "TSC=$B_TSC"
    "PREPARED_COMMON_PORT=$db_port" "CONVERSATIONS_HTTP_PYTHON=$B_PYTHON"
    "$APP_PORT_FLAG=$app_port" "$AI_PORT_FLAG=$ai_port"
    /bin/bash "$B_SCRIPT" --confined "$SENTINEL")

  say "BOUNDARY configured=yes runtime=pinned platform=linux/amd64 pull=never network=none ipc=none root=readonly cap_drop=ALL no_new_privs=1 uid=65532 env=cleared mounts=repo,tools,bundle,relay,secrets"
  say "TOPOLOGY relay=private-unix-socket inside=127.0.0.1"

  # The outside relay runs on the host's own interpreter with its own output kept private: it is the
  # only process that ever dials the caller's PostgreSQL port. Its socket is the one the confined uid
  # may read and write, and the socket's own directory is gated the same way.
  "$PYTHON" "$RELAY" outside "$SOCKET_DIR/prepared-db.sock" "$db_port" \
    > "$RELAY_LOG" 2>&1 &
  RELAY_PID=$!
  for ((attempt = 0; attempt < 200; attempt += 1)); do
    [ -S "$SOCKET_DIR/prepared-db.sock" ] && break
    sleep 0.05
  done
  [ -S "$SOCKET_DIR/prepared-db.sock" ] || refuse relay-start
  acl socket "$SOCKET_DIR/prepared-db.sock" || refuse acl

  # The shared record is taken exclusively before the container that carries this run's name can
  # exist, so exactly one owner of that name is persisted before Docker is asked for it. A refused
  # claim is an earlier attempt's unresolved record: nothing is started under that name here.
  bash "$CI" prepared-fixture-claim "$CHILD_NAME" > /dev/null 2>&1 || refuse fixture-claim
  CLAIMED=1

  # One attached run under one bounded timeout, started as this run's own tracked child: the signal
  # handlers installed above can then end and reap exactly that timeout and nothing else on the host.
  # A run that outlives the bound is its own refusal, and the container it named is settled by the
  # shared cleanup before the relay it dialled is closed.
  rc=0
  timeout --kill-after=30 "$time_want" bash "$CI" prepared-docker -- "${docker_args[@]}" \
    > "$LOG" 2>&1 &
  RUN_PID=$!
  wait "$RUN_PID" || rc=$?
  RUN_PID=''
  engine_evidence "$rc"
  verify_sealed after-child
  case "$ENGINE_OUTCOME" in
    timeout-or-kill) refuse timeout ;;
    pre-entry) refuse engine-pre-entry ;;
    protocol) refuse engine-protocol ;;
    status-mismatch) refuse engine-status-mismatch ;;
    exited) end_rc="$ENGINE_END" ;;
  esac

  # The install's own status and the subset's are read once and kept as the child measured them: a
  # bounded decimal, or `unrun` when the boundary stopped before that stage. Nothing here normalises a
  # status into a verdict, and a status the confined half printed in any other shape is a refusal.
  sdk_state='unrun'; sdk_consumer='absent'; sdk_yaml='unrun'; subset_state='unrun'
  line="$(sed -n '/^PREPARED_SDK exit=/p' "$LOG" | tail -n 1)"
  if [ -n "$line" ]; then
    [[ $line =~ ^PREPARED_SDK\ exit=([0-9]{1,3})\ consumer=(outside-repo|absent)\ yaml=(matched|unmatched|unrun)$ ]] \
      || refuse sandbox
    sdk_state=$((10#${BASH_REMATCH[1]}))
    sdk_consumer="${BASH_REMATCH[2]}"
    sdk_yaml="${BASH_REMATCH[3]}"
  fi
  line="$(sed -n '/^PREPARED_CHILD subset exit=/p' "$LOG" | tail -n 1)"
  if [ -n "$line" ]; then
    [[ $line =~ ^PREPARED_CHILD\ subset\ exit=([0-9]{1,3})$ ]] || refuse sandbox
    subset_state=$((10#${BASH_REMATCH[1]}))
  fi
  [ "$sdk_state" = 'unrun' ] || [ "$sdk_state" -le 255 ] || refuse sandbox
  [ "$subset_state" = 'unrun' ] || [ "$subset_state" -le 255 ] || refuse sandbox

  if [ "$end_rc" != 0 ]; then
    # Whatever stopped this run, the two child statuses are stated as they were measured, and a subset
    # that never started says so instead of leaving its silence to be read as a pass.
    say "SDK_INSTALL exit=$sdk_state consumer=$sdk_consumer yaml=$sdk_yaml"
    if [ "$subset_state" = 'unrun' ]; then
      say 'SUBSET verdict=unrun'
    elif [ "$end_rc" = 1 ]; then
      say "SUBSET exit=$subset_state verdict=subset-failed"
    else
      say "SUBSET exit=$subset_state verdict=unscored"
    fi
  fi

  if [ "$end_rc" = 2 ]; then
    token="$(sed -n 's/^PREPARED_BLOCKED \([a-z0-9-]\{1,40\}\)$/\1/p' "$LOG" | tail -n 1)"
    case "$token" in
      preflight|env|network|privacy|root|ns|markers|env-file) refuse "$token" ;;
      dsn-slot|dsn-address|dsn-port|dsn-database|identity) refuse "$token" ;;
      port-busy|port-open|relay|relay-close|subset-precondition) refuse "$token" ;;
      sdk-install|sdk-unexpected) refuse "$token" ;;
      version-node|version-npm|version-pnpm|version-python|version-awk) refuse "$token" ;;
      version-fastapi|version-uvicorn|version-pyyaml|version-tsc) refuse "$token" ;;
      *) refuse confined ;;
    esac
  fi
  if [ "$end_rc" = 1 ]; then
    token="$(sed -n 's/^PREPARED_FAILED \([a-z0-9-]\{1,40\}\)$/\1/p' "$LOG" | tail -n 1)"
    case "$token" in
      subset|assertions|sdk-install|consumer|yaml) failed "$token" ;;
      *) failed confined ;;
    esac
  fi
  [ "$end_rc" = 0 ] || refuse sandbox

  # Every attested fact is re-read and required to be the exact line this file defines: the public
  # verdict is this launcher's own statement, not a transcription of the child's, and an absent
  # preflight can never stand in for a passing one.
  markers=(
    "env|PREPARED_ENV allowlist=ok"
    "network|PREPARED_NET lo=1 ipv4_routes=0 ipv6_others=0 loopback=ok"
    "privacy|PREPARED_PRIVS no_new_privs=1 cap_inh=0 cap_prm=0 cap_eff=0 cap_bnd=0 cap_amb=0"
    "root|PREPARED_ROOT root=readonly mounts=readonly tmp=bounded"
    "ns|PREPARED_NS ipc=private pid=private"
    "markers|PREPARED_MARKERS docker_socket=absent sentinel=absent github_env=absent env_file=absent"
    "dsn|PREPARED_DSN slots=2 loopback=same app=prepared_app ledger=prepared_ledger"
    "sandbox|PREPARED_VERSION node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"
    "port-busy|PREPARED_PORTS app=free ai=free db=free"
    "port-open|PREPARED_CLOSED port=refused"
    "relay|PREPARED_RELAY loopback=inside"
    "relay-close|PREPARED_RELAY_CLOSED port=closed"
    "identity|PREPARED_IDENTITY app=prepared_app ledger=prepared_ledger"
    "sdk-install|PREPARED_SDK exit=0 consumer=outside-repo yaml=matched"
    "yaml|PREPARED_YAML installed=matched"
    "subset|PREPARED_CHILD subset exit=0"
    "assertions|PREPARED_SUBSET verdict=subset-passed assertions=$CHECKS_WANT/$CHECKS_WANT"
  )
  for line in "${markers[@]}"; do
    grep -Fxq "${line#*|}" "$LOG" || refuse "${line%%|*}"
  done

  # The same sealed bytes are measured once more, after the child's own output and before this
  # launcher states any verdict, so the evidence that passes names bytes that did not change.

  say "VERSIONS node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"
  say "NETWORK interfaces=lo ipv4_egress=none ipv6_egress=none loopback=ok no_new_privs=1 capabilities=zero"
  say "ROOT root=readonly mounts=readonly tmpfs=bounded"
  say "NS ipc=private pid=private"
  say "DSN slots=2 loopback=same port=matched databases=prepared"
  say "IDENTITY app=$APP_DB_WANT ledger=$LEDGER_DB_WANT"
  say "MARKERS docker_socket=absent sentinel=absent github_env=absent env_file=absent"
  say "PORTS app=free ai=free db=free closed_before_relay=yes"
  say "SDK_INSTALL exit=0 consumer=outside-repo yaml=matched"
  say "SUBSET exit=0 assertions=$CHECKS_WANT/$CHECKS_WANT verdict=subset-passed"
  # The verdict is not stated here: the exit path settles the shared record, closes the relay and
  # disposes the staged material first, and only a complete teardown lets that passing line be printed.
  exit 0
}

# ---------------------------------------------------------------------------------- confined half

mark() { printf '%s\n' "$*"; }

# The one terminal path of the confined half. The relay this boundary started is stopped and reaped
# first, and the loopback port it held must be refused again before any marker this file declares is
# printed: a closure that cannot be proved is the fixed `relay-close` refusal whatever the stage that
# led here had decided, and a relay that was never started is simply not part of the question.
conclude() {
  local status="$1" reason="${2:-confined}"
  trap - EXIT
  if [ -n "$RELAY_INSIDE" ]; then
    halt RELAY_INSIDE || reason='relay-close'
    [ "$reason" = relay-close ] || probe closed "$PORT_WANT" || reason='relay-close'
    if [ "$reason" = relay-close ]; then
      mark 'PREPARED_BLOCKED relay-close'
      mark 'PREPARED_CONFINED_END exit=2'
      exit 2
    fi
    mark 'PREPARED_RELAY_CLOSED port=closed'
  fi
  case "$status" in
    0) mark 'PREPARED_CONFINED_END exit=0' ;;
    1) mark "PREPARED_FAILED $reason"; mark 'PREPARED_CONFINED_END exit=1' ;;
    *) mark "PREPARED_BLOCKED $reason"; mark 'PREPARED_CONFINED_END exit=2' ;;
  esac
  case "$status" in 0) exit 0 ;; 1) exit 1 ;; *) exit 2 ;; esac
}

cblocked() { conclude 2 "$1"; }
cfailed() { conclude 1 "$1"; }
cpassed() { conclude 0 ''; }

# An unexpected end stops and reaps the relay this half owns and prints nothing else, so a run that
# never reached a terminal marker stays distinguishable from one that did: the missing
# PREPARED_CONFINED_END is the interruption, never a verdict of this file.
relay_abandon() {
  local status=$?
  trap - EXIT
  if [ -n "$RELAY_INSIDE" ]; then halt RELAY_INSIDE || true; fi
  exit "$status"
}

# The install's own status, stated once exactly as the child returned it, and the run it stops: the
# subset is named unrun because it never started. The raw status is one bash can return, no wider.
sdk_stop() {
  mark "PREPARED_SDK exit=$1 consumer=$2 yaml=$3"
  mark 'PREPARED_SUBSET verdict=unrun'
  case "$4" in
    assertion) cfailed "$5" ;;
    *) cblocked "$5" ;;
  esac
}

# One bounded TCP probe: `free` answers a bind and nothing else, `open` and `closed` a connection.
probe() {
  "$B_PYTHON" - "$1" "$2" <<'PY'
import socket, sys
mode, port = sys.argv[1], int(sys.argv[2])
sock = socket.socket()
if mode == "free":
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind(("127.0.0.1", port))
    finally:
        sock.close()
    raise SystemExit(0)
sock.settimeout(2.0)
reachable = sock.connect_ex(("127.0.0.1", port)) == 0
sock.close()
raise SystemExit(0 if reachable == (mode == "open") else 1)
PY
}

# The environment first: every name this boundary holds must be one the launcher itself set, and
# neither database URL may be among them — they arrive as a file, never as a variable.
env_allowlisted() {
  local name
  while IFS= read -r name; do
    [[ $name =~ $ENV_ALLOW ]] || return 1
  done < <(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p')
}

# One loopback round trip through the pinned runtime's own Node: the reason the private network
# namespace is usable at all is that this answers and nothing leaves the host.
loopback_round_trip() {
  node -e 'const net=require("node:net");const server=net.createServer((c)=>{c.end("ok")});const timer=setTimeout(()=>{process.exit(1)},15000);server.listen(0,"127.0.0.1",()=>{const client=net.connect(server.address().port,"127.0.0.1");let seen="";client.on("data",(d)=>{seen+=d});client.on("error",()=>process.exit(1));client.on("end",()=>{clearTimeout(timer);server.close();process.exit(seen==="ok"?0:1)})});'
}

# `NoNewPrivs: 1` with all five capability sets of the kernel present and empty.
capabilities_zero() {
  "$B_AWK" '
    $1 == "NoNewPrivs:" { nnp++; if ($2 != "1") bad = 1 }
    $1 ~ /^Cap(Inh|Prm|Eff|Bnd|Amb):$/ { caps++; if ($2 != "0000000000000000") bad = 1 }
    END { exit (nnp == 1 && caps == 5 && !bad) ? 0 : 1 }' "/proc/$$/status"
}

# The shared helper's rule for a loopback-only namespace: `::1/128` on lo and the kernel's own
# unreachable default are the only records allowed, and an empty table is fine too.
ipv6_no_egress() {
  "$B_AWK" '
    NF == 0 { next }
    $1 == "00000000000000000000000000000001" && $2 == "80" && $10 == "lo" { next }
    $1 == "00000000000000000000000000000000" && $2 == "00" && $9 == "00200200" && $10 == "lo" { next }
    { exit 1 }' /proc/net/ipv6_route
}

# The read-only root filesystem and the five readonly binds, read from the kernel's own mount table:
# `/` carries `ro` and so does each mount point this boundary was given, and no other host path is
# mounted at all.
readonly_mounts() {
  "$B_AWK" -v list="$B_REPO $B_TOOLS $B_BUNDLE $B_RELAY $B_SECRETS_DIR" '
    BEGIN { n = split(list, want, " "); for (i = 1; i <= n; i++) need[want[i]] = 0 }
    {
      ro = 0
      m = split($6, option, ",")
      for (i = 1; i <= m; i++) if (option[i] == "ro") ro = 1
      if ($5 == "/" && ro != 1) bad = 1
      for (p in need) if ($5 == p) { need[p] = 1; if (ro != 1) bad = 1 }
    }
    END {
      if (bad) exit 1
      for (p in need) if (need[p] != 1) exit 1
      exit 0
    }' /proc/self/mountinfo
}

# The one writable mount is the dedicated tmpfs at /tmp, and the private IPC namespace holds no
# shared memory mount at all — both facts come from that same table rather than from a probe.
bounded_tmp() {
  "$B_AWK" '
    {
      sep = 0
      for (i = 7; i <= NF; i++) if ($i == "-") { sep = i; break }
      if (sep == 0) next
      ro = 0
      m = split($6, option, ",")
      for (i = 1; i <= m; i++) if (option[i] == "ro") ro = 1
      if ($5 == "/tmp") { found = 1; if ($(sep + 1) != "tmpfs" || ro) bad = 1 }
      if ($5 == "/dev/shm") shm = 1
    }
    END { exit (found == 1 && bad != 1 && shm != 1) ? 0 : 1 }' /proc/self/mountinfo
}

# The PID namespace is this container's own: this shell is its pid 1 and the one uid/gid is the confined
# one. The kernel reports one `NSpid:` line per task holding one number per level, so the entry here is
# exactly one numeric entry, and it is `1`. The file is this shell's own `/proc/$$/status` — `/proc/self`
# would be the pinned awk's, not the namespace's first process.
pid_private() {
  [ "$$" = 1 ] || return 1
  [ "$(id -u)" = 65532 ] && [ "$(id -g)" = 65532 ] || return 1
  "$B_AWK" '
    $1 == "NSpid:" { seen++; if (NF != 2 || $2 != "1") bad = 1 }
    END { exit (seen == 1 && bad != 1) ? 0 : 1 }' "/proc/$$/status"
}

# Exactly the two allowlisted lines of the one mounted DSN file, read one at a time and never
# evaluated: the file is this boundary's only copy of the two URLs, so its shape is checked as
# strictly as the values are.
read_slots() {
  local line count=0
  [ -f "$B_SECRETS" ] && [ -r "$B_SECRETS" ] || cblocked dsn-slot
  while IFS= read -r line; do
    count=$((count + 1))
    [ "$count" -le 2 ] || cblocked dsn-slot
    case "$line" in
      "$APP_SLOT="*) APP_DSN="${line#"$APP_SLOT="}" ;;
      "$LEDGER_SLOT="*) LEDGER_DSN="${line#"$LEDGER_SLOT="}" ;;
      *) cblocked dsn-slot ;;
    esac
  done < "$B_SECRETS"
  [ "$count" = 2 ] || cblocked dsn-slot
  [ -n "$APP_DSN" ] && [ -n "$LEDGER_DSN" ] || cblocked dsn-slot
}

# One handed-over URL, parsed and never echoed: the same strict shape the launcher checked outside,
# then the two facts this boundary depends on — the caller's one numeric loopback port, and the
# database name the pair is expected to hold.
slot() {
  local value="$1" want_db="$2" port database
  [[ $value =~ ^postgres(ql)?://([^[:space:]/?#]+@)?127\.0\.0\.1:([0-9]{1,5})/([A-Za-z0-9_][A-Za-z0-9_.-]*)(\?[^[:space:]]*)?$ ]] \
    || cblocked dsn-address
  port="${BASH_REMATCH[3]}"; database="${BASH_REMATCH[4]}"
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((10#$port <= 65535)) || cblocked dsn-port
  [ "$((10#$port))" = "$PORT_WANT" ] || cblocked dsn-port
  [ "$database" = "$want_db" ] || cblocked dsn-database
}

# One read-only Prisma read of `current_database()`: the database the pair actually holds, read over
# the relay and never taken from the file. Its one line of output is the name; everything else it
# says stays in a private log.
prisma_database() {
  printf '%s\n' "$1" | node "$B_TMP/prepared-identity.cjs" 2> "$B_TMP/prepared-identity.log"
}

write_identity_program() {
  cat > "$B_TMP/prepared-identity.cjs" <<'JS'
"use strict";
// One read-only query over the handed-over URL: the database name and nothing else. The URL arrives on
// stdin, so it is never an argument of this process and never part of its environment.
const { PrismaClient } = require("/repo/packages/db/node_modules/@prisma/client");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const url = input.trim();
  if (url === "") { process.exitCode = 1; return; }
  const prisma = new PrismaClient({ datasourceUrl: url });
  (async () => {
    try {
      const rows = await prisma.$queryRawUnsafe("SELECT current_database() AS name");
      const name = Array.isArray(rows) && rows.length === 1 ? rows[0].name : "";
      if (typeof name !== "string" || name === "") { process.exitCode = 1; return; }
      process.stdout.write(name + "\n");
    } catch {
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  })();
});
JS
}

confined() {
  local sentinel="${1:-}"
  local port="${PREPARED_COMMON_PORT:-}" app_port="${CONVERSATIONS_PREPARED_APP_PORT:-}"
  local ai_port="${CONVERSATIONS_PREPARED_AI_PORT:-}" tool
  local modules='' consumer='' counts='' passed='' total='' rc=0 attempt ready=0
  local fastapi='' uvicorn='' yaml='' database=''

  trap relay_abandon EXIT
  mark 'PREPARED_CONFINED_BEGIN'

  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && [[ $app_port =~ ^[1-9][0-9]{0,4}$ ]] \
    && [[ $ai_port =~ ^[1-9][0-9]{0,4}$ ]] || cblocked preflight
  PORT_WANT=$((10#$port))

  # ---- the environment before anything is read: the two URLs must not be variables of this process.
  env_allowlisted || cblocked env
  mark 'PREPARED_ENV allowlist=ok'

  # ---- one private HOME before anything a tool might write into, then the staged tools themselves.
  mkdir -p "$B_TMP/home"; chmod 700 "$B_TMP/home"
  for tool in node npm pnpm python; do
    [ "$(command -v "$tool")" = "$B_TOOLS/bin/$tool" ] || cblocked "version-$tool"
  done
  # The pinned image's own awk is the one this file uses: the runner's alternatives link is not here
  # and must never be reached through a staged copy.
  [ -x "$B_AWK" ] || cblocked version-awk
  [ "$(node --version)" = "v$NODE_WANT" ] || cblocked version-node
  [ "$(npm --version)" = "$NPM_WANT" ] || cblocked version-npm
  [ "$(pnpm --version)" = "$PNPM_WANT" ] || cblocked version-pnpm
  [ "$(python --version 2>&1)" = "Python $PYTHON_WANT" ] || cblocked version-python
  [ "$(printf 'a b\n' | "$B_AWK" '{print $2}')" = 'b' ] || cblocked version-awk
  modules="$(python -c 'import fastapi, uvicorn, yaml; print(fastapi.__version__, uvicorn.__version__, yaml.__version__)' 2>/dev/null)" \
    || cblocked version-fastapi
  read -r fastapi uvicorn yaml <<<"$modules" || true
  [ "${fastapi:-}" = "$FASTAPI_WANT" ] || cblocked version-fastapi
  [ "${uvicorn:-}" = "$UVICORN_WANT" ] || cblocked version-uvicorn
  [ "${yaml:-}" = "$YAML_WANT" ] || cblocked version-pyyaml
  [ "$("$B_TSC" --version)" = "Version $TSC_WANT" ] || cblocked version-tsc
  mark "PREPARED_VERSION node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"

  # ---- the namespace itself: one interface, no egress route in either family, and one working
  # loopback round trip through the pinned runtime.
  [ "$("$B_AWK" -F: 'NR > 2 { n = $1; gsub(/ /, "", n); print n }' /proc/net/dev | sort -u | tr '\n' ' ')" = 'lo ' ] \
    || cblocked network
  [ "$(wc -l < /proc/net/route)" -eq 1 ] || cblocked network
  [ ! -r /proc/net/ipv6_route ] || ipv6_no_egress || cblocked network
  [ ! -r /proc/net/if_inet6 ] || [ -z "$("$B_AWK" 'NF { print $6 }' /proc/net/if_inet6 | grep -vx lo || true)" ] \
    || cblocked network
  loopback_round_trip || cblocked network
  mark 'PREPARED_NET lo=1 ipv4_routes=0 ipv6_others=0 loopback=ok'

  # ---- no privilege can be regained and none is held, as far as this boundary can be read.
  capabilities_zero || cblocked privacy
  mark 'PREPARED_PRIVS no_new_privs=1 cap_inh=0 cap_prm=0 cap_eff=0 cap_bnd=0 cap_amb=0'

  # ---- the root filesystem is read-only, each of the five mount points is read-only, the one
  # writable mount is the dedicated /tmp tmpfs, and the root really refuses a write.
  readonly_mounts || cblocked root
  bounded_tmp || cblocked root
  printf 'probe\n' > "$B_TMP/prepared-write-probe" 2>/dev/null || cblocked root
  rm -f -- "$B_TMP/prepared-write-probe" 2>/dev/null || cblocked root
  if ( : > /prepared-write-probe ) 2>/dev/null; then cblocked root; fi
  [ ! -e /prepared-write-probe ] || cblocked root
  mark 'PREPARED_ROOT root=readonly mounts=readonly tmp=bounded'

  # ---- a private PID namespace, and a private IPC one with no shared memory mount.
  pid_private || cblocked ns
  mark 'PREPARED_NS ipc=private pid=private'

  # ---- no reporter surface. The image's own /run and /var are its own and may exist; what this
  # boundary must not see is the daemon socket, the host's sentinel or the job's environment.
  [ ! -e /run/docker.sock ] && [ ! -e /var/run/docker.sock ] || cblocked markers
  [ -n "$sentinel" ] || cblocked markers
  case "$sentinel" in /*) : ;; *) cblocked markers ;; esac
  [ ! -e "$sentinel" ] || cblocked markers
  [ ! -d "${sentinel%/*}" ] || cblocked markers
  if head -c 1 -- "$sentinel" > /dev/null 2>&1; then cblocked markers; fi
  env | grep -q '^GITHUB_' && cblocked markers
  [ ! -e "$B_REPO/.env" ] && [ ! -e "$B_REPO/apps/api/.env" ] || cblocked env-file
  mark 'PREPARED_MARKERS docker_socket=absent sentinel=absent github_env=absent env_file=absent'

  # ---- the two URLs, as the two lines of the one mounted file, and the two facts they must share.
  read_slots
  slot "$APP_DSN" "$APP_DB_WANT"
  slot "$LEDGER_DSN" "$LEDGER_DB_WANT"
  [ "$APP_DSN" != "$LEDGER_DSN" ] || cblocked dsn-database
  mark 'PREPARED_DSN slots=2 loopback=same app=prepared_app ledger=prepared_ledger'

  # ---- three ports, pairwise distinct and all free before anything listens.
  [ "$app_port" != "$ai_port" ] && [ "$app_port" != "$port" ] && [ "$ai_port" != "$port" ] \
    || cblocked port-busy
  for tool in "$app_port" "$ai_port" "$port"; do probe free "$tool" || cblocked port-busy; done
  mark 'PREPARED_PORTS app=free ai=free db=free'

  # ---- the database port is closed until this boundary's own relay opens it: a connection that
  # succeeded here would be a route around the socket, so it is the one negative fact measured.
  probe closed "$port" || cblocked port-open
  mark 'PREPARED_CLOSED port=refused'

  # ---- the socket must be there and usable before anything else runs: an absent or ACL-denied
  # socket is a precondition of the whole boundary, refused before the subset exists.
  [ -S "$B_SOCKET" ] || cblocked relay
  "$B_PYTHON" "$HERE/conversations-prepared-relay.py" inside "$B_SOCKET" "$port" \
    > "$B_TMP/prepared-relay-inside.log" 2>&1 &
  RELAY_INSIDE=$!
  for ((attempt = 0; attempt < 200; attempt += 1)); do
    if probe open "$port"; then ready=1; break; fi
    sleep 0.05
  done
  [ "$ready" = 1 ] || cblocked relay
  mark 'PREPARED_RELAY loopback=inside'

  # ---- the two databases this pair actually holds, each read once, read-only, through Prisma.
  write_identity_program
  database="$(prisma_database "$APP_DSN")" || cblocked identity
  [ "$database" = "$APP_DB_WANT" ] || cblocked identity
  database="$(prisma_database "$LEDGER_DSN")" || cblocked identity
  [ "$database" = "$LEDGER_DB_WANT" ] || cblocked identity
  mark "PREPARED_IDENTITY app=$APP_DB_WANT ledger=$LEDGER_DB_WANT"

  # ---- the external install is made here, offline, inside the boundary, from the staged tarball.
  rc=0
  bash "$B_REPO/tests/acceptance/conversations/offline-consumer.sh" \
    --keep-consumer-dir "$B_BUNDLE" > "$B_TMP/prepared-sdk-install.log" 2>&1 || rc=$?
  # The installer's own contract is carried across as it stands: 1 is an assertion it made, 2 an input
  # it could not find, and any other status keeps its raw value and is scored as neither.
  case "$rc" in
    0) : ;;
    1) sdk_stop 1 absent unrun assertion sdk-install ;;
    2) sdk_stop 2 absent unrun missing sdk-install ;;
    *) sdk_stop "$rc" absent unrun unexpected sdk-unexpected ;;
  esac
  consumer="$(sed -n 's/^CONVERSATIONS_OFFLINE_CONSUMER_DIR=//p' "$B_TMP/prepared-sdk-install.log" | tail -n 1)"
  consumer="$(readlink -f -- "$consumer" 2>/dev/null || true)"
  case "$consumer" in
    "$B_REPO"|"$B_REPO"/*|'') sdk_stop 0 outside-repo unmatched assertion consumer ;;
    /*) : ;;
    *) sdk_stop 0 outside-repo unmatched assertion consumer ;;
  esac
  # After a successful install the expected installed artifact is an assertion, not a precondition: a
  # missing or repacked contract is this run's own failure, and neither is reported as a lost input.
  [ -f "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" ] \
    || sdk_stop 0 outside-repo unmatched assertion consumer
  cmp -s "$B_REPO/packages/conversations/openapi/v1.yaml" \
    "$consumer/node_modules/@teekirol/conversations/openapi/v1.yaml" \
    || sdk_stop 0 outside-repo unmatched assertion yaml
  mark 'PREPARED_SDK exit=0 consumer=outside-repo yaml=matched'
  mark 'PREPARED_YAML installed=matched'

  # ---- the ordinary named selection, exactly once, with the two slots this boundary was given: the
  # URLs are passed to that one child alone, and never appear in this process's own environment.
  rc=0
  env CI=true npm_config_update_notifier=false "CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR=$consumer" \
    "$APP_SLOT=$APP_DSN" "$LEDGER_SLOT=$LEDGER_DSN" \
    pnpm test:conversations --subset prepared-recovery > "$B_TMP/prepared-subset.log" 2>&1 || rc=$?
  mark "PREPARED_CHILD subset exit=$rc"
  [ "$rc" != 2 ] || cblocked subset-precondition
  [ "$rc" = 0 ] || cfailed subset
  grep -q '^Verdict: SUBSET PASSED' "$B_TMP/prepared-subset.log" || cfailed assertions
  counts="$(sed -n 's/^mounted prepared recovery acceptance: \([0-9]\{1,3\}\)\/\([0-9]\{1,3\}\) checks passed.*$/\1 \2/p' "$B_TMP/prepared-subset.log" | tail -n 1)"
  read -r passed total <<<"${counts:-0 0}"
  [ "$passed" = "$CHECKS_WANT" ] && [ "$total" = "$CHECKS_WANT" ] || cfailed assertions
  mark "PREPARED_SUBSET verdict=subset-passed assertions=$passed/$total"
  cpassed
}

# ------------------------------------------------------------------------------------------- entry

main() {
  local role="${1:-}"
  [ "$#" -eq 0 ] || shift
  case "$role" in
    '') outer ;;
    '--confined') [ "$#" -eq 1 ] || refuse usage; confined "$1" ;;
    '-h'|'--help') usage ;;
    *) refuse usage ;;
  esac
}

main "$@"
