# Conversations acceptance entry point

`run.mjs` maps the thirteen acceptance groups of
[the approved plan](../../../docs/conversations-api-sdk-plan.md#acceptance-entry-points-and-independent-oracles)
to the checked-in local runners. It creates no fixture, opens no connection and installs nothing:
each group is a command this directory already ships, run one at a time, in the listed order, with
an explicit environment. Every unit is reported with one of five distinct standings:

| Standing | Meaning |
| --- | --- |
| **FULL** | every observation the plan asks of the group is mapped here and passed — the only group pass |
| **PARTIAL** | the wired commands cover the unit's declared subset only; the group is unfinished |
| **PAUSED** | the group's matrix needs checks that are stopped here; nothing is mapped and nothing is ever invoked |
| **MISSING** | no approved mapping exists here for the group's matrix; nothing is invoked |
| **SUBSET** | an ordinary local lane; it is never a group and never a group pass |

```sh
pnpm test:conversations                              # the full gate: all thirteen groups
pnpm test:conversations --group retention            # one named group
pnpm test:conversations --subset bootstrap           # one documented ordinary subset
pnpm test:conversations --list                       # groups, subsets and their exact variables
TSC=/abs/path/to/tsc pnpm test:conversations --subset fresh-sdk   # the standalone compiler, explicit
```

## What each group is worth here

| Group | Standing | Wired command | What it does not cover |
| --- | --- | --- | --- |
| `origin-cutover` | partial | `bash rehearse-cutover.sh` | no process supervision, no live traffic move, no queued-workload replay |
| `booking-fence` | partial | `http-fixture-acceptance.mjs`: the ordinary held appointment and its follow-up, the change decline, the explicit handoff and the zero-booking observation | the broader invocation, operator, recovery and legacy matrix stays owed; legacy Pilot/Team/Coach commands are separate lanes and no external or production provider is provisioned |
| `scope-and-bootstrap` | **paused** | — (never invoked) | its matrix needs the interrupted session-namespace and cross-owner adversarial verification steps, which are stopped: guessed private session ids both ways, duplicate K/M/S across subjects, two tenants and endpoints, rotated/revoked/expired kids and their foreign SQL and audit effects. The ordinary startup journeys live in the `bootstrap` subset, never here |
| `intake-crashes` | partial | `durable-worker-acceptance.mjs` | no K/M races, pretrim or conflict lanes, no post-commit response loss |
| `single-turn` | **missing** | — (no mapped command) | the whole concurrent `turn_pending` matrix |
| `issue-and-proof` | partial | `fixture-issuance-acceptance.mjs`: the accepted-restart journey with its read-only unknown lookup, and `--expiry` on its own pair for the contacting intent at its immutable deadline | no definitive rejection, no no-slot or unknown settlement, no pending or matched verdict, no challenge tightening, mismatch or final lock, no stale `H`, wrong tuple or refusal to renew, and no mounted State-versus-SQL comparison across a restart |
| `proof-race` | **missing** | — (no mapped command) | the plan's full delayed S1/S2 matrix in both orders with concurrent arrival and inverted A/B identities is deliberately not run, and no approved scope records which part of it the existing standalone proof fixture would stand for here |
| `success-audit-and-authority` | partial | `fixture-proof-acceptance.mjs` (mapped independently of `proof-race`): matched settlement and its repaired completion, plus the `--pending`, `--expiry` and `--historical` lanes, each on its own app+ledger pair | no admitter revocation, no verify-only authority schedule, no read+send receipt retry and no kill-after-settlement, during-link/audit or after-commit repeat; the `proof-race` concurrent-arrival matrix is never claimed here |
| `projection-and-pages` | partial | `fixture-read-acceptance.mjs` | no 237+ seed, no foreign provenance, no crossed-cursor matrix |
| `handoff-queue` | partial | `fixture-read-acceptance.mjs --text-first` and `--explicit-first`, each on its own pair | no shared-case race, no transactional fault, no empty/locked/foreign case |
| `retention` | partial | `retention-acceptance.mjs` (the pre-case admission at 24 hours and 30 days) and, on its own migrated app+ledger pair, `retention-prepared-issuance-acceptance.mjs` (one never-contacted prepared issuance across its 24-hour deadline, the terminal compiled read and one refused fresh `M`) | no cleanup raced with a retry or send, no held or large candidate matrix, no contacting or active intent at its own cutoff, and no stale cursor or alias after retirement |
| `parser-and-contract` | partial | `http-fixture-acceptance.mjs`, whose contract is the **installed** package's own `openapi/v1.yaml` (proved byte for byte the checked-in candidate before it is read); `http-prepared-recovery-acceptance.mjs` on its own pair for the mounted pre-activation predecessor; `node --test packaging-artifact-parity.test.mjs` for that artifact's matching, missing, mismatched and escaped cases; plus `openapi-lint.sh` for independent 3.1 lint and operation parity | no 65,536-byte chunked boundary, no duplicate-credential lane, no scoped-audit outage, and one terminal predecessor rather than positive and negative fixtures for all eight routes; the flag-off process and the two startup refusals belong to the `bootstrap` subset |
| `offline-consumer` | partial | `bash offline-consumer.sh` on a freshly packed tarball — including the installed `openapi/v1.yaml` being the checked-in candidate byte for byte | the mock Fetch is not a live surface; the CLI stage is opt-in |

No group is **FULL** in this tree. `scope-and-bootstrap` is **PAUSED** on the stopped
session-namespace and cross-owner adversarial checks — never invoked, even when their inputs are
exported — and `single-turn` and `proof-race` are **MISSING**. The intentionally partial full
release gate therefore exits nonzero on every run by construction. That is the intended report, not
a defect. Nothing here calls a paused or missing check, and no prior suspended scenario is
replayed.

## Ordinary subsets

`--subset` runs one documented local lane on its own; none of them changes a group's standing.

| Subset | Scope |
| --- | --- |
| `bootstrap` | the supported startup and disabled-fixture journeys that the standard HTTP driver already runs: flag off with `/v1/conversations` absent, the guard-settings publication, offline provisioning, the two ordinary startup refusals and the flag-on readiness line. It contains no stopped check and claims nothing of the paused group |
| `extra-lanes` | the HTTP driver's opt-in ordinary negative lane over `curl` and the installed SDK, needing four explicitly provisioned databases |
| `fresh-sdk` | `npm pack` plus `offline-consumer.sh`: the external consumer that the other units reuse |
| `pages` | the read driver's guarded pagination fixtures only |
| `prepared-recovery` | the opt-in select path for the mounted pre-activation predecessor: the same single command `parser-and-contract` lists, on its own app+ledger pair and its own ports, claiming nothing of that group's other obligations |
| `regression` | `node tests/acceptance/run.mjs --quiet`, the repository's standard local regression |

## The prepared and terminal lanes

Two prepared-issuance drivers are ordinary commands of this aggregate, each on its own explicitly
provisioned application database and provider ledger: `run.mjs` selects them with the group that owns
them, counts them with that group's commands and still reports each one's own `COVERAGE` line. Neither
makes its group **FULL**: `retention` and `parser-and-contract` stay `partial`, and everything else
those groups owe stays listed as unfinished.

| Driver | Mapped as | Scope |
| --- | --- | --- |
| `retention-prepared-issuance-acceptance.mjs` | one command of `retention`, on slots `prepared-app` and `prepared-ledger` | one never-contacted prepared issuance across its 24-hour deadline, composed programmatically: preparation, the disposal's terminal withholding, the compiled terminal State and one refused fresh `M`, with the provider's own ledger counted before and after |
| `http-prepared-recovery-acceptance.mjs` | one command of `parser-and-contract` on the same two slot names, and also selectable alone as the `prepared-recovery` subset | **the mounted regression of the same predecessor**: the trusted seed's own `--step start`, `--step accept` and `--step prepare` children at one recent anchor, the runtime's own expiry of that never-claimed intent through the compiled listener's cadence (no provider contact), then the exact old `M`'s `202` recovery precedence, the terminal compiled State (`expired`, no `H`/`S`) and two fresh distinct valid `M`s — one over the installed SDK and one over `curl` — each answering the route-validated `409 verification_unavailable` with its declared headers and one owned audit of its own |

The two slots of one command may not name the same database, and no database may be named by two
commands of one invocation, so `retention` and `parser-and-contract` each use a second pair of their
own when they run whole. `--list` prints the exact variable of every slot, and `prepared-recovery` names
its own two (`CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN` and `…_LEDGER_DSN`).

`http-prepared-recovery-acceptance.mjs` reuses the seed driver's steps with two variables the default
journey never sets: `WORKER_CLOCK` (one explicit instant in the recent past, so the intent's own
deadline has passed while its 24-hour cutoff has not) and `WORKER_SCOPE_CEILING` (the four approved
wire scopes, because the compiled listener refuses a ceiling that cannot serve its eight declared
operations). Its own exact prerequisites are:

```sh
pnpm build                          # apps/api/dist: the compiled listener and provisioner
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount
export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount_ledger
pnpm db:migrate:deploy              # including the Conversations HTTP budget migration
psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
  -f tests/acceptance/conversations/fixture-issuance-ledger.sql
export CONVERSATIONS_HTTP_PYTHON=/abs/python          # uvicorn, fastapi and PyYAML
export CONVERSATIONS_HTTP_CONSUMER_DIR=/abs/consumer  # an installation of @teekirol/conversations
# optional, non-secret HTTP controls
export CONVERSATIONS_PREPARED_APP_PORT=16482
export CONVERSATIONS_PREPARED_AI_PORT=16481
node tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs
```

It needs `curl`, two different literal-loopback databases, an application database that is freshly
migrated and holds no provisioned kid for its tenant, and the fixture ledger's four tables. It reads
its contract from the same **installed** artifact as the mounted HTTP driver — that package's own
`openapi/v1.yaml`, proved the checked-in candidate byte for byte — and holds every mounted answer
against that operation's declared status, required headers and closed schema. It creates no database,
applies no schema, writes no SQL of its own, starts no external endpoint and prints no text,
credential, DSN, key or row value.

## Environment

Every variable is a scratch **loopback** database this run only reads and writes through the
drivers; `--list` prints the exact name for each unit. Nothing is created, migrated, emptied or
dropped by `run.mjs`.

```sh
# one application database per unit and, where the unit reads the provider, one ledger
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_APP_DSN=postgresql://...@127.0.0.1:5432/conv_issuance
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EMPTY_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger_empty

# a unit with a second command names further slots of its own; `--list` prints every exact variable
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EXPIRY_APP_DSN=postgresql://...@127.0.0.1:5432/conv_issuance_expiry
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EXPIRY_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger_expiry
export CONVERSATIONS_ACCEPTANCE_RETENTION_PREPARED_APP_DSN=postgresql://...@127.0.0.1:5432/conv_prepared
export CONVERSATIONS_ACCEPTANCE_RETENTION_PREPARED_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_prepared_ledger

# prerequisites the drivers themselves document
export CONVERSATIONS_HTTP_PYTHON=/abs/path/to/python        # http-fixture units only
export CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR=/abs/consumer  # optional: reuse an installed SDK
export CONVERSATIONS_ACCEPTANCE_CLI_INPUT=/abs/protected    # optional: 0600 stdin for the CLI stage
export TSC=/abs/path/to/tsc                                 # standalone compiler the helper must use

# independent contract lint: an offline interpreter and tooling directory, both the operator's
export CONVERSATIONS_OPENAPI_LINT_PYTHON=/abs/python           # imports openapi_spec_validator, yaml
export CONVERSATIONS_OPENAPI_LINT_PYTHONPATH=/abs/offline/tools
export CONVERSATIONS_OPENAPI_LINT_NODE=/abs/node               # optional, defaults to `node`

# optional, non-secret HTTP controls, forwarded unchanged to the driver
export CONVERSATIONS_HTTP_APP_PORT=16472
export CONVERSATIONS_HTTP_AI_PORT=16471
export CONVERSATIONS_HTTP_FIXTURE_ROOT=/abs/private/evidence
export CONVERSATIONS_PREPARED_APP_PORT=16482   # the mounted pre-activation lane's own two ports
export CONVERSATIONS_PREPARED_AI_PORT=16481
```

`CONVERSATIONS_HTTP_FIXTURE_ROOT` is how independently captured mounted evidence reaches the
review: it must already exist and be private (`0700` or stricter), and it holds the run's bounded
observation file and the named booking ledger. Nothing here creates, empties or defaults it, and it
carries no secret — the same option is documented in the HTTP driver's own header.

### The contract, and where it is read from

The mounted driver loads the contract from the **installation**, not from this checkout: it resolves
the external consumer's own `node_modules/@teekirol/conversations`, then that package's own
`openapi/v1.yaml` (both canonicalized and contained by the install), and refuses a missing, escaped or
mismatched artifact instead of falling back to the checkout's copy. Those installed bytes must be the
checked-in `packages/conversations/openapi/v1.yaml` byte for byte; the run prints the artifact's
SHA-256 as evidence, and `offline-consumer.sh` asserts the same parity as part of the install. A
second, independent gate — `openapi-lint.sh` — validates the contract as OpenAPI 3.1 with an offline
validator the operator provisions and compares the operations it declares with the operations the
compiled client actually issues, so neither the reader that drives the wire assertions nor this
repository's own Python environment is the only opinion of the document. When that tooling is absent,
the unit reports the exact missing variable through `CONVERSATIONS_OPENAPI_LINT_PYTHON` and
`CONVERSATIONS_OPENAPI_LINT_PYTHONPATH`; no lint result is claimed.

The ordinary packaging behaviour of that resolver — a matching install, a missing artifact, a
mismatched artifact, an escaped entry or artifact, a missing candidate — is covered deterministically
by `packaging-artifact-parity.test.mjs`, which needs no database, service, network or `npm`. It is one
target-specific command of `parser-and-contract` (`node --test tests/acceptance/conversations/packaging-artifact-parity.test.mjs`,
run by `run.mjs` for that one file only) and it also runs in the repository's own local suite
(`node tests/acceptance/run.mjs`, `pnpm test`); it names no slot and no precondition beyond `node`.

Before a unit runs: `pnpm build`, `pnpm db:migrate:deploy` against that unit's application
database, and `psql … -f tests/acceptance/conversations/fixture-issuance-ledger.sql` against each
provider ledger. Each unit needs its own fresh pair, and the slots are separate variables: two
slots of one command may not name the same database, and no database may be named by two selected
units. A database reached as `localhost`, `127.0.0.1` or `::1` is one store, so a second spelling
is refused before anything starts. The drivers still verify their own isolation at run time and
refuse a stale fixture; this file proves the slot arithmetic only. Without
`CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR` the external SDK is packed and installed once by the
checked-in offline helper, which needs `npm` and a standalone `tsc` (`TSC=/abs/path/to/tsc`) that
resolves outside this checkout.

`run.mjs` passes that compiler to the helper explicitly, as `TSC`, because `pnpm` prepends the
workspace `node_modules/.bin` to `PATH` and the `tsc` found there is this checkout's own compiler,
which the helper refuses by design. The operator's `TSC` wins when it is set and is handed over
unchanged — the helper still rejects one that resolves inside the checkout; otherwise `run.mjs`
passes the first `tsc` on `PATH` that resolves outside it. If neither exists, nothing is passed and
the helper reports the missing precondition itself. The offline isolation, the empty npm cache and
the closed registry are untouched: no workspace tooling is ever substituted for the standalone
compiler.

### Egress

The one command that still depends on host-enforced egress isolation is the external consumer lane:
the packed-tarball `npm install --offline` and the standalone TypeScript compiler, run by
`offline-consumer.sh` for the `offline-consumer` group and the `fresh-sdk` subset, and reused by
every unit that needs an installed SDK. The plan requires that install to run in an environment
that permits only loopback (or an equivalent enforced egress denial); `run.mjs` neither creates such
an environment nor adds configuration for one, and it is an operator or CI responsibility. The HTTP
driver binds the literal loopback ports it checks and starts nothing external.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | every wired command of the selection passed (a partial group or a subset says so explicitly) |
| `1` | a command failed, or a group has no runnable local evidence (paused, missing); the full gate also exits `1` whenever a group is not FULL |
| `2` | usage error (unknown flag, group or subset), or in group/subset mode a required variable is absent or invalid |

No DSN, credential, proof, message text or key is printed: a refusal names the variable only.
