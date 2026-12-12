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
# POSIX ACLs for the confined uid, enters one pinned linux/amd64 container and prints fixed verdict
# lines. With `--confined` it is the half that runs inside that container: the identity, read-only,
# network, privilege and marker preflights, the port proofs, the private relay's inside end, the two
# database URLs read from one mounted regular file, the two independent read-only Prisma identity
# reads, the offline SDK install and one `pnpm test:conversations --subset prepared-recovery`.
#
# The topology is fixed and nothing about it is guessed. The image is the pinned
# `ubuntu@sha256:b752…` linux/amd64 digest, started with `--pull never` after the pull this job staged,
# with `--network none`, `--ipc none`, a private PID namespace, a read-only root filesystem, every
# capability dropped, `no-new-privileges:true`, uid/gid 65532 and one bounded private `/tmp` tmpfs.
# Exactly five bind mounts reach the child, all of them read-only, at /repo, /tools,
# /bundle/teekirol-conversations.tgz, /relay and /secrets: no host /usr, /run, /var, daemon socket or
# reporting path is mounted, and the child's environment is what the launcher sets and nothing else.
# The two database URLs never appear in a Docker argument or in the container's environment — they
# reach it as two opaque lines in one regular file. The outside relay owns the one Unix socket and
# dials the single numeric loopback PostgreSQL port both DSNs name; inside, the same file listens on
# TCP 127.0.0.1 at that port. There is no fallback: an absent image, interpreter, ACL library or SQL
# slot is a refusal, never a wider bind.
#
# Exit codes: 0 the subset passed with every attested marker; 1 the subset ran and an assertion
# failed; 2 a missing or invalid precondition.
#
# Child output is never printed. The confined half's stdout and stderr go to one private 0600 log
# inside a fresh 0700 `mktemp -d` directory under ${TMPDIR:-/tmp}/teekirol-prepared-recovery.XXXXXXXX,
# which a failed run keeps and no line names.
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
B_SCRIPT='/repo/.github/ci/conversations-prepared-recovery.sh'
B_PYTHON='/tools/bin/python'; B_AWK='/tools/bin/awk'; B_TSC='/tools/bin/tsc'; B_CURL='/tools/bin/curl'

# One pinned image, the one identity this boundary may enter, and the one private daemon transport it
# may be entered through. There is no alternative and no fallback pull: the image is staged before
# this file runs and started with `--pull never`.
RUNTIME_WANT='ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486'
DOCKER_SOCKET='unix:///var/run/docker.sock'
CHILD_LABEL='teekirol-prepared-recovery-child'
CHILD_NAME_RE='^conversations-prepared-run-[0-9a-f]{12}$'
PAIR_NAME_RE='^conversations-prepared-pg-[0-9a-f]{12}$'
TIME_WANT=1500

# The complete environment this boundary may hold: what the launcher sets and what bash adds to any
# child. Nothing else survives the entrypoint's `env -i` before the private file is read.
ENV_ALLOW='^(PATH|HOME|TMPDIR|LANG|LC_ALL|TSC|PREPARED_COMMON_PORT|CONVERSATIONS_HTTP_PYTHON|CONVERSATIONS_PREPARED_APP_PORT|CONVERSATIONS_PREPARED_AI_PORT|PWD|OLDPWD|SHLVL|_)$'

NODE_WANT='22.24.0'; NPM_WANT='10.9.9'; PNPM_WANT='10.12.1'; TSC_WANT='5.8.3'
PYTHON_WANT='3.12.16'; FASTAPI_WANT='0.115.12'; UVICORN_WANT='0.34.2'; YAML_WANT='6.0.4'
CHECKS_WANT=66

APP_SLOT='CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN'
LEDGER_SLOT='CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN'
APP_PORT_FLAG='CONVERSATIONS_PREPARED_APP_PORT'; AI_PORT_FLAG='CONVERSATIONS_PREPARED_AI_PORT'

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

