#!/usr/bin/env bash
#
# offline-consumer.sh — external, offline install and consumer smoke for @teekirol/conversations.
#
#   bash tests/acceptance/conversations/offline-consumer.sh \
#     /abs/path/to/teekirol-conversations-0.1.0.tgz [--keep-consumer-dir] [--cli FILE]
#
# The only input is a tarball that `npm pack` already produced. Everything the helper
# does next happens in a fresh scratch directory outside this repository:
#
#   1. Preconditions it refuses to guess: an absolute tarball path, Node 22 or newer,
#      npm, and a *standalone* TypeScript compiler, taken from PATH or `TSC`. A `tsc`
#      that resolves inside this checkout is rejected, because the workspace copy is
#      not the tool a partner would have.
#   2. The archive is inspected before anything is installed: built JavaScript and
#      declarations, the executable CLI, the README, the single OpenAPI YAML, and the
#      example are all present; no `node_modules`, absolute or parent-relative entry
#      rides along; the packed manifest names the package, keeps `type: module`, the
#      `engines.node` floor, the export map and the bin, and declares no runtime
#      dependency, `workspace:` specifier or local path. The SHA-256 digest of the
#      exact tarball is printed, and later scanned out of the installed tree as well.
#   3. A brand-new project is created by `npm init -y` in that scratch directory with a
#      deliberately empty npm cache, `NODE_PATH` removed, every npm script disabled and
#      a closed loopback registry, so `npm install --offline` can only satisfy the
#      request from the provided tarball. No ancestor of the project may hold a
#      `node_modules` or a workspace manifest, so nothing can resolve upwards. The
#      installed layout is then asserted: one package, one lock entry, resolved from
#      the tarball, no second copy and no symlink back into the checkout. The installed
#      `openapi/v1.yaml` is then compared with this checkout's candidate artifact byte
#      for byte — the mounted drivers load that installed file as a partner's contract
#      — and a missing, stale or repacked document is refused here.
#   4. `consumer.mts` — written by this helper — imports only the public package name
#      and touches all eight public methods and their types, and is compiled with
#      `--strict --noEmit` against the installed declarations. The compiled package is
#      then imported as ESM, and all eight methods are actually invoked in-process
#      against a mock Fetch: a method that never ran cannot be counted as passing.
#   5. With `--cli FILE` the packaged quickstart runs once with `--state`, and once with
#      `--resume` when that first run pauses (exit 75), against an explicitly
#      provisioned loopback fixture. FILE is the protected standard input, read-only and
#      mode 0600: line 1 is the message text, line 2 the proof code when the fixture asks
#      for one. Neither value, nor the bearer token, may appear in the invocation's
#      stdout, stderr or state file. This stage is optional and is reported as not run
#      when the flag is absent; an unrun CLI is never evidence that it passed.
#
# Requirements: Node 22+, npm, standalone tsc (PATH or `TSC=/abs/path/to/tsc`), GNU
# coreutils (mktemp, tar, sha256sum, cmp, stat) and TMPDIR outside this repository.
#
# Exit codes: 0 every stage that ran passed; 1 an assertion failed; 2 a precondition is
# missing. On failure the scratch directory is always kept for inspection.
#
# Nothing here publishes, deploys, starts a service, opens an external endpoint or reads
# a credential. There is no live network: npm is offline against an empty cache, and any
# CLI origin must be an explicit loopback address.
#
# Reuse from the checked-in mounted runner, which already enforces network isolation:
#
#   consumer_dir="$(bash tests/acceptance/conversations/offline-consumer.sh \
#     --keep-consumer-dir "$tarball" | sed -n 's/^CONVERSATIONS_OFFLINE_CONSUMER_DIR=//p')"
#   CONVERSATIONS_OFFLINE_CONSUMER_DIR="$consumer_dir" \
#     node tests/acceptance/conversations/application-boundary-smoke.mjs
#
# The final line is `CONVERSATIONS_OFFLINE_CONSUMER_DIR=<absolute project directory>`,
# which is the root those acceptance drivers install the SDK into. Point TMPDIR at the
# runner's own scratch so the kept directory stays inside it.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"

usage() {
  sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
}

# One bounded sentence and a non-zero status: never a stack trace or a resolved value.
fail() {
  printf 'FAIL [%s] %s\n' "$1" "$2" >&2
  exit 1
}
refuse() {
  printf 'offline-consumer: %s\n' "$1" >&2
  exit 2
}
ok() {
  printf '  ok  %s\n' "$1"
}

# ----------------------------------------------------------------------- arguments

TARBALL=''
KEEP=0
CLI_INPUT=''

while [ "$#" -gt 0 ]; do
  case "$1" in
    --keep-consumer-dir)
      KEEP=1
      shift
      ;;
    --cli)
      [ "$#" -ge 2 ] || refuse '--cli needs the absolute path of the protected input file'
      CLI_INPUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      ;;
    -*)
      refuse "unknown option: $1"
      ;;
    *)
      [ -z "$TARBALL" ] || refuse 'pass exactly one tarball path'
      TARBALL="$1"
      shift
      ;;
  esac
