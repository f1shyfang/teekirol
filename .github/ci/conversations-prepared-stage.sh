#!/usr/bin/env bash
# conversations-prepared-stage.sh — stage the isolated toolchain, the pinned wheels and the SDK pack.
#
# Runs outside the fixture boundary, after `pnpm install`, `pnpm db:generate` and `pnpm build`, and
# produces three fresh things under the evidence directory:
#
#   prepared-tools/      a self-contained toolchain with bin/node, bin/npm, bin/pnpm, bin/tsc,
#                        bin/python, bin/awk and bin/curl over site-packages/ and curl/lib/, all
#                        reached through relative bin symlinks. Nothing here resolves into the
#                        checkout, and no host `/usr` is mounted for any of it.
#   prepared-wheelhouse/ the 13 hash-locked wheels acquired from the public index.
#   prepared-pack/       the freshly packed @teekirol/conversations archive.
#
# It also writes `prepared-tools.env`, a private 0600 file naming the commit, the toolchain and the
# archive the lane is handed. Every row it prints or records is a fixed name, count or digest: no
# path, credential or child output reaches the manifest. Acquiring the wheels and the pack happens
# here, outside; the lane installs the SDK and runs the selection inside its boundary.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
CI="$ROOT/.github/ci/conversations-ci.sh"
REQ="$ROOT/.github/ci/requirements-prepared-py312.txt"
EVIDENCE="${EVIDENCE_DIR:-${RUNNER_TEMP:-/tmp}/conversations-ci-evidence-k7q2}"
RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"

NODE_WANT='22.24.0'; NPM_WANT='10.9.9'; PNPM_WANT='10.12.1'; TSC_WANT='5.8.3'; PY_WANT='3.12.16'
WHEELS_WANT=13

TOOLS="$EVIDENCE/prepared-tools"
WHEELHOUSE="$EVIDENCE/prepared-wheelhouse"
PACK="$EVIDENCE/prepared-pack"
TOOLS_ENV="$EVIDENCE/prepared-tools.env"
HOME_DIR="$EVIDENCE/prepared-home"

note() { bash "$CI" note "$@"; }
die() { printf 'stage: %s\n' "$*" >&2; exit 2; }

# Each staged tool is asserted in a cleared environment whose PATH is the boundary's own, so a tool
# that only works because of the runner's ambient environment fails here instead of inside.
staged() { env -i PATH="$TOOLS/bin:/usr/bin:/bin" HOME="$HOME_DIR" LANG=C "$@"; }

mkdir -p "$EVIDENCE"
chmod 700 "$EVIDENCE"
rm -rf -- "$TOOLS" "$WHEELHOUSE" "$PACK" "$TOOLS_ENV" "$HOME_DIR"
mkdir -p "$TOOLS/bin" "$TOOLS/node/bin" "$TOOLS/python/bin" "$TOOLS/python/lib" \
  "$TOOLS/site-packages" "$WHEELHOUSE" "$PACK" "$HOME_DIR"
chmod 700 "$HOME_DIR"

# ------------------------------------------------------------------- node, npm, pnpm, tsc and awk
node_bin="$(readlink -f "$(command -v node)")"
[ -n "$node_bin" ] && [ -f "$node_bin" ] || die 'no resolved node executable'
cp "$node_bin" "$TOOLS/node/bin/node"
chmod 0755 "$TOOLS/node/bin/node"
ln -s ../node/bin/node "$TOOLS/bin/node"

# The npm package root is the parent of the bin directory holding the resolved CLI, so that CLI is
# exactly <root>/bin/npm-cli.js; the staged copy is read back before anything else uses it.
npm_cli="$(readlink -f "$(command -v npm)")"
npm_root="$(cd "$(dirname "$npm_cli")/.." && pwd -P)"
[ "$npm_cli" = "$npm_root/bin/npm-cli.js" ] || die 'the resolved npm CLI is not <root>/bin/npm-cli.js'
cp -a "$npm_root" "$TOOLS/npm"
chmod -R a+rX "$TOOLS/npm"
chmod 0755 "$TOOLS/npm/bin/npm-cli.js"
ln -s ../npm/bin/npm-cli.js "$TOOLS/bin/npm"

pnpm_home="$RUNNER_TEMP/pnpm-$PNPM_WANT"
[ -d "$pnpm_home/node_modules/pnpm/bin" ] || die "no pnpm $PNPM_WANT tree in the runner temp"
cp -a "$pnpm_home/node_modules/pnpm" "$TOOLS/pnpm"
chmod -R a+rX "$TOOLS/pnpm"
chmod 0755 "$TOOLS/pnpm/bin/pnpm.cjs"
ln -s ../pnpm/bin/pnpm.cjs "$TOOLS/bin/pnpm"

tsc_home="$RUNNER_TEMP/tsc-$TSC_WANT"
[ -d "$tsc_home/node_modules/typescript/bin" ] || die "no standalone TypeScript $TSC_WANT tree in the runner temp"
cp -a "$tsc_home/node_modules/typescript" "$TOOLS/typescript"
chmod -R a+rX "$TOOLS/typescript"
ln -s ../typescript/bin/tsc "$TOOLS/bin/tsc"