WORK=''; LOG=''; SOCKET_DIR=''; RELAY_PID=''; RELAY_INSIDE=''; REPORT_DIR=''
STAGE=''; SENTINEL=''; CHILD_NAME=''; DOCKER_CONFIG=''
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
# environment carries them, and this regular file is the only copy inside the boundary.
stage_secrets() {
  local file="$STAGE/secrets/prepared-dsn"
  mkdir -m 700 -- "$STAGE/secrets" || refuse stage
  printf '%s=%s\n%s=%s\n' "$APP_SLOT" "$APP_DSN" "$LEDGER_SLOT" "$LEDGER_DSN" > "$file" \
    || refuse secrets
  chmod 600 -- "$file" || refuse secrets
  [ "$(wc -l < "$file")" = 2 ] || refuse secrets
  [ "$(ls -A -- "$STAGE/secrets")" = 'prepared-dsn' ] || refuse secrets
  acl file "$file" || refuse acl
}

# One fresh, private, sealed tree: the commit's own trusted inputs, the generated build output the
# earlier steps produced, and nothing else. No `.git`, no `.env` and no report enters it, and the two
# roots the boundary mounts are gated for the confined uid by the ACLs above and by nothing wider.
stage_boundary() {
  local relative
  local -a paths=()
  STAGE="$WORK/stage"
  mkdir -m 700 -- "$STAGE" || refuse stage
  mkdir -m 700 -- "$STAGE/repo" || refuse stage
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
  [ ! -e "$STAGE/repo/.git" ] && [ ! -e "$STAGE/repo/.env" ] || refuse stage
  [ -f "$STAGE/repo/package.json" ] || refuse stage
  [ -f "$STAGE/repo/.github/ci/conversations-prepared-recovery.sh" ] || refuse stage
  [ -f "$STAGE/repo/tests/acceptance/conversations/run.mjs" ] || refuse stage
  check_stage_links || refuse stage-link
  acl tree "$STAGE/repo" "$STAGE/tools" || refuse acl
  acl file "$PREPARED_SDK_TARBALL" || refuse acl
  stage_secrets
}

# The one private daemon transport: the runner's own local Unix socket and an empty private config,
# through the shared helper, so the inspector, the run and the cleanup all reach the same engine and
# no ambient host, context or certificate can redirect them.
drun() { bash "$CI" prepared-docker -- "$@"; }