done

[ -n "$TARBALL" ] || refuse "usage: bash ${BASH_SOURCE[0]} /abs/path/to/teekirol-conversations-<version>.tgz [--keep-consumer-dir] [--cli FILE]"

# -------------------------------------------------------------------- preconditions

case "$TARBALL" in
  /*) ;;
  *) refuse "the tarball path must be absolute: $TARBALL" ;;
esac
[ -e "$TARBALL" ] || refuse "no such file: $TARBALL"
[ -f "$TARBALL" ] || refuse "not a regular file: $TARBALL"
[ -r "$TARBALL" ] || refuse "the tarball is not readable: $TARBALL"
case "$TARBALL" in
  *.tgz|*.tar.gz) ;;
  *) refuse "the tarball must be the .tgz that npm pack produced: $TARBALL" ;;
esac
case "$TARBALL" in
  */node_modules/*) refuse "the tarball sits inside a node_modules tree: $TARBALL" ;;
esac

command -v node >/dev/null 2>&1 || refuse 'node is not on PATH: provision Node 22 or newer'
NODE_VERSION="$(node --version)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) refuse "cannot read the Node version: $NODE_VERSION" ;;
  *) [ "$NODE_MAJOR" -ge 22 ] || refuse "Node $NODE_VERSION is too old: the package needs Node 22 or newer" ;;
esac

command -v npm >/dev/null 2>&1 || refuse 'npm is not on PATH'
NPM_VERSION="$(npm --version)"

TSC_BIN="${TSC:-tsc}"
command -v "$TSC_BIN" >/dev/null 2>&1 \
  || refuse "no standalone TypeScript compiler: put tsc on PATH or set TSC to its absolute path (tried $TSC_BIN)"
TSC_REAL="$(readlink -f -- "$(command -v "$TSC_BIN")" 2>/dev/null)" || TSC_REAL=''
[ -n "$TSC_REAL" ] || refuse "cannot resolve the TypeScript compiler: $TSC_BIN"
case "$TSC_REAL" in
  "$ROOT"/*)
    refuse "the resolved tsc is this repository's workspace compiler ($TSC_REAL): provision a standalone TypeScript outside the checkout"
    ;;
esac
TSC_VERSION_LINE="$("$TSC_BIN" --version 2>/dev/null)" || refuse "tsc does not run: $TSC_REAL"
TSC_VERSION="${TSC_VERSION_LINE#Version }"
TSC_MAJOR="${TSC_VERSION%%.*}"
case "$TSC_MAJOR" in
  ''|*[!0-9]*) refuse "cannot read the TypeScript version: $TSC_VERSION_LINE" ;;
  *) [ "$TSC_MAJOR" -ge 5 ] || refuse "TypeScript $TSC_VERSION is too old for --module nodenext: provision 5 or newer" ;;
esac

if [ -n "$CLI_INPUT" ]; then
  case "$CLI_INPUT" in
    /*) ;;
    *) refuse "--cli needs an absolute path: $CLI_INPUT" ;;
  esac
  [ -f "$CLI_INPUT" ] || refuse "--cli input is not a regular file: $CLI_INPUT"
  [ -r "$CLI_INPUT" ] || refuse "--cli input is not readable: $CLI_INPUT"
  [ "$(stat -c %a -- "$CLI_INPUT")" = '600' ] \
    || refuse "--cli input must be mode 0600 protected input: $CLI_INPUT"
  [ -s "$CLI_INPUT" ] || refuse "--cli input is empty: $CLI_INPUT"
  for name in TEEKIROL_URL TEEKIROL_TOKEN TEEKIROL_SUBJECT; do
    [ -n "${!name:-}" ] || refuse "--cli needs $name in the environment: provision the loopback fixture environment explicitly"
  done
  case "$TEEKIROL_URL" in
    http://127.0.0.1:[0-9]*|http://localhost:[0-9]*|http://\[::1\]:[0-9]*) ;;
    *) refuse "TEEKIROL_URL must be an explicit loopback HTTP origin: $TEEKIROL_URL" ;;
  esac
fi

# ------------------------------------------------------------------------- scratch

RUN="$(mktemp -d "${TMPDIR:-/tmp}/teekirol-offline-consumer.XXXXXX")" \
  || refuse 'cannot create a scratch directory with mktemp: point TMPDIR at writable space'
RUN="$(cd "$RUN" && pwd -P)"
case "$RUN" in
  "$ROOT"|"$ROOT"/*)
    rm -rf -- "$RUN"
    refuse "mktemp created the scratch directory inside the repository: point TMPDIR outside the checkout"
    ;;
esac

CONSUMER="$RUN/consumer"
NPM_CACHE="$RUN/empty-npm-cache"
NPM_USERCONFIG="$RUN/empty.npmrc"
mkdir -p "$CONSUMER" "$NPM_CACHE"
: > "$NPM_USERCONFIG"

cleanup() {
  local status=$?
  if [ "$status" -eq 0 ] && [ "$KEEP" -eq 0 ]; then
    rm -rf -- "$RUN"
    printf 'scratch removed (pass --keep-consumer-dir to keep the external consumer)\n'
  else
    printf 'scratch kept: %s\n' "$RUN" >&2
  fi
}
trap cleanup EXIT

if [ -n "${NODE_PATH:-}" ]; then
  unset NODE_PATH
  ok 'NODE_PATH removed from the environment'
else
  ok 'NODE_PATH is not set'
fi

# --------------------------------------------------------------- archive inspection

TAR_LIST="$RUN/tarball.list"
tar -tzf "$TARBALL" > "$TAR_LIST" 2> "$RUN/tar-list.log" \
  || fail archive "the tarball does not list with tar; see $RUN/tar-list.log"
[ -s "$TAR_LIST" ] || fail archive 'the tarball lists no entries'

for required in \
  package/package.json \
  package/README.md \
  package/openapi/v1.yaml \
  package/dist/index.js \
  package/dist/index.d.ts \
  package/dist/client.js \
  package/dist/client.d.ts \
  package/dist/types.d.ts \
  package/dist/errors.d.ts \
  package/dist/validation.d.ts \
  package/dist/cli/main.js \
  package/dist/cli/main.d.ts; do
  LC_ALL=C grep -qxF -- "$required" "$TAR_LIST" \
    || fail archive "the archive is missing $required"
done
LC_ALL=C grep -qE '^package/examples/.+\.mjs$' "$TAR_LIST" \
  || fail archive 'the archive ships no example module'
ok 'archive carries built JavaScript, declarations, the CLI, the README, the contract and an example'

[ "$(LC_ALL=C grep -cE '\.ya?ml$' "$TAR_LIST")" = '1' ] \
  || fail archive 'the archive must carry exactly one YAML file: the OpenAPI contract'
LC_ALL=C grep -qxF -- 'package/openapi/v1.yaml' "$TAR_LIST" \
  || fail archive 'the single YAML file is not the OpenAPI contract'
ok 'the OpenAPI contract is the only YAML file in the archive'

if LC_ALL=C grep -qE '(^/|^\.\./|/\.\.$|/\.\./|(^|/)node_modules/)' "$TAR_LIST"; then
  fail archive 'the archive holds an absolute, parent-relative or node_modules entry'
fi
if LC_ALL=C grep -qiE '(^|/)(\.env|\.npmrc|id_rsa|id_ed25519)(\.|$)|\.(pem|key|p12|pfx)$' "$TAR_LIST"; then
  fail archive 'the archive holds a credential-shaped file'
fi
ok 'archive holds no absolute, parent-relative, node_modules or credential-shaped entry'

tar -xzf "$TARBALL" -O package/package.json > "$RUN/archive-package.json" 2> "$RUN/tar-extract.log" \
  || fail archive "the archive has no readable package/package.json; see $RUN/tar-extract.log"
node - "$RUN/archive-package.json" <<'MANIFEST' || fail archive 'the packed manifest is not the standalone ESM package this smoke requires'
const [, , path] = process.argv;
const read = (await import('node:fs')).readFileSync;
const manifest = JSON.parse(read(path, 'utf8'));
const text = JSON.stringify(manifest);
const problems = [];
if (manifest.name !== '@teekirol/conversations') problems.push('name');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(manifest.version))) problems.push('version');
if (manifest.type !== 'module') problems.push('type');
if (manifest.engines?.node !== '>=22') problems.push('engines.node');
if (manifest.exports?.['.']?.types !== './dist/index.d.ts') problems.push('exports types');
if (manifest.exports?.['.']?.default !== './dist/index.js') problems.push('exports default');
if (manifest.bin?.['teekirol-conversations-quickstart'] !== './dist/cli/main.js') problems.push('bin');
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  if (Object.keys(manifest[field] ?? {}).length !== 0) problems.push(field);
}
for (const forbidden of ['workspace:', 'file:', 'link:', '/home/', '/Users/']) {
  if (text.includes(forbidden)) problems.push(forbidden);
}
if (problems.length !== 0) {
  console.error(`packed manifest problems: ${problems.join(', ')}`);
  process.exit(1);
}
console.log(`archive manifest: ${manifest.name}@${manifest.version}, ESM, Node ${manifest.engines.node}, no runtime dependency`);
MANIFEST

TARBALL_SHA="$(sha256sum -- "$TARBALL" | cut -d' ' -f1)"
[ -n "$TARBALL_SHA" ] || fail digest 'the tarball has no SHA-256 digest'
ok "tarball sha256 $TARBALL_SHA"

# ------------------------------------------------------------- external installation

# Nothing above the fresh project may resolve: no ancestor node_modules, no workspace.
ancestor="$(dirname -- "$CONSUMER")"
while :; do
  if [ -e "$ancestor/node_modules" ] || [ -e "$ancestor/pnpm-workspace.yaml" ]; then
    fail layout "an ancestor of the external project holds a workspace install: $ancestor"
  fi
  if [ -f "$ancestor/package.json" ] \
    && node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).workspaces ? 0 : 1)' "$ancestor/package.json" 2>/dev/null; then
    fail layout "an ancestor of the external project is a workspace root: $ancestor"
  fi
  if [ "$ancestor" = '/' ]; then
    break
  fi
  ancestor="$(dirname -- "$ancestor")"
done
ok 'no ancestor of the external project offers a workspace or an installed tree'

[ -z "$(ls -A "$NPM_CACHE")" ] || fail cache 'the npm cache is not empty before the install'

install_code=0
(
  cd "$CONSUMER"
  unset NODE_PATH
  export npm_config_cache="$NPM_CACHE" \
    npm_config_userconfig="$NPM_USERCONFIG" \
    npm_config_offline=true \
    npm_config_audit=false \
    npm_config_fund=false \
    npm_config_ignore_scripts=true \
    npm_config_update_notifier=false \
    npm_config_registry='http://127.0.0.1:9/' \
    npm_config_loglevel=error
  npm init -y > /dev/null 2>&1 || exit 1
  npm install --offline --no-audit --no-fund --ignore-scripts "$TARBALL"
) > "$RUN/npm-install.log" 2>&1 || install_code=$?
[ "$install_code" -eq 0 ] \
  || fail install "npm install --offline failed with exit $install_code; see $RUN/npm-install.log"
ok 'npm installed offline into an empty cache, with scripts disabled'

INSTALLED="$CONSUMER/node_modules/@teekirol/conversations"
node - "$CONSUMER" <<'LAYOUT' || fail install 'the tarball did not install as the only package of the external project'
const [, , consumer] = process.argv;
const fs = require('node:fs');
const path = require('node:path');
const problems = [];
const modules = path.join(consumer, 'node_modules');
const installed = path.join(modules, '@teekirol', 'conversations');
if (!fs.existsSync(installed)) problems.push('missing package');
if (fs.realpathSync(installed) !== installed) problems.push('package is a symlink');
const top = fs.readdirSync(modules).sort();
if (top.join(',') !== '.bin,.package-lock.json,@teekirol') problems.push(`extra top-level entries: ${top.join(',')}`);
const scope = fs.readdirSync(path.join(modules, '@teekirol')).sort();
if (scope.join(',') !== 'conversations') problems.push(`extra scoped packages: ${scope.join(',')}`);
const manifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
if (manifest.name !== '@teekirol/conversations') problems.push('installed name');
if (manifest.type !== 'module') problems.push('installed type');
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  if (Object.keys(manifest[field] ?? {}).length !== 0) problems.push(`installed ${field}`);
}
const bin = path.join(modules, '.bin', 'teekirol-conversations-quickstart');
if (!fs.existsSync(bin)) problems.push('missing quickstart bin');
const lock = JSON.parse(fs.readFileSync(path.join(modules, '.package-lock.json'), 'utf8'));
const entries = Object.keys(lock.packages ?? {});
if (entries.length !== 1) problems.push(`lock entry count ${entries.length}`);
if (entries[0] !== 'node_modules/@teekirol/conversations') problems.push(`lock entry ${entries[0]}`);
const resolved = String(lock.packages?.[entries[0]]?.resolved ?? '');
if (!resolved.startsWith('file:')) problems.push(`lock resolved ${resolved}`);
if (problems.length !== 0) {
  console.error(`installed layout problems: ${problems.join('; ')}`);
  process.exit(1);
}
console.log(`installed: ${manifest.name}@${manifest.version} only, resolved from ${path.basename(resolved)}`);
LAYOUT
ok 'the external project holds exactly one package, resolved from the provided tarball'

# ------------------------------------------------------- installed contract parity
#
# The mounted drivers load the contract *from this installation* as the artifact a partner receives,
# so the installed copy has to be the checked-in candidate byte for byte. A stale, rewritten or
# repacked document is a packaging defect and is refused here, on the install itself, rather than
# discovered later as a diverging wire assertion by a driver that would then be reading the wrong
# document. The digest is printed as evidence; the verdict is the byte comparison.

CANDIDATE_CONTRACT="$ROOT/packages/conversations/openapi/v1.yaml"
[ -f "$CANDIDATE_CONTRACT" ] || refuse "the checked-in candidate contract is missing: $CANDIDATE_CONTRACT"
INSTALLED_CONTRACT="$INSTALLED/openapi/v1.yaml"
[ -f "$INSTALLED_CONTRACT" ] || fail install 'the installed package carries no openapi/v1.yaml'
CANDIDATE_CONTRACT_SHA="$(sha256sum -- "$CANDIDATE_CONTRACT" | cut -d' ' -f1)"
INSTALLED_CONTRACT_SHA="$(sha256sum -- "$INSTALLED_CONTRACT" | cut -d' ' -f1)"
[ -n "$CANDIDATE_CONTRACT_SHA" ] && [ -n "$INSTALLED_CONTRACT_SHA" ] \
  || fail digest 'the installed or the candidate contract has no SHA-256 digest'
if ! cmp -s -- "$CANDIDATE_CONTRACT" "$INSTALLED_CONTRACT"; then
  fail install "the installed contract is not the checked-in candidate (installed $INSTALLED_CONTRACT_SHA, candidate $CANDIDATE_CONTRACT_SHA)"
fi
ok "installed contract is the checked-in candidate byte for byte (sha256 $INSTALLED_CONTRACT_SHA)"

# Fixed-string and extended-regex scans over the installed tree; a match is a failure.
scan_installed() {
  case "$1" in
    F) LC_ALL=C grep -rIqF -e "$2" "$INSTALLED" ;;
    E) LC_ALL=C grep -rIqE -e "$2" "$INSTALLED" ;;
    *) return 2 ;;
  esac
}

for scan in \
  'workspace:|F' \
  'BEGIN [A-Z ]*PRIVATE KEY|E' \
  'tkc_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{20,}|E' \
  '/home/|F' \
  '/Users/|F'; do
  mode="${scan##*|}"
  pattern="${scan%|*}"
  if scan_installed "$mode" "$pattern"; then
    fail archive "the installed package contains a forbidden pattern ($pattern)"
  fi
done
ok 'the installed package carries no workspace specifier, secret, token or local path'

# ------------------------------------------------------------ strict external typing

cat > "$CONSUMER/consumer.mts" <<'CONSUMER_TYPES'
/**
 * External TypeScript consumer sample for `@teekirol/conversations`.
 *
 * This file stands in for a partner backend's typed code. It imports only the
 * public package name and consumes the named declaration exports; it needs no
 * Node type definitions, because only the DOM Fetch surface is used.
 *
 * All identifiers, text and codes are synthetic. The file only has to compile:
 * it never runs a server and never prints anything.
 */
