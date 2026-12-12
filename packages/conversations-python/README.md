# teekirol-conversations (Python preview)

Async Python client and resumable quickstart for the Teekirol Conversations
preview HTTP API.

- Distribution `teekirol-conversations` `0.1.0`, imported as `teekirol_conversations`.
- Requires Python >= 3.12. The gated floor interpreter is CPython 3.12.16; a newer
  minor is exercised as a separate compatibility lane.
- Exactly one direct runtime requirement: `httpx>=0.28.1,<0.29` (locked seed `httpx==0.28.1`).
- No application, database, provider, Node or monorepo runtime dependency.

## Run the installed quickstart

`teekirol-conversations-quickstart` advances one attempt through the partner flow,
one journaled step at a time, and stops at the first thing a person has to decide.
The command line is closed: exactly one of `--state PATH` (new work) or
`--resume PATH` (continue an existing attempt), or one standalone `--help`/`-h`.
Help is the only argument it accepts and it needs neither standard input nor
configuration.

```sh
install -d -m 700 "$HOME/.local/state/teekirol/support-attempt"
TEEKIROL_URL=https://partner.example \
TEEKIROL_TOKEN=tkc_... \
TEEKIROL_SUBJECT=partner-alias_9f3c2a \
  teekirol-conversations-quickstart \
    --state "$HOME/.local/state/teekirol/support-attempt/attempt.json"
```

`PATH` is one journal file, not a directory, and it must sit in a directory that
you own with mode `0700`. The quickstart opens that directory itself, refuses a
symlinked path, a directory owned by another account and any group or other
permission bit, and then holds a nonblocking exclusive lock on it for the whole
invocation, so a second writer fails before it reads the journal or makes any
request. Give every attempt its own directory and let exactly one process own it
at a time. The Node quickstart does not take this lock, so do not run both
against one attempt directory.

The origin, credential and subject come from those three variables only, and a
resume must use the same authorized identity. Message text and the proof code
arrive on standard input and are never logged or stored: piped input is never
echoed, and at an interactive terminal only the proof prompt has echo disabled,
which is restored when that read ends, fails or is cancelled. If standard input
cannot be watched, or the terminal offers no POSIX primitive to hide the proof,
the invocation exits `1` instead of reading in clear text; if that restoration
cannot be confirmed after a valid protected read, the proof is discarded and the
invocation exits `1` too. Use an active virtual environment or the absolute
script path when both SDKs are installed.

### Exit codes

| Exit | Meaning |
| --- | --- |
| `0` | `--help`, a verified page that was read, or an adviser request that was already open |
| `2` | fresh input or assisted recovery is required |
| `75` | the answer was ambiguous or the work is paused; resume from the journal |
| `1` | configuration, journal, authorization or unhandled failure |

### What the journal holds

One small JSON file per attempt, mode `0600`, replaced atomically and flushed
with its directory: the canonical origin, the phase and the opaque identifiers
only. No message text, proof code, credential, subject, receipt body, cursor or
provider detail is ever written. An unknown identifier is absent, never null.

| Phase | Identifiers | Next action |
| --- | --- | --- |
| `start` | `k` | repeat the identical start key once |
| `read` | `k`, `c`, optional `m` | supply and send a fresh message, answer a challenge, page, or observe a handoff |
| `send` | `k`, `c`, `m` | bodyless `retry_message` only |
| `proof` | `k`, `c`, `m`, `h`, `s` | bodyless `retry_verification` only |

### Recovery is caller-directed

Every identifier is retained before the call that consumes it, so an interrupted
attempt continues with the identifiers it already has:

- a lost start repeats the identical idempotency key `k`;
- a lost send is recovered only with the bodyless `retry_message` for `c`/`m`;
  the text is never sent again;
- a lost proof is recovered only with the bodyless `retry_verification` for
  `c`/`h`/`s`, even if the prompt was interrupted; the code is never sent again;
- a spent start key (`replay_unavailable`) needs new work on a new attempt path;
- a definitive non-admission (`intake_not_committed`, `content_refused`) retires
  `m` after a state check, and fresh text uses a fresh `m`;
- an unavailable replay verdict retires `h`/`s` after a state check, and a fresh
  code is taken only under a fresh `s` while a challenge is answerable.

The quickstart never calls `request_handoff`. It reports `requested` or
`accepted` and exits `0`; an existing `completed` or `cancelled` request asks for
a person.

### Deadlines and durability

One monotonic 60-second budget covers the whole invocation. It starts when the
entry point is entered, so the argument and configuration checks, the journal
lock, journal validation and every directory flush spend it too; a slow durable
setup is never replenished, and a budget already spent ends the invocation before
any request. Every prompt, poll, sleep, request and complete body read is limited
to the time that is left. Read-only calls repeat inside the budget with a doubling delay (250 ms up to
2 s) or the server's `Retry-After`; a write is never repeated by the transport or
the quickstart. A budget that ends while a write is in flight exits `75` with an
unknown commit.

A resume flushes the journal's directory **under the attempt lock** before it
makes any request. A failed flush exits `1` with zero requests and leaves the
visible entry untouched. A process that exits — including by an uncatchable
signal — leaves the fsynced entry behind, and the local filesystem keeps it.
That is not a claim about kernel or power-loss durability: after a crash between
publication and a confirmed directory flush an initial journal may be absent or
complete, and a replacement may be the complete old or new record. A partial or
inconsistent record is refused, not repaired.

