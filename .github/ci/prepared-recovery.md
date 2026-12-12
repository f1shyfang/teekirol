# Prepared-recovery lane

`.github/ci/conversations-prepared-recovery.sh` runs one ordinary selection — `pnpm
test:conversations --subset prepared-recovery` — once, inside a bubblewrap boundary, and prints
fixed verdict lines. `.github/ci/conversations-prepared-relay.py` bridges the one PostgreSQL port
across that boundary. Nothing else in the repository changes: this launcher neither replaces nor
calls the shared `conversations-ci.sh`, the product driver or the workflow.

## Inputs

| Variable | Required | Meaning |
| --- | --- | --- |
| `PREPARED_EXPECTED_SHA` | yes | the full 40-character commit the bound checkout must be at |
| `PREPARED_TOOLCHAIN` | yes | staged external tools, read-only at `/tools`, holding `bin/node`, `bin/npm`, `bin/pnpm`, `bin/tsc` and `bin/python` |
| `PREPARED_SDK_TARBALL` | yes | the packed `@teekirol/conversations` archive, read-only at `/bundle/teekirol-conversations.tgz` |
| `CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN` | yes | the migrated application database |
| `CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_LEDGER_DSN` | yes | the fixture ledger database |
| `CONVERSATIONS_PREPARED_APP_PORT` | no | the compiled listener's port, default `16482` |
| `CONVERSATIONS_PREPARED_AI_PORT` | no | the deterministic assistant's port, default `16481` |
| `PREPARED_REPORT_DIR` | no | a writable absolute directory outside the checkout and the toolchain that receives compact evidence |

Both DSNs must be literal `postgresql://…@127.0.0.1:<port>/<database>` URLs with distinct
databases and one shared numeric port: that port is the only endpoint the relay forwards. An
absent or malformed slot, a shared database, two different ports, a missing staged tool or an
absent tarball stops the lane at exit 2 before anything runs. `CONVERSATIONS_HTTP_PYTHON` and
`CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR` are not read from the caller: the boundary supplies its
own interpreter and its own fresh install.

## Topology

`--unshare-net --unshare-pid --unshare-ipc --die-with-parent --clearenv --cap-drop ALL` with
read-only `/usr`, `/bin`, `/lib` and `/lib64` (their usual usr-merged links), `--proc`, `--dev`,
a writable tmpfs `/tmp`, `/tools`, `/bundle/teekirol-conversations.tgz`, the checkout at `/repo`
and one private socket directory at `/relay`. No other host path is mounted and there is no
fallback, so `/run`, `/var`, a docker socket, a GITHUB_* variable or an `.env` file is simply not
there. The checkout's `.git` marker is masked either way it is spelled: a worktree's parent-relative
file becomes an empty file, and a checkout whose `.git` is a directory gets an empty tmpfs in its
place. The launcher states no claim about a hosted runner beyond that masking.

The outside relay holds the private Unix socket and dials `127.0.0.1:<port>`; the same file, run
inside, listens on TCP `127.0.0.1` at that same port. Because the namespace has its own loopback,
the database port is closed until the inside relay opens it — that refusal is measured before it
starts, and the two HTTP ports are proved free the same way.

## What the run proves

The confined half refuses with exit 2 on any of: a second interface or an IPv4/IPv6 egress route,
a privilege state other than `NoNewPrivs: 1` with empty effective and permitted capability sets, a
present docker socket, `/run`, `/var`, `GITHUB_*` or `.env`, staged `node` `22.24.0`, `pnpm`
`10.12.1`, `python` `3.12.16`, FastAPI `0.115.12`, Uvicorn `0.34.2`, PyYAML `6.0.4` or `tsc`
`5.8.3` at `/tools/bin/tsc`, or a busy port. It then installs the SDK offline with
`offline-consumer.sh --keep-consumer-dir`, requires the installed `openapi/v1.yaml` to match this
checkout's candidate, and runs the subset once with `TMPDIR=/tmp` and a private `HOME`. The seed
and mounted children rebuild their own environments from `PATH` and `TMPDIR`, so the canonical
absolute stub they receive is `/tools/bin:/usr/bin:/bin` and `/tmp`.

Passing means the driver reported `66/66` checks and `Verdict: SUBSET PASSED`, and the launcher
re-read every marker it defines. It claims nothing about the group the subset belongs to, nothing
about `prepared-recovery`'s own out-of-scope edges, and nothing about a full gate.

## Evidence and exits

Exit 0 is that passing verdict, 1 a failed assertion, 2 a missing or invalid precondition. Child
output is never printed: the confined half's own stdout and stderr go to one `0600` log inside a
`0700` directory created with `mktemp -d` under `${TMPDIR:-/tmp}/teekirol-prepared-recovery.XXXXXXXX`.
A failing run keeps that directory and nothing names it — on stdout or in the report — so the
newest one is the run to read. With `PREPARED_REPORT_DIR` set and the lane past its preflight, that
directory receives `prepared-recovery-report.txt`, `prepared-recovery-digests.tsv` (SHA-256 of the
compiled inputs, the relay, the launcher and the staged tarball) and
`prepared-recovery-verdict.txt`, all `0600` and free of child text, DSNs and host paths.

Each of those digests is also published, with its repository-relative name, in the job's single
manifest, next to the candidate commit and the runner's own Actions run, attempt, job, repository and
server (or the word `local` when there is none), so a reviewer can pair the build with the commit
after the runner is gone. Each `check` selection records a single row, keeping Docker's
transport status, psql's own status and the comparison verdict apart: an unavailable connection (2)
and a failed comparison (1) are never reported as each other, and a missing handover, SQL file or
Docker client still leaves that row and its nonzero exit behind.

Provisioning the two databases, seeding them, migrating the application store and applying
`fixture-issuance-ledger.sql` are the `.github/ci/conversations-prepared-provision.sh` steps, and the
scoped readbacks are the lane's own `check` selections; this launcher creates no database, applies no
schema and runs no SQL. The prepared-recovery job of
`.github/workflows/conversations-verification.yml` runs all three, but no hosted run of it has been
approved yet, so nothing here should be read as a hosted guarantee.