import {
  ConversationsClient,
  ConversationsError,
  ConversationsInputError,
  MAX_LIST_LIMIT,
} from '@teekirol/conversations';
import type {
  ConversationAccess,
  ConversationMessage,
  ConversationStart,
  ConversationState,
  ConversationsClientOptions,
  ConversationsErrorCode,
  FetchLike,
  GetConversationInput,
  HandoffResult,
  ListMessagesInput,
  MessagePage,
  MessageReceipt,
  RequestHandoffInput,
  RetryMessageInput,
  RetryVerificationInput,
  SendMessageInput,
  StartConversationInput,
  SubmitVerificationInput,
  VerificationResult,
} from '@teekirol/conversations';

const BASE_URL = 'https://partner.example';
const CONVERSATION_ID = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';
const START_KEY = '5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47';
const CLIENT_MESSAGE_ID = '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8';
const CHALLENGE_ID = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SUBMISSION_ID = '9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a';
const MESSAGE_ID = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const REQUEST_ID = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';
const CURSOR = 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const EXPIRES_AT = '2025-01-15T09:35:00.000Z';
const SUBJECT = 'partner-alias_9f3c2a';
const TOKEN = `tkc_${CONVERSATION_ID}.${'A'.repeat(43)}`;

const receipt: MessageReceipt = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  messageId: MESSAGE_ID,
  acceptedAt: ACCEPTED_AT,
  status: 'accepted',
};

