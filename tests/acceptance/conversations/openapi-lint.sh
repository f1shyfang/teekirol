#!/usr/bin/env bash
#
# openapi-lint.sh — independent OpenAPI 3.1 lint and operation parity for the Conversations contract.
#
#   CONVERSATIONS_OPENAPI_LINT_PYTHON=/abs/python \
#   CONVERSATIONS_OPENAPI_LINT_PYTHONPATH=/abs/offline/tooling \
#     bash tests/acceptance/conversations/openapi-lint.sh
#
#   bash tests/acceptance/conversations/openapi-lint.sh \
#     --artifact /abs/installed/node_modules/@teekirol/conversations/openapi/v1.yaml \
#     --package-dir /abs/installed/node_modules/@teekirol/conversations
#
# This gate is deliberately not the driver's own reader. `lib/contract-artifact.mjs` loads the
# contract to compare answers against it; this script asks two *other* questions, with two other
# tools, and nothing here reads the driver's tables:
#
#   1. Does an independent OpenAPI validator accept the document as OpenAPI 3.1? The operator
#      provisions that validator offline and names it with CONVERSATIONS_OPENAPI_LINT_PYTHONPATH;
#      this repository imports no Python package of its own for it, installs nothing and reaches no
#      registry. The document's own `openapi` field must also be a 3.1 version, so a document that
#      merely validates as an older dialect is a failure rather than a pass.
#   2. Do the operations the compiled SDK actually issues match the operations the artifact declares?
#      Every one of the eight public methods is called against a recording Fetch that answers one
#      refusal, so the SDK reads a response outside the contract and reports the operation it was
#      making. The request it really prepared supplies the method and the path; the caller-supplied
#      identifiers are put back to their template slots. Those facts are compared with the artifact's
#      own `paths`/`operationId`s through PyYAML's safe loader. A method that runs, a method that
#      never runs, an extra operation or a renamed one is a failure.
#
# Both halves are ordinary local checks: no database, no listener, no network, no credential and no
# synthetic tenant. The Fetch this script injects never leaves the process.
#
# Requirements: bash, GNU coreutils (mktemp, sha256sum, diff/sort) and Node 22+. The interpreter and
# the offline tooling directory are explicit inputs, because a lint that borrowed this repository's
# own Python environment would not be independent of it.
#
# Exit codes: 0 both stages passed; 1 an assertion failed; 2 a precondition or the tooling is
# missing — in which case the exact missing input is named and nothing is claimed about the contract.
#
# Nothing here publishes, deploys, starts a service, opens an endpoint or reads a credential.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
PACKAGE_DIR="$ROOT/packages/conversations"
ARTIFACT=''
NODE_BIN="${CONVERSATIONS_OPENAPI_LINT_NODE:-node}"

usage() {
  sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
}

fail() {
  printf 'FAIL [%s] %s\n' "$1" "$2" >&2
  exit 1
}

refuse() {
  printf 'openapi-lint: %s\n' "$1" >&2
  exit 2
}

ok() {
  printf '  ok  %s\n' "$1"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --artifact)
      [ "$#" -ge 2 ] || refuse '--artifact needs the absolute path of the contract to lint'
      ARTIFACT="$2"
      shift 2
      ;;
    --package-dir)
      [ "$#" -ge 2 ] || refuse '--package-dir needs the absolute path of a built @teekirol/conversations'
      PACKAGE_DIR="$2"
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
      refuse "unexpected argument: $1"
      ;;
  esac
done

# ------------------------------------------------------------------ preconditions and tooling

PYTHON="${CONVERSATIONS_OPENAPI_LINT_PYTHON:-}"
[ -n "$PYTHON" ] \
  || refuse 'CONVERSATIONS_OPENAPI_LINT_PYTHON is required: an offline interpreter that can import openapi_spec_validator and yaml.'
[ -x "$PYTHON" ] || refuse 'CONVERSATIONS_OPENAPI_LINT_PYTHON must name an executable interpreter.'

LINT_TOOLING="${CONVERSATIONS_OPENAPI_LINT_PYTHONPATH:-}"
[ -n "$LINT_TOOLING" ] || refuse 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH is required: the offline directory that provides openapi_spec_validator and yaml.'
[ -d "$LINT_TOOLING" ] || refuse 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH must name an existing directory.'

[ -n "$ARTIFACT" ] || ARTIFACT="$PACKAGE_DIR/openapi/v1.yaml"
[ -f "$ARTIFACT" ] || refuse "the contract to lint is missing: $ARTIFACT"
[ -d "$PACKAGE_DIR" ] || refuse "the built package to compare with is missing: $PACKAGE_DIR"
[ -f "$PACKAGE_DIR/dist/index.js" ] \
  || refuse "the compiled client is missing: run the package's own build (\`npm run build\` in $PACKAGE_DIR) first."