# awk is copied, not linked: the runner's /usr/bin/awk is an /etc/alternatives link and the boundary
# mounts no /etc, so a link would resolve to nothing there.
awk_bin="$(readlink -f "$(command -v awk)")"
[ -n "$awk_bin" ] && [ -x "$awk_bin" ] || die 'no resolved awk executable'
cp "$awk_bin" "$TOOLS/bin/awk"
chmod 0755 "$TOOLS/bin/awk"

[ "$(staged node --version)" = "v$NODE_WANT" ] || die "staged node is not $NODE_WANT"
[ "$(staged npm --version)" = "$NPM_WANT" ] || die "staged npm is not $NPM_WANT"
[ "$(staged pnpm --version)" = "$PNPM_WANT" ] || die "staged pnpm is not $PNPM_WANT"
[ "$(staged "$TOOLS/bin/tsc" --version)" = "Version $TSC_WANT" ] || die "staged tsc is not $TSC_WANT"
[ "$(printf 'a b\n' | "$TOOLS/bin/awk" '{print $2}')" = 'b' ] || die 'staged awk does not parse'

# ------------------------------------------------------------------------------------- the wired client
# The pinned runtime image carries no `curl`, and the child's wire lane dials its own loopback
# listener with the real client. The runner's binary is staged with the libraries `ldd` resolves
# beside it — minus the core glibc family and `libgnutls`, which the pinned image provides itself and
# which must stay the image's own — and reached through a relative wrapper that sets LD_LIBRARY_PATH
# for this one tool and nothing else. No host `/usr` is ever mounted for it.
curl_bin="$(readlink -f "$(command -v curl 2>/dev/null || true)")"
[ -n "$curl_bin" ] && [ -x "$curl_bin" ] || die 'no resolved curl executable'
mkdir -p "$TOOLS/curl/bin" "$TOOLS/curl/lib"
cp "$curl_bin" "$TOOLS/curl/bin/curl"
chmod 0755 "$TOOLS/curl/bin/curl"
curl_libs=0
while IFS= read -r lib; do
  case "${lib##*/}" in
    libc.so.*|libm.so.*|libresolv.so.*|libpthread.so.*|libdl.so.*|librt.so.*|libgnutls.so.*) continue ;;
  esac
  cp -aL -- "$lib" "$TOOLS/curl/lib/" || die 'a curl library could not be staged'
  curl_libs=$((curl_libs + 1))