const message: ConversationMessage = {
  messageId: MESSAGE_ID,
  role: 'customer',
  createdAt: ACCEPTED_AT,
  text: 'Synthetic sample text.',
};

const state: ConversationState = {
  conversationId: CONVERSATION_ID,
  createdAt: CREATED_AT,
  access: 'empty',
  verificationState: 'answerable',
  challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
  retrySubmissionId: null,
  handoff: null,
};

interface MockRoute {
  readonly status: number;
  readonly body: unknown;
}

/** Ordinary mock Fetch: a small route table keyed by method and path. */
const routes = new Map<string, MockRoute>([
  ['POST /v1/conversations', { status: 201, body: { conversationId: CONVERSATION_ID, createdAt: CREATED_AT } }],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages`, { status: 202, body: receipt }],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages/${CLIENT_MESSAGE_ID}/retry`, { status: 202, body: receipt }],
  [`GET /v1/conversations/${CONVERSATION_ID}`, { status: 200, body: state }],
  [
    `GET /v1/conversations/${CONVERSATION_ID}/messages`,
    { status: 200, body: { messages: [message], nextCursor: CURSOR } },
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/verification`, { status: 200, body: { outcome: 'verified' } }],
  [
    `POST /v1/conversations/${CONVERSATION_ID}/verification/${CHALLENGE_ID}/submissions/${SUBMISSION_ID}/retry`,
    { status: 200, body: { outcome: 'verified' } },
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/handoff`, { status: 200, body: { status: 'requested' } }],
]);