command -v "$NODE_BIN" > /dev/null 2>&1 || refuse "the Node runtime named by CONVERSATIONS_OPENAPI_LINT_NODE is not installed: $NODE_BIN"

export PYTHONPATH="$LINT_TOOLING${PYTHONPATH:+:$PYTHONPATH}"
export PYTHONDONTWRITEBYTECODE=1

if ! "$PYTHON" -c 'import openapi_spec_validator, yaml' > /dev/null 2>&1; then
  refuse 'the named interpreter cannot import openapi_spec_validator and yaml from CONVERSATIONS_OPENAPI_LINT_PYTHONPATH: no OpenAPI 3.1 lint result can be claimed.'
fi

ARTIFACT_SHA="$(sha256sum -- "$ARTIFACT" | cut -d' ' -f1)"
[ -n "$ARTIFACT_SHA" ] || fail digest 'the contract has no SHA-256 digest'
ok "contract sha256 $ARTIFACT_SHA"

RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/teekirol-openapi-lint.XXXXXX")"
cleanup() {
  rm -rf -- "$RUN_DIR"
}
trap cleanup EXIT

# --------------------------------------------------------------- stage 1: independent 3.1 lint

if ! "$PYTHON" -m openapi_spec_validator "$ARTIFACT" > "$RUN_DIR/lint.log" 2>&1; then
  sed -e 's/^/  lint: /' "$RUN_DIR/lint.log" >&2 || true
  fail lint 'the independent OpenAPI validator refused the contract; see its own lines above.'
fi
ok 'an independent OpenAPI validator accepts the contract'

# The dialect is asserted separately: a document that validates as an older OpenAPI version is not
# the 3.1 contract this release publishes, and the validator alone would not make that distinction.
"$PYTHON" - "$ARTIFACT" <<'PY' || fail lint 'the contract is not declared as OpenAPI 3.1'
import sys

import yaml

with open(sys.argv[1], "rb") as handle:
    document = yaml.safe_load(handle)
version = document.get("openapi") if isinstance(document, dict) else None
if not isinstance(version, str) or not version.startswith("3.1."):
    raise SystemExit("the contract declares no OpenAPI 3.1 version")
PY
ok 'the contract declares OpenAPI 3.1'

# ------------------------------------------------------------- stage 2: declared operations

# One line per operation the artifact declares: METHOD, path template, operationId. An operation
# without an operationId is a finding here, because the SDK and this gate both name operations by it.
"$PYTHON" - "$ARTIFACT" <<'PY' | LC_ALL=C sort > "$RUN_DIR/declared.txt" || fail parity 'the contract could not be read as operations'
import sys

import yaml

METHODS = ("get", "post", "put", "patch", "delete")

with open(sys.argv[1], "rb") as handle:
    document = yaml.safe_load(handle)
paths = document.get("paths") if isinstance(document, dict) else None
if not isinstance(paths, dict) or not paths:
    raise SystemExit("the contract declares no paths")
for path, item in paths.items():
    if not isinstance(item, dict):
        raise SystemExit("a path item is not a mapping")
    for method in item:
        if method not in METHODS:
            continue
        operation = item[method]
        operation_id = operation.get("operationId") if isinstance(operation, dict) else None
        if not isinstance(operation_id, str) or operation_id == "":
            raise SystemExit("%s %s declares no operationId" % (method.upper(), path))
        print("%s\t%s\t%s" % (method.upper(), path, operation_id))
PY
[ -s "$RUN_DIR/declared.txt" ] || fail parity 'the contract declares no operation'

# ------------------------------------------------------------- stage 3: issued operations

# The compiled client is asked what it really sends: each public method is called once against a
# recording Fetch that answers one refusal, so the client reports the operation it was making and
# the request it prepared. Identifiers travel back to their template slots, so the two stages are
# comparable line for line.
LINT_PACKAGE_DIR="$PACKAGE_DIR" "$NODE_BIN" --input-type=module - \
  > "$RUN_DIR/issued.txt" 2> "$RUN_DIR/issued.log" <<'JS' || { sed -e 's/^/  sdk: /' "$RUN_DIR/issued.log" >&2 || true; fail parity 'the compiled client could not be observed'; }
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageDir = process.env.LINT_PACKAGE_DIR;
if (typeof packageDir !== 'string' || packageDir === '') {
  throw new Error('the package directory was not named');
}