done < <(ldd "$curl_bin" 2> /dev/null | awk '$2 == "=>" && $3 ~ /^\// { print $3 }')
[ "$curl_libs" -ge 1 ] || die 'curl resolved no libraries to stage'
cat > "$TOOLS/bin/curl" <<'SH'
#!/bin/sh
base=$(CDPATH='' cd -- "$(dirname -- "$(readlink -f -- "$0")")/.." && pwd)
LD_LIBRARY_PATH="$base/curl/lib" exec "$base/curl/bin/curl" "$@"
SH
chmod 0755 "$TOOLS/bin/curl"
# The wrapper is run in the boundary's own cleared environment, exactly as the tools above are, so a
# client that only worked because of an inherited loader path fails here rather than inside.
curl_version="$(staged curl --version 2> /dev/null | awk 'NR == 1 && $1 == "curl" { print $2 }')"
[[ $curl_version =~ ^[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{1,2}$ ]] || die 'the staged curl does not run'

# ---------------------------------------------------------------------------------- python 3.12
py="$(command -v python)"
[ -n "$py" ] || die 'no python interpreter'
py="$(readlink -f "$py")"
[ "$("$py" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')" = "$PY_WANT" ] \
  || die "python is not $PY_WANT"
py_base="$("$py" -c 'import sys; print(sys.base_prefix)')"
[ -f "$py_base/lib/python3.12/os.py" ] || die 'no standard library in the interpreter prefix'
cp "$py" "$TOOLS/python/bin/python3.12"
chmod 0755 "$TOOLS/python/bin/python3.12"
tar -C "$py_base/lib" --exclude='python3.12/site-packages' -cpf - python3.12 \
  | tar -C "$TOOLS/python/lib" -xpf -
# The binary carries an absolute compiled libpython RUNPATH for the hosted toolcache prefix, which
# does not exist inside the boundary, so the linker's libpython is staged beside it.
cp -a "$py_base"/lib/libpython3.12.so* "$TOOLS/python/lib/" 2> /dev/null \
  || die 'no libpython beside the interpreter'

# The wrapper resolves the toolchain root from its own path and sets the three runtime variables
# itself, so the same file works where it is staged and where it is mounted (/tools), and a child
# that replaces its whole environment cannot lose them.
cat > "$TOOLS/bin/python" <<'SH'
#!/bin/sh
base=$(CDPATH='' cd -- "$(dirname -- "$(readlink -f -- "$0")")/.." && pwd)
export PYTHONHOME="$base/python" PYTHONPATH="$base/site-packages" LD_LIBRARY_PATH="$base/python/lib"
exec "$base/python/bin/python3.12" "$@"
SH
chmod 0755 "$TOOLS/bin/python"
[ "$("$TOOLS/bin/python" --version 2>&1)" = "Python $PY_WANT" ] || die 'the staged interpreter does not run'

# ------------------------------------------------------------------- the 13 hashed wheels, offline
[ -f "$REQ" ] || die 'the prepared wheel lock is absent'
env -i PATH="$TOOLS/bin:/usr/bin:/bin" HOME="$HOME_DIR" PYTHONPATH= PIP_CONFIG_FILE=/dev/null \
  "$py" -m pip download --require-hashes --only-binary=:all: --disable-pip-version-check \
  -r "$REQ" -d "$WHEELHOUSE" > /dev/null
env -i PATH="$TOOLS/bin:/usr/bin:/bin" HOME="$HOME_DIR" PYTHONPATH= PIP_CONFIG_FILE=/dev/null \
  "$py" -m pip install --no-index --find-links "$WHEELHOUSE" --require-hashes \
  --disable-pip-version-check --no-compile --target "$TOOLS/site-packages" -r "$REQ" > /dev/null
wheels="$(ls -1 "$WHEELHOUSE" | grep -c '\.whl$' || true)"
[ "$wheels" = "$WHEELS_WANT" ] || die "the wheelhouse holds $wheels wheels, not $WHEELS_WANT"
"$TOOLS/bin/python" -c 'import fastapi, uvicorn, yaml' || die 'the staged site-packages is incomplete'

# ------------------------------------------------------------------------------------ the SDK pack
pkg="$ROOT/packages/conversations"
[ -d "$pkg/dist" ] || die 'the package has no build output'
tarball="$(cd "$pkg" && npm pack --ignore-scripts --pack-destination "$PACK" | tail -n 1)"
tarball="$PACK/${tarball##*/}"
[ -f "$tarball" ] || die 'npm pack produced no tarball'
tar -xzf "$tarball" -C "$EVIDENCE" --one-top-level=prepared-packed
# cmp reads both contracts and returns its own status: 0 for equal bytes, 1 for different bytes, 2
# when it cannot compare at all. The guard keeps errexit from replacing that status with this shell's
# own, so a real difference (a failed assertion, exit 1) and a comparison that was never made (a
# missing extracted or checkout path, an unreadable file, no cmp: exit 2) are never reported as each
# other. Only the bounded status reaches the log and the manifest; no path, diagnostic text or digest
# from the comparator is forwarded.
packed_cmp=0
cmp "$EVIDENCE/prepared-packed/package/openapi/v1.yaml" "$pkg/openapi/v1.yaml" > /dev/null 2>&1 \
  || packed_cmp=$?
case "$packed_cmp" in
  0)
    note 'prepared-contract  comparator=0  verdict=matched'
    ;;
  1)
    note 'prepared-contract  comparator=1  verdict=differs  exit=1'
    note 'selection  prepared-contract  FAILED  exit=1  comparator=1  the packed contract differs from this checkout'
    printf 'stage: the packed contract differs from this checkout (cmp exit 1)\n' >&2
    exit 1
    ;;
  *)
    # A status bash reports is one bounded decimal, so any other value is recorded as unrecorded
    # rather than adopted here as a comparator status this file would be inventing.
    case "$packed_cmp" in ''|*[!0-9]*) packed_cmp='unrecorded' ;; esac
    bash "$CI" blocked \
      "prepared-contract=the packed contract comparison could not be made (cmp exit $packed_cmp)"
    ;;
esac
# shellcheck disable=SC2016 # the template literal belongs to the Node program, not to this shell
meta="$(node -e 'const m=require(process.argv[1]);process.stdout.write(`${m.name} ${m.version}`)' \
  "$EVIDENCE/prepared-packed/package/package.json")"
rm -rf -- "$EVIDENCE/prepared-packed"

# ------------------------------------------------------------------------- the lane's private inputs
{
  printf 'PREPARED_EXPECTED_SHA=%q\n' "$(git -C "$ROOT" rev-parse HEAD)"
  printf 'PREPARED_TOOLCHAIN=%q\n' "$TOOLS"
  printf 'PREPARED_SDK_TARBALL=%q\n' "$tarball"
} > "$TOOLS_ENV"
chmod 600 "$TOOLS_ENV"

note "prepared-tools  node=v$NODE_WANT  npm=$NPM_WANT  pnpm=$PNPM_WANT  tsc=$TSC_WANT  python=$PY_WANT  awk=staged  layout=relative"
note "prepared-curl  version=$curl_version  libraries=$curl_libs  wrapper=relative  loader=curl-only"
note "prepared-wheels  count=$wheels  install=offline  wheelhouse=explicit  arch=cp312-manylinux-amd64"
note "prepared-pack  name=${meta% *}  version=${meta#* }  files=$(tar -tzf "$tarball" | wc -l | tr -d ' ')  sha256=$(sha256sum "$tarball" | cut -d' ' -f1)  openapi_sha256=$(sha256sum "$pkg/openapi/v1.yaml" | cut -d' ' -f1)"
note "prepared-stage  exit=0  inputs=3"
printf 'stage=prepared-stage exit=0\n'