const mockFetch: FetchLike = async (url, init) => {
  const key = `${init.method} ${new URL(url).pathname}`;
  const route = routes.get(key);
  if (route === undefined) {
    throw new Error(`unexpected request: ${key}`);
  }
  return new Response(JSON.stringify(route.body), {
    status: route.status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID },
  });
};

const options: ConversationsClientOptions = {
  baseUrl: BASE_URL,
  token: TOKEN,
  subject: SUBJECT,
  fetch: mockFetch,
};
const client = new ConversationsClient(options);

// Every operation takes one named-arguments object and returns the approved type.
const startInput: StartConversationInput = { idempotencyKey: START_KEY };
const started: ConversationStart = await client.startConversation(startInput);

const sendInput: SendMessageInput = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  text: 'Synthetic sample text.',
};
const sent: MessageReceipt = await client.sendMessage(sendInput);

const retryMessageInput: RetryMessageInput = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
};
const retriedReceipt: MessageReceipt = await client.retryMessage(retryMessageInput);

const readInput: GetConversationInput = { conversationId: CONVERSATION_ID };
const read: ConversationState = await client.getConversation(readInput);
const access: ConversationAccess = read.access;
const challengeId: string | null = read.challenge?.challengeId ?? null;

const listInput: ListMessagesInput = { conversationId: CONVERSATION_ID, limit: MAX_LIST_LIMIT, cursor: CURSOR };
const page: MessagePage = await client.listMessages(listInput);