# Only this run's own container is ever removed, and only by the full immutable ID that a conclusive
# enumeration of its generated name returned after its own label was read back. A Docker that cannot
# answer removes nothing, and `--rm` is the other half of the same guarantee.
cleanup_child() {
  local ids='' id='' owner=''
  [ -n "${CHILD_NAME:-}" ] || return 0
  ids="$(drun ps -aq --no-trunc --filter "name=^/$CHILD_NAME\$" 2>/dev/null)" || return 0
  for id in $ids; do
    [[ $id =~ ^[0-9a-f]{64}$ ]] || continue
    owner="$(drun inspect --format "{{.Name}} {{index .Config.Labels \"$CHILD_LABEL\"}}" "$id" 2>/dev/null)" \
      || continue
    [ "$owner" = "/$CHILD_NAME $CHILD_NAME" ] || continue
    drun rm -fv "$id" > /dev/null 2>&1 || true
  done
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

# The staged tools are inspected, never executed, before the boundary exists. `awk` is staged because
# the runner's /usr/bin/awk is an /etc/alternatives link into a directory this boundary never mounts.
check_toolchain() {
  local tool real
  [ -n "${PREPARED_TOOLCHAIN:-}" ] || refuse toolchain
  case "$PREPARED_TOOLCHAIN" in /*) : ;; *) refuse toolchain ;; esac
  [ -d "$PREPARED_TOOLCHAIN" ] && [ -x "$PREPARED_TOOLCHAIN" ] || refuse toolchain
  TOOLCHAIN="$(cd "$PREPARED_TOOLCHAIN" && pwd -P)"
  [ -d "$TOOLCHAIN/bin" ] || refuse toolchain
  for tool in node npm pnpm tsc python awk; do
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
  [ "${#DIGEST_LINES[@]}" -eq 0 ] || emit "$dir/prepared-recovery-digests.tsv" "${DIGEST_LINES[@]}"
  emit "$dir/prepared-recovery-verdict.txt" "exit=$1"
}

# The launcher owns the private log for as long as it can still be read: a failed run keeps it and a
# passing run leaves nothing behind. Its directory is never named on stdout or in the report.
finish() {
  local status=$?
  [ -z "${RELAY_PID:-}" ] || kill "$RELAY_PID" 2>/dev/null || true
  write_report "$status" || true
  if [ "$status" = 0 ] && [ -n "${WORK:-}" ]; then
    rm -rf -- "$WORK" || true
  fi
}

# ------------------------------------------------------------------------------------ outer launcher

outer() {
  local tool link rc=0 end_rc='' token='' line attempt
  local sdk_state='' sdk_consumer='' sdk_yaml='' subset_state=''
  local app_port ai_port db_port app_database ledger_database
  local -a sandbox markers

  command -v bwrap >/dev/null 2>&1 || refuse bwrap
  for tool in git sha256sum readlink mktemp sed grep stat sleep; do
    command -v "$tool" >/dev/null 2>&1 || refuse tool
  done
  [ -x /usr/bin/python3 ] || refuse relay-python

  check_checkout
  check_toolchain
  check_bundle

  read_slot "$APP_SLOT" app; APP_DSN="$SLOT_VALUE"; db_port="$SLOT_PORT"; app_database="$SLOT_DATABASE"
  read_slot "$LEDGER_SLOT" ledger; LEDGER_DSN="$SLOT_VALUE"; ledger_database="$SLOT_DATABASE"
  [ "$app_database" != "$ledger_database" ] || refuse slot-database
  [ "$SLOT_PORT" = "$db_port" ] || refuse slot-port

  app_port="${!APP_PORT_FLAG:-16482}"; ai_port="${!AI_PORT_FLAG:-16481}"
  for tool in "$app_port" "$ai_port"; do
    [[ $tool =~ ^[1-9][0-9]{0,4}$ ]] && ((10#$tool <= 65535)) || refuse port-flag
  done
  app_port=$((10#$app_port)); ai_port=$((10#$ai_port))
  [ "$app_port" != "$ai_port" ] || refuse port-conflict
  [ "$app_port" != "$db_port" ] && [ "$ai_port" != "$db_port" ] || refuse port-conflict

  check_report_dir

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/teekirol-prepared-recovery.XXXXXXXX")" || refuse work-dir
  chmod 700 "$WORK"
  LOG="$WORK/confined.log"; SOCKET_DIR="$WORK/socket"
  mkdir "$SOCKET_DIR"; chmod 700 "$SOCKET_DIR"
  : > "$LOG"; chmod 600 "$LOG"
  : > "$WORK/git-mask"; chmod 600 "$WORK/git-mask"
  trap finish EXIT; trap 'exit 130' INT; trap 'exit 143' TERM

  say "ATTEST sha=$HEAD_SHA checkout=bound-readonly"
  say "INPUTS compiled=${#COMPILED_INPUTS[@]} digests=sha256"
  # Each measured file is named by its repository-relative path with its own SHA-256, so the published
  # manifest pairs the build with the commit it was made from after this runner is gone. No host path,
  # DSN, credential or child text can reach these lines: the names are constants above and the values
  # are the digests `check_checkout` and `check_bundle` just measured.
  for line in "${DIGEST_LINES[@]}"; do
    say "DIGEST path=${line#*  } sha256=${line%%  *}"
  done

  # No host mount beyond this allowlist and no fallback: a missing piece is a refusal, never a wider
  # bind.
  sandbox=("$(command -v bwrap)" --unshare-net --unshare-pid --unshare-ipc --die-with-parent
    --clearenv --cap-drop ALL --ro-bind /usr /usr)
  for link in /bin /lib /lib64; do
    if [ -L "$link" ]; then sandbox+=(--symlink "$(readlink -- "$link")" "$link")
    elif [ -d "$link" ]; then sandbox+=(--ro-bind "$link" "$link"); fi
  done
  sandbox+=(--proc /proc --dev /dev --tmpfs /tmp --ro-bind "$TOOLCHAIN" "$B_TOOLS"
    --dir /bundle --ro-bind "$PREPARED_SDK_TARBALL" "$B_BUNDLE" --ro-bind "$ROOT" "$B_REPO")
  # The .git marker is masked either way it is spelled: a checkout's directory becomes an empty
  # tmpfs and a worktree's parent-relative file becomes an empty file.
  if [ -d "$ROOT/.git" ]; then sandbox+=(--tmpfs "$B_REPO/.git")
  elif [ -e "$ROOT/.git" ]; then sandbox+=(--ro-bind "$WORK/git-mask" "$B_REPO/.git"); fi
  sandbox+=(--ro-bind "$SOCKET_DIR" /relay
    --setenv PATH "$B_TOOLS/bin:/usr/bin:/bin" --setenv HOME /tmp/home --setenv TMPDIR /tmp
    --setenv LANG C.UTF-8 --setenv LC_ALL C.UTF-8 --setenv TSC "$B_TSC"
    --setenv PREPARED_COMMON_PORT "$db_port" --setenv CONVERSATIONS_HTTP_PYTHON "$B_PYTHON"
    --setenv "$APP_PORT_FLAG" "$app_port" --setenv "$AI_PORT_FLAG" "$ai_port"
    --setenv "$APP_SLOT" "$APP_DSN" --setenv "$LEDGER_SLOT" "$LEDGER_DSN"
    --chdir "$B_REPO" -- /bin/bash "$B_SCRIPT" --confined)

  say "BOUNDARY namespaces=net,pid,ipc mounts=usr,bin,lib,lib64,proc,dev,tmp,tools,bundle,repo,relay cap_drop=ALL env=cleared"
  say "TOPOLOGY relay=private-unix-socket inside=127.0.0.1"

  # The outside relay runs on the host's own interpreter with its own output kept private: it is the
  # only process that ever dials the caller's PostgreSQL port.
  "/usr/bin/python3" "$RELAY" outside "$SOCKET_DIR/prepared-db.sock" "$db_port" \
    > "$WORK/relay-outside.log" 2>&1 &
  RELAY_PID=$!
  for ((attempt = 0; attempt < 200; attempt += 1)); do
    [ -S "$SOCKET_DIR/prepared-db.sock" ] && break
    sleep 0.05
  done
  [ -S "$SOCKET_DIR/prepared-db.sock" ] || refuse relay-start

  "${sandbox[@]}" > "$LOG" 2>&1 || rc=$?

  # ----------------------------------------------------------------------- the child's attestation
  grep -Fxq 'PREPARED_CONFINED_BEGIN' "$LOG" || refuse sandbox
  end_rc="$(sed -n 's/^PREPARED_CONFINED_END exit=\([0-9]\{1,3\}\)$/\1/p' "$LOG" | tail -n 1)"
  [ -n "$end_rc" ] && [ "$end_rc" = "$rc" ] || refuse sandbox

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
      preflight|network|privacy|markers|env-file|port-busy|port-open|relay) refuse "$token" ;;
      sdk-install|sdk-unexpected|subset-precondition) refuse "$token" ;;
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
    "sandbox|PREPARED_NET lo=1 ipv4_routes=0 ipv6_others=0"
    "privacy|PREPARED_PRIVS no_new_privs=1 cap_inh=0 cap_prm=0 cap_eff=0 cap_bnd=0 cap_amb=0"
    "markers|PREPARED_MARKERS docker_socket=absent run_dir=absent var_dir=absent github_env=absent env_file=absent"
    "sandbox|PREPARED_VERSION node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"
    "port-busy|PREPARED_PORTS app=free ai=free db=free"
    "port-open|PREPARED_CLOSED port=refused"
    "relay|PREPARED_RELAY loopback=inside"
    "sdk-install|PREPARED_SDK exit=0 consumer=outside-repo yaml=matched"
    "yaml|PREPARED_YAML installed=matched"
    "subset|PREPARED_CHILD subset exit=0"
    "assertions|PREPARED_SUBSET verdict=subset-passed assertions=$CHECKS_WANT/$CHECKS_WANT"
  )
  for line in "${markers[@]}"; do
    grep -Fxq "${line#*|}" "$LOG" || refuse "${line%%|*}"
  done

  say "VERSIONS node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"
  say "NETWORK interfaces=lo ipv4_egress=none ipv6_egress=none no_new_privs=1 capabilities=zero"
  say "MARKERS docker_socket=absent run=absent var=absent github_env=absent env_file=absent"
  say "PORTS app=free ai=free db=free closed_before_relay=yes"
  say "SDK_INSTALL exit=0 consumer=outside-repo yaml=matched"
  say "SUBSET exit=0 assertions=$CHECKS_WANT/$CHECKS_WANT verdict=subset-passed"
  say "VERDICT PASSED"
  exit 0
}

# ---------------------------------------------------------------------------------- confined half

mark() { printf '%s\n' "$*"; }
cblocked() { mark "PREPARED_BLOCKED $1"; mark 'PREPARED_CONFINED_END exit=2'; exit 2; }
cfailed() { mark "PREPARED_FAILED $1"; mark 'PREPARED_CONFINED_END exit=1'; exit 1; }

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

confined() {
  local port="${PREPARED_COMMON_PORT:-}" app_port="${CONVERSATIONS_PREPARED_APP_PORT:-}"
  local ai_port="${CONVERSATIONS_PREPARED_AI_PORT:-}" tool
  local modules='' consumer='' counts='' passed='' total='' rc=0 attempt ready=0

  trap '[ -z "$RELAY_INSIDE" ] || kill "$RELAY_INSIDE" 2>/dev/null || true' EXIT
  mark 'PREPARED_CONFINED_BEGIN'

  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && [[ $app_port =~ ^[1-9][0-9]{0,4}$ ]] \
    && [[ $ai_port =~ ^[1-9][0-9]{0,4}$ ]] || cblocked preflight

  # ---- one private HOME before anything a tool might write into, then the staged tools themselves.
  mkdir -p /tmp/home; chmod 700 /tmp/home
  for tool in node npm pnpm awk python; do
    [ "$(command -v "$tool")" = "$B_TOOLS/bin/$tool" ] || cblocked "version-$tool"
  done
  [ "$(node --version)" = "v$NODE_WANT" ] || cblocked version-node
  [ "$(npm --version)" = "$NPM_WANT" ] || cblocked version-npm
  [ "$(pnpm --version)" = "$PNPM_WANT" ] || cblocked version-pnpm
  [ "$(python --version 2>&1)" = "Python $PYTHON_WANT" ] || cblocked version-python
  # The staged awk is the only awk: no /etc is mounted, so the runner's alternatives link would
  # resolve to nothing. A parse proves the copy, not just its presence.
  [ "$(printf 'a b\n' | "$B_AWK" '{print $2}')" = 'b' ] || cblocked version-awk
  modules="$(python -c 'import fastapi, uvicorn, yaml; print(fastapi.__version__, uvicorn.__version__, yaml.__version__)' 2>/dev/null)" \
    || cblocked version-fastapi
  read -r fastapi uvicorn yaml <<<"$modules" || true
  [ "${fastapi:-}" = "$FASTAPI_WANT" ] || cblocked version-fastapi
  [ "${uvicorn:-}" = "$UVICORN_WANT" ] || cblocked version-uvicorn
  [ "${yaml:-}" = "$YAML_WANT" ] || cblocked version-pyyaml
  [ "$("$B_TSC" --version)" = "Version $TSC_WANT" ] || cblocked version-tsc
  mark "PREPARED_VERSION node=$NODE_WANT npm=$NPM_WANT pnpm=$PNPM_WANT python=$PYTHON_WANT fastapi=$FASTAPI_WANT uvicorn=$UVICORN_WANT pyyaml=$YAML_WANT tsc=$TSC_WANT"

  # ---- the namespace itself: one interface, no egress route in either family.
  [ "$("$B_AWK" -F: 'NR > 2 { n = $1; gsub(/ /, "", n); print n }' /proc/net/dev | sort -u | tr '\n' ' ')" = 'lo ' ] \
    || cblocked network
  [ "$(wc -l < /proc/net/route)" -eq 1 ] || cblocked network
  [ ! -r /proc/net/ipv6_route ] || ipv6_no_egress || cblocked network
  [ ! -r /proc/net/if_inet6 ] || [ -z "$("$B_AWK" 'NF { print $6 }' /proc/net/if_inet6 | grep -vx lo || true)" ] \
    || cblocked network
  mark 'PREPARED_NET lo=1 ipv4_routes=0 ipv6_others=0'

  # ---- no privilege can be regained and none is held, as far as this boundary can be read.
  capabilities_zero || cblocked privacy
  mark 'PREPARED_PRIVS no_new_privs=1 cap_inh=0 cap_prm=0 cap_eff=0 cap_bnd=0 cap_amb=0'

  # ---- no reporter surface: nothing of the host's runtime, daemon or job environment is mounted.
  if [ -e /run ] || [ -e /var ] || [ -e /run/docker.sock ] || [ -e /var/run/docker.sock ]; then
    cblocked markers
  fi
  env | grep -q '^GITHUB_' && cblocked markers
  [ ! -e "$B_REPO/.env" ] && [ ! -e "$B_REPO/apps/api/.env" ] || cblocked env-file
  mark 'PREPARED_MARKERS docker_socket=absent run_dir=absent var_dir=absent github_env=absent env_file=absent'

  # ---- three ports, pairwise distinct and all free before anything listens.
  [ "$app_port" != "$ai_port" ] && [ "$app_port" != "$port" ] && [ "$ai_port" != "$port" ] \
    || cblocked port-busy
  for tool in "$app_port" "$ai_port" "$port"; do probe free "$tool" || cblocked port-busy; done
  mark 'PREPARED_PORTS app=free ai=free db=free'

  # ---- the database port is closed until this boundary's own relay opens it: a connection that
  # succeeded here would be a route around the socket, so it is the one negative fact measured.
  probe closed "$port" || cblocked port-open
  mark 'PREPARED_CLOSED port=refused'

  "$B_PYTHON" "$HERE/conversations-prepared-relay.py" inside "$B_SOCKET" "$port" \
    > /tmp/prepared-relay-inside.log 2>&1 &
  RELAY_INSIDE=$!
  for ((attempt = 0; attempt < 200; attempt += 1)); do
    if probe open "$port"; then ready=1; break; fi
    sleep 0.05
  done
  [ "$ready" = 1 ] || cblocked relay
  mark 'PREPARED_RELAY loopback=inside'

  # ---- the external install is made here, offline, inside the boundary, from the staged tarball.
  rc=0
  bash "$B_REPO/tests/acceptance/conversations/offline-consumer.sh" \
    --keep-consumer-dir "$B_BUNDLE" > /tmp/prepared-sdk-install.log 2>&1 || rc=$?
  # The installer's own contract is carried across as it stands: 1 is an assertion it made, 2 an input
  # it could not find, and any other status keeps its raw value and is scored as neither.
  case "$rc" in
    0) : ;;
    1) sdk_stop 1 absent unrun assertion sdk-install ;;
    2) sdk_stop 2 absent unrun missing sdk-install ;;
    *) sdk_stop "$rc" absent unrun unexpected sdk-unexpected ;;
  esac
  consumer="$(sed -n 's/^CONVERSATIONS_OFFLINE_CONSUMER_DIR=//p' /tmp/prepared-sdk-install.log | tail -n 1)"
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

  # ---- the ordinary named selection, exactly once, with the slots this boundary was given.
  rc=0
  CI=true npm_config_update_notifier=false CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR="$consumer" \
    pnpm test:conversations --subset prepared-recovery > /tmp/prepared-subset.log 2>&1 || rc=$?
  mark "PREPARED_CHILD subset exit=$rc"
  [ "$rc" != 2 ] || cblocked subset-precondition
  [ "$rc" = 0 ] || cfailed subset
  grep -q '^Verdict: SUBSET PASSED' /tmp/prepared-subset.log || cfailed assertions
  counts="$(sed -n 's/^mounted prepared recovery acceptance: \([0-9]\{1,3\}\)\/\([0-9]\{1,3\}\) checks passed.*$/\1 \2/p' /tmp/prepared-subset.log | tail -n 1)"
  read -r passed total <<<"${counts:-0 0}"
  [ "$passed" = "$CHECKS_WANT" ] && [ "$total" = "$CHECKS_WANT" ] || cfailed assertions
  mark "PREPARED_SUBSET verdict=subset-passed assertions=$passed/$total"
  mark 'PREPARED_CONFINED_END exit=0'
  exit 0
}

# ------------------------------------------------------------------------------------------- entry

main() {
  local role="${1:-}"
  [ "$#" -eq 0 ] || shift
  case "$role" in
    '') outer ;;
    '--confined') [ "$#" -eq 0 ] || refuse usage; confined ;;
    '-h'|'--help') usage ;;
    *) refuse usage ;;
  esac
}

main "$@"