## Use the client directly

```python
import uuid

from teekirol_conversations import ConversationsClient, ConversationsError

async with ConversationsClient(base_url=url, token=token, subject=subject) as client:
    key = str(uuid.uuid4())
    started = await client.start_conversation(idempotency_key=key)
    message_id = str(uuid.uuid4())
    receipt = await client.send_message(
        conversation_id=started.conversation_id,
        client_message_id=message_id,
        text=text,
    )
```

Calls are keyword-only, results are frozen records and failures are typed. Retain
`key`, `conversation_id`, `message_id`, the challenge and the submission id before
each await: a `commit_unknown` failure means the write may have been committed and
the documented idempotent recovery above is the only safe next step. The runnable
[`examples/support_conversation.py`](examples/support_conversation.py) shows the
whole journey, including the two recovery helpers and how the example reports an
ambiguous step instead of retrying it. Its two interactive prompts share one
nonblocking reader, so a line typed ahead is kept for the next prompt and one
`SIGINT` at either prompt restores the terminal and exits `1` with one fixed
sentence instead of a traceback; piped input keeps its ordinary read.

## Install from a verified offline wheelhouse

The wheelhouses are not committed. For the lane you install, the reviewed input is
one inventory of allowed wheel filenames and SHA-256 digests,
`locks/wheels-<lane>-runtime.sha256`, and one hashed runtime closure,
`locks/runtime.lock` (`httpx==0.28.1` and its transitive closure). Populate the
wheelhouse from the reviewed index, review it, then install offline against
exactly those two files plus the externally written SDK requirement:

```sh
(cd "$WHEELHOUSE" && sha256sum -c "$REPO/packages/conversations-python/locks/wheels-py312-runtime.sha256")
"$RUNTIME_PY" -I -m pip --isolated install --no-index --no-cache-dir --only-binary=:all: \
  --find-links "$WHEELHOUSE" --require-hashes \
  -r "$REPO/packages/conversations-python/locks/runtime.lock" -r "$SDK_INSTALL_LOCK"
"$RUNTIME_PY" -I -m pip check
```

## Build an artifact from an exact commit

`packages/conversations-python` never contains a tracked copy of the OpenAPI artifact.
`--commit` must be one full commit id and `--contract-blob` the pinned Git blob id of the
authoritative contract; `--contract-sha256` adds an optional independent digest gate on
the same bytes. The helper writes the regular-file blobs of that commit into a fresh,
non-existent external directory it creates itself (never into a sibling path, and it
refuses a target inside the checkout), then writes the contract bytes once at
`src/teekirol_conversations/openapi/v1.yaml`. Symlinks, submodules and any tracked copy
of the contract are rejected. `wheel-lock` then parses the wheel `RECORD` as CSV, requires
exactly one row per archive member with matching SHA-256 digest and size, proves that the
built wheel carries exactly the staged package resources, and writes an external
direct-file requirement with the computed wheel digest. Build artifacts only from a
stage: a wheel built straight from the checkout has no contract resource and fails
`tests/test_package.py`.

```sh
HELPER="packages/conversations-python/tools/build_dist.py"
export SOURCE_DATE_EPOCH="$(git show -s --format=%ct "$SDK_SHA")"
"$BUILD_PY" -I "$HELPER" stage --commit "$SDK_SHA" \
  --contract-blob "$CONTRACT_BLOB" --out "$STAGE"
"$BUILD_PY" -I -m build --no-isolation --wheel --outdir "$OUT" "$STAGE"
"$BUILD_PY" -I "$HELPER" wheel-lock --wheel-dir "$OUT" --stage "$STAGE" --out "$SDK_INSTALL_LOCK"
```

The wheel carries installed paths only: `teekirol_conversations/__init__.py`,
`_contract.py`, `cli.py`, `client.py`, `errors.py`, `journal.py`, `models.py`,
`validation.py`, `py.typed`, `openapi/v1.yaml`, `README.md` and
`examples/support_conversation.py`, together with the distribution metadata that
declares the `teekirol-conversations-quickstart` console script
(`teekirol_conversations.cli:main`), which the installer writes as an executable
beside the interpreter.

The sdist is a source layout instead: the same `src/teekirol_conversations/...`
modules and packaged resources, plus the project's own `pyproject.toml`. Installing
from it produces exactly the wheel layout above, including the console script.

## Test the quickstart

The quickstart tests run against an installed build, never against the checkout:

```sh
"$DEV_PY" -I -m pytest tests/test_cli.py tests/test_journal.py
```

The real 60-second invocation-budget test is selected separately, so the ordinary
suite stays accelerated:

```sh
"$DEV_PY" -I -m pytest tests/test_cli.py -m real_deadline
```

## License posture

Internal preview. This repository and its packages are private, no owner-approved public
license text or SPDX grant exists for this distribution yet, so no license field and no
license classifier are declared. Dependency notices and licenses are recorded from the
actual locked artifacts in `locks/NOTICES.md`; public licensing and registry release are
separate owner decisions.