const submitInput: SubmitVerificationInput = {
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
  code: '482913',
};
const verdict: VerificationResult = await client.submitVerification(submitInput);

const retryVerificationInput: RetryVerificationInput = {
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
};
const retriedVerdict: VerificationResult = await client.retryVerification(retryVerificationInput);

const handoffInput: RequestHandoffInput = { conversationId: CONVERSATION_ID };
const handoff: HandoffResult = await client.requestHandoff(handoffInput);

// A caller AbortSignal is accepted on every operation.
const controller = new AbortController();
const cancelled = client.getConversation({ conversationId: CONVERSATION_ID, signal: controller.signal });
controller.abort();
await cancelled.catch((error: unknown) => {
  if (error instanceof ConversationsError) {
    const code: ConversationsErrorCode = error.code;
    const status: number = error.status;
    const requestId: string | null = error.requestId;
    const retryAfterSeconds: number | null = error.retryAfterSeconds;
    const commitUnknown: boolean = error.commitUnknown;
    void [code, status, requestId, retryAfterSeconds, commitUnknown];
  }
});

// Local validation failures are typed and send nothing.
try {
  await client.getConversation({ conversationId: 'not-a-uuid' });
} catch (error: unknown) {
  if (error instanceof ConversationsInputError) {
    void error.message;
  }
}

void [started, sent, retriedReceipt, access, challengeId, page, verdict, retriedVerdict, handoff, SUBJECT];
CONSUMER_TYPES

compile_code=0
( cd "$CONSUMER" && "$TSC_BIN" --strict --noEmit --target es2022 --lib es2022,dom \
    --module nodenext --moduleResolution nodenext consumer.mts ) > "$RUN/tsc.log" 2>&1 || compile_code=$?
[ "$compile_code" -eq 0 ] \
  || fail types "the external TypeScript consumer does not compile strictly against the installed declarations; see $RUN/tsc.log"
ok 'strict external consumer compiles against the installed declarations'

import_code=0
( cd "$CONSUMER" && node --input-type=module -e \
    "import { ConversationsClient } from '@teekirol/conversations'; if (typeof ConversationsClient !== 'function') process.exit(1)" ) \
  > "$RUN/import.log" 2>&1 || import_code=$?
[ "$import_code" -eq 0 ] || fail import "the installed package does not import as ESM; see $RUN/import.log"
ok 'the installed package imports as ESM'

run_code=0
( cd "$CONSUMER" && node --input-type=module ) > "$RUN/mock-run.log" 2>&1 <<'CONSUMER_RUN' || run_code=$?
/**
 * In-process runtime smoke for the installed `@teekirol/conversations` package.
 *
 * No server, no socket and no network: one mock Fetch answers the eight
 * documented routes, so every method is actually invoked instead of only
 * being type-checked. Standard output carries one count line only.
 */
import assert from 'node:assert/strict';

import { ConversationsClient } from '@teekirol/conversations';

const C = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';
const K = '5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47';
const M = '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8';
const H = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const S = '9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a';
const MESSAGE_ID = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const REQUEST_ID = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const BASE = '/v1/conversations';
const TOKEN = `tkc_${C}.${'A'.repeat(43)}`;
const SUBJECT = 'external-consumer_0001';

const receipt = {
  conversationId: C,
  clientMessageId: M,
  messageId: MESSAGE_ID,
  acceptedAt: ACCEPTED_AT,
  status: 'accepted',
};