/** Synthetic but canonical identities, so nothing of a real tenant is involved. */
const IDS = Object.freeze({
  conversationId: '0f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31',
  clientMessageId: '1b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47',
  challengeId: '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8',
  submissionId: '3d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a',
});
const START_KEY = '4e3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const BEARER = `tkc_${'5a2b3c4d-1e2f-4a3b-8c4d-5e6f7a8b9c0d'}.${'A'.repeat(43)}`;

const sdk = await import(pathToFileURL(join(packageDir, 'dist', 'index.js')).href);
if (typeof sdk.ConversationsClient !== 'function') {
  throw new Error('the package exports no ConversationsClient');
}

/** Every request the client prepares, in order, with the operation it reported for it. */
const records = [];
let prepared = null;

const fetch = async (url, init) => {
  prepared = { method: String(init?.method ?? 'GET'), url: String(url) };
  records.push(prepared);
  // One ordinary refusal envelope shape the client cannot accept: it is outside the published
  // contract, so the client reports the operation it was making without inventing any state.
  return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
};

const client = new sdk.ConversationsClient({
  baseUrl: 'https://synthetic-openapi-lint.invalid',
  token: BEARER,
  subject: 'synthetic-openapi-lint-subject',
  fetch,
});

/** One call, its reported operation, and the request it prepared. */
async function observe(call) {
  prepared = null;
  let operation = null;
  try {
    await call();
  } catch (error) {
    operation = typeof error?.operation === 'string' ? error.operation : null;
  }
  if (operation === null) throw new Error('a public method reported no operation');
  if (prepared === null) throw new Error(`the ${operation} method prepared no request`);
  return { operation, method: prepared.method, path: new URL(prepared.url).pathname };
}

/** Put the caller-supplied identifiers back to the slots the contract declares. */
function templated(path) {
  return path
    .replace(IDS.submissionId, '{submissionId}')
    .replace(IDS.challengeId, '{challengeId}')
    .replace(IDS.clientMessageId, '{clientMessageId}')
    .replace(IDS.conversationId, '{conversationId}');
}

const observed = [];
observed.push(await observe(() => client.startConversation({ idempotencyKey: START_KEY })));
observed.push(await observe(() => client.sendMessage({ conversationId: IDS.conversationId, clientMessageId: IDS.clientMessageId, text: 'Synthetic lint message.' })));
observed.push(await observe(() => client.retryMessage({ conversationId: IDS.conversationId, clientMessageId: IDS.clientMessageId })));
observed.push(await observe(() => client.getConversation({ conversationId: IDS.conversationId })));
observed.push(await observe(() => client.listMessages({ conversationId: IDS.conversationId })));
observed.push(await observe(() => client.submitVerification({
  conversationId: IDS.conversationId,
  challengeId: IDS.challengeId,
  submissionId: IDS.submissionId,
  code: '123456',
})));
observed.push(await observe(() => client.retryVerification({
  conversationId: IDS.conversationId,
  challengeId: IDS.challengeId,
  submissionId: IDS.submissionId,
})));
observed.push(await observe(() => client.requestHandoff({ conversationId: IDS.conversationId })));

if (new Set(observed.map((entry) => entry.operation)).size !== observed.length) {
  throw new Error('two public methods reported the same operation');
}
if (records.length !== observed.length) {
  throw new Error('a public method made more than one request');
}
for (const entry of observed) {
  process.stdout.write(`${entry.method}\t${templated(entry.path)}\t${entry.operation}\n`);
}
JS

LC_ALL=C sort -o "$RUN_DIR/issued.txt" "$RUN_DIR/issued.txt"
[ -s "$RUN_DIR/issued.txt" ] || fail parity 'no operation could be observed from the compiled client'

DECLARED_COUNT="$(wc -l < "$RUN_DIR/declared.txt" | tr -d ' ')"
ISSUED_COUNT="$(wc -l < "$RUN_DIR/issued.txt" | tr -d ' ')"
[ "$DECLARED_COUNT" = '8' ] \
  || fail parity "the contract declares $DECLARED_COUNT operations; the published contract declares eight"
[ "$ISSUED_COUNT" = '8' ] \
  || fail parity "the compiled client issued $ISSUED_COUNT operations; the published client has eight methods"

if ! diff -u "$RUN_DIR/declared.txt" "$RUN_DIR/issued.txt" > "$RUN_DIR/parity.diff" 2>&1; then
  sed -e 's/^/  parity: /' "$RUN_DIR/parity.diff" >&2 || true
  fail parity 'the operations the compiled client issues are not the operations the contract declares.'
fi
ok "operation parity: $DECLARED_COUNT declared operations are the $ISSUED_COUNT the compiled client issues"

printf 'openapi-lint: 3.1 lint and operation parity passed (contract sha256 %s)\n' "$ARTIFACT_SHA"