const routes = new Map([
  [`POST ${BASE}`, { status: 201, body: { conversationId: C, createdAt: CREATED_AT } }],
  [`POST ${BASE}/${C}/messages`, { status: 202, body: receipt }],
  [`POST ${BASE}/${C}/messages/${M}/retry`, { status: 202, body: receipt }],
  [
    `GET ${BASE}/${C}`,
    {
      status: 200,
      body: {
        conversationId: C,
        createdAt: CREATED_AT,
        access: 'verified',
        verificationState: 'verified',
        challenge: null,
        retrySubmissionId: null,
        handoff: { status: 'requested' },
      },
    },
  ],
  [
    `GET ${BASE}/${C}/messages`,
    {
      status: 200,
      body: {
        messages: [{ messageId: MESSAGE_ID, role: 'customer', createdAt: ACCEPTED_AT, text: 'Synthetic text.' }],
        nextCursor: null,
      },
    },
  ],
  [`POST ${BASE}/${C}/verification`, { status: 200, body: { outcome: 'verified' } }],
  [`POST ${BASE}/${C}/verification/${H}/submissions/${S}/retry`, { status: 200, body: { outcome: 'verified' } }],
  [`POST ${BASE}/${C}/handoff`, { status: 200, body: { status: 'requested' } }],
]);

const seen = [];
const mockFetch = async (url, init) => {
  const key = `${init.method} ${new URL(url).pathname}`;
  seen.push({ key, body: init.body, headers: init.headers });
  const route = routes.get(key);
  assert.ok(route !== undefined, `unexpected request ${key}`);
  return new Response(JSON.stringify(route.body), {
    status: route.status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID },
  });
};

const client = new ConversationsClient({
  // The one non-TLS origin the client accepts: an explicit loopback address.
  baseUrl: 'http://127.0.0.1:9',
  token: TOKEN,
  subject: SUBJECT,
  fetch: mockFetch,
});

const methods = [
  'startConversation',
  'sendMessage',
  'retryMessage',
  'getConversation',
  'listMessages',
  'submitVerification',
  'retryVerification',
  'requestHandoff',
];
for (const method of methods) {
  assert.equal(typeof client[method], 'function', `${method} is not a function on the installed client`);
}

const started = await client.startConversation({ idempotencyKey: K });
assert.equal(started.conversationId, C);

const sent = await client.sendMessage({ conversationId: C, clientMessageId: M, text: 'Synthetic text.' });
assert.equal(sent.status, 'accepted');

const retried = await client.retryMessage({ conversationId: C, clientMessageId: M });
assert.equal(retried.clientMessageId, M);

const state = await client.getConversation({ conversationId: C });
assert.equal(state.access, 'verified');
assert.equal(state.handoff?.status, 'requested');

const page = await client.listMessages({ conversationId: C });
assert.equal(page.messages.length, 1);

const verdict = await client.submitVerification({ conversationId: C, challengeId: H, submissionId: S, code: '482913' });
assert.equal(verdict.outcome, 'verified');

const retriedVerdict = await client.retryVerification({ conversationId: C, challengeId: H, submissionId: S });
assert.equal(retriedVerdict.outcome, 'verified');

const handoff = await client.requestHandoff({ conversationId: C });
assert.equal(handoff.status, 'requested');

// Exactly the eight routes, each once: an unrun method cannot pass as one.
assert.equal(seen.length, 8);
assert.deepEqual(seen.map((entry) => entry.key).sort(), [...routes.keys()].sort());

const byKey = new Map(seen.map((entry) => [entry.key, entry]));
// The idempotency key travels as a header, the credential only as a bearer.
assert.equal(byKey.get(`POST ${BASE}`).headers['idempotency-key'], K);
assert.equal(byKey.get(`POST ${BASE}`).headers.authorization, `Bearer ${TOKEN}`);
assert.equal(byKey.get(`POST ${BASE}`).headers['x-teekirol-subject'], SUBJECT);
// A bodyless retry sends no body, and no request body carries the credential.
assert.equal(byKey.get(`POST ${BASE}/${C}/messages/${M}/retry`).body, undefined);
assert.equal(byKey.get(`POST ${BASE}/${C}/verification/${H}/submissions/${S}/retry`).body, undefined);
for (const entry of seen) {
  assert.ok(!String(entry.body ?? '').includes(TOKEN), 'a request body carried the bearer token');
}

console.log(`mock run: ${seen.length} requests, ${methods.length} methods`);
CONSUMER_RUN
[ "$run_code" -eq 0 ] \
  || fail runtime "the installed package did not run all eight methods; see $RUN/mock-run.log"
ok 'the installed package ran all eight methods against a mock Fetch, with no network'

# ------------------------------------------------------------- optional loopback CLI

CLI_SUMMARY='cli: not run (pass --cli FILE with an explicitly provisioned loopback fixture to include it)'

if [ -n "$CLI_INPUT" ]; then
  CLI_BIN="$CONSUMER/node_modules/.bin/teekirol-conversations-quickstart"
  [ -e "$CLI_BIN" ] || fail cli 'the installed package exposes no quickstart binary'
  CLI_DIR="$RUN/cli"
  mkdir -p "$CLI_DIR"
  MESSAGE_TEXT="$(sed -n 1p "$CLI_INPUT")"
  PROOF_CODE="$(sed -n 2p "$CLI_INPUT" || true)"
  [ -n "$MESSAGE_TEXT" ] || fail cli 'the protected input has no message text on its first line'

  # The state file, the invocation output: nothing here may leak a message, a code or a token.
  expect_no_secret() {
    local label="$1" file="$2"
    [ -e "$file" ] || return 0
    if LC_ALL=C grep -qF -- "$MESSAGE_TEXT" "$file"; then fail cli "$label contains the message text"; fi
    if [ -n "$PROOF_CODE" ] && LC_ALL=C grep -qF -- "$PROOF_CODE" "$file"; then fail cli "$label contains the proof code"; fi
    if LC_ALL=C grep -qF -- "$TEEKIROL_TOKEN" "$file"; then fail cli "$label contains the bearer token"; fi
  }

  quickstart() {
    local mode="$1" journal="$2" log="$3" code=0
    ( cd "$CLI_DIR" && TMPDIR="$CLI_DIR" "$CLI_BIN" "--$mode" "$journal" ) \
      < "$CLI_INPUT" > "$log.stdout" 2> "$log.stderr" || code=$?
    printf '%s' "$code"
  }

  JOURNAL="$CLI_DIR/attempt.json"
  STATE_CODE="$(quickstart state "$JOURNAL" "$CLI_DIR/state")"
  case "$STATE_CODE" in
    0) ok 'quickstart --state completed against the loopback fixture' ;;
    75) ok 'quickstart --state paused as resumable (exit 75) with the attempt journal retained' ;;
    *) fail cli "quickstart --state exited $STATE_CODE; see $RUN/cli" ;;
  esac
  [ -f "$JOURNAL" ] || fail cli 'quickstart --state left no attempt journal'
  [ "$(stat -c %a -- "$JOURNAL")" = '600' ] || fail cli 'the attempt journal is not mode 0600'
  node - "$JOURNAL" <<'JOURNAL' || fail cli 'the attempt journal does not hold the documented identifiers only'
const [, , path] = process.argv;
const journal = JSON.parse(require('node:fs').readFileSync(path, 'utf8'));
const allowed = new Set(['origin', 'phase', 'k', 'c', 'm', 'h', 's']);
const problems = [];
for (const key of Object.keys(journal)) if (!allowed.has(key)) problems.push(`unexpected key ${key}`);
if (typeof journal.origin !== 'string' || journal.origin.length === 0) problems.push('origin');
if (!['start', 'send', 'proof', 'read'].includes(journal.phase)) problems.push(`phase ${journal.phase}`);
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(journal.k))) problems.push('start key');
if (problems.length !== 0) {
  console.error(`journal problems: ${problems.join(', ')}`);
  process.exit(1);
}
console.log(`journal: phase ${journal.phase}, identifiers ${Object.keys(journal).length}`);
JOURNAL
  expect_no_secret 'the attempt journal' "$JOURNAL"
  ok 'the attempt journal is 0600 and holds only origin, phase and opaque identifiers'

  if [ "$STATE_CODE" = '75' ]; then
    RESUME_CODE="$(quickstart resume "$JOURNAL" "$CLI_DIR/resume")"
    [ "$RESUME_CODE" -eq 0 ] \
      || fail cli "quickstart --resume exited $RESUME_CODE; a resumed run that pauses or fails is not a passing journey; see $RUN/cli"
    ok 'quickstart --resume completed after the paused state run'
    expect_no_secret 'the resumed output' "$CLI_DIR/resume.stdout"
    expect_no_secret 'the resumed error output' "$CLI_DIR/resume.stderr"
    CLI_SUMMARY='cli: state exit 75 (paused, resumable), resume exit 0'
  else
    CLI_SUMMARY='cli: state exit 0 (journey complete on the provisioned fixture)'
  fi
  expect_no_secret 'the state output' "$CLI_DIR/state.stdout"
  expect_no_secret 'the state error output' "$CLI_DIR/state.stderr"
  ok 'no invocation output or journal entry carried the message text, the code or the token'
fi

# -------------------------------------------------------------------------- evidence

printf '\n'
printf 'offline consumer passed\n'
printf 'tarball: %s\n' "$TARBALL"
printf 'sha256: %s\n' "$TARBALL_SHA"
printf 'node: %s  npm: %s  tsc: %s (%s)\n' "$NODE_VERSION" "$NPM_VERSION" "$TSC_VERSION" "$TSC_REAL"
printf 'methods: 8 compiled, 8 imported and invoked\n'
printf '%s\n' "$CLI_SUMMARY"
if [ "$KEEP" -eq 1 ]; then
  printf 'CONVERSATIONS_OFFLINE_CONSUMER_DIR=%s\n' "$CONSUMER"
fi
