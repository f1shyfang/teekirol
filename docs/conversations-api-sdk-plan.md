# Conversations API and SDK implementation plan

**Decision for implementation.** Prove three properties on disposable PostgreSQL before enabling a route: API case origin survives every booking and reconciliation entry point, API and browser sessions cannot resolve one another, and delayed proof submissions converge on one grant while preserving each submission’s own outcome. A failure at any of these gates stops feature enablement. The [approved specification](conversations-api-sdk.md) defines the public contract, evidence requirements and reduced alternatives requiring owner review.

This plan starts at approved spec commit `be73f0f8149896b02987af109d2f47cb65b86716`, spec Git blob `55ddbc169566313fa5d8bb4bd5b43de898510d50`. Its parent is `a3685b9791bebb93537bc7923b6aee27205583e4`, whose parent is Teekirol main `858313349af4d08369ee4e31d7a3ee91abf6d328`. The starting tree was clean. Live `git ls-remote origin refs/heads/main` returned that main commit during planning. Recheck at implementation and PR review. If main advances, record the delta, inspect touched seams and rerun affected gates on the integrated head. Preserve the approved spec blob.

## Implementation workspace and review ownership

1. Sol medium owns integration and evidence. Use an isolated `MichaelF/` implementation branch from the independently approved plan head. Check `git status --short --branch`, `git merge-base --is-ancestor be73f0f8149896b02987af109d2f47cb65b86716 HEAD` and `git hash-object docs/conversations-api-sdk.md`. Keep synthetic data, logs, tool journals, credentials and tarballs outside tracked files.
2. Verify Mistral Vibe, the actual provider model **DeepSeek 4.1 Flash 1017**, and thinking **high** before handing it each substantive edit batch or first review. The inspected CLI is Vibe 3.2.1 and advertises `--model`, `--thinking`, `--prompt-file` and `--output-dir`. Resolve the configured alias against the runtime model record, run a non-editing probe, then start fresh sessions with the same explicit flags. Example: `vibe --workdir "$PWD" --model "$VIBE_MODEL_ALIAS" --thinking high --prompt-file "$PHASE_PROMPT" --output-dir "$PRIVATE_RUN_DIR"`. Keep effective provider/model identifier, effort, session ID, changed paths, head and exit status in a sanitized evidence index. Inspect effective config in the private export. A CLI version or model self-description alone is insufficient. A mismatch, unavailable provider or incomplete export needs correction before crediting the run. Supply only synthetic fixture material to the tool.
3. Have verified Vibe write the substantive schema, API, SDK and acceptance changes and perform a fresh first review against the spec, diff and oracles. Sol checks scope, reads actual diffs, runs the commands, and returns defects to Vibe for correction. Give independent Astra the exact resulting SHA, base, migration/rollback evidence, logs with secrets removed and the acceptance matrix. Resolve findings, commit and obtain review on the new exact head. At separately authorized PR time obtain an independent PR review of the actual base/head diff and CI results. Re-review changes since technical sign-off, including merges and generated artifacts. This plan’s approval authorizes neither publication nor deployment.

### Setup-hook reproduction and recovery

The registered Orca repository’s setup hook is `pnpm install`, configured to run by default. In the inspected worker shell Node v26.13.1 and Docker are available, but `command -v pnpm` fails. This reproduces a dependency of the hook, not a diagnosis of every host. In the implementation tree inspect the worktree and repo settings, record the hook’s actual cwd, shell, first failing command, exit code and sanitized stderr. Reproduce in that environment before editing.

```sh
orca worktree show --worktree "path:$PWD" --json
orca repo show --repo path:/home/mf/dev/teekirol --json
git rev-parse --show-toplevel
node --version
command -v pnpm
pnpm --version
pnpm install
```

Use Node 22 for the minimum-version acceptance lane and pnpm **10.12.1** from [package.json](../package.json). If pnpm is missing, use an existing trusted toolchain on the hook PATH, or `npm install --prefix "$TOOL_DIR" pnpm@10.12.1` into a private temporary tool directory and prepend `$TOOL_DIR/node_modules/.bin` to PATH. Run the repair in the actual hook environment or rerun the hook-equivalent install in the target worktree with that PATH. Check for unsupported Node, lockfile mismatch, registry/cache access and Prisma engine generation separately from missing PATH. In a restricted environment supply a prepopulated pnpm store and `pnpm install --offline --frozen-lockfile`. Verify `pnpm --version`, `pnpm install --frozen-lockfile`, `pnpm db:generate`, `pnpm build` and a clean tracked lockfile. Do not import another worktree’s node_modules. If the toolchain/cache cannot be provided, report the specific prerequisite. External-package offline acceptance below uses an independent empty **npm** cache.

## Source and change map

| Existing seam | Implementation deliverable |
| --- | --- |
| [Nest bootstrap](../apps/api/src/main.ts), [ConciergeModule](../apps/api/src/concierge/module.ts), [config](../apps/api/src/concierge/config.ts), [composition](../apps/api/src/concierge/composition.ts) | Conditional v1 module, DI ports, cleanup/recovery lifecycle and shutdown. Baseline health-only and fixture with flag absent/false keep routes/workers off. Reject contradictory company, key or provisioning config. Keep existing callback middleware order. |
| [WebChatController](../apps/api/src/channels/web-chat/controller.ts) sendMessage/retryMessage/acceptSubmission/materialize/publishReply, [integration inbound helpers](../packages/integrations/src/channels/web-chat/inbound.ts), [content gate](../apps/api/src/guardrails/content-gate.ts), [guard UoW](../apps/api/src/guardrails/unit-of-work.ts), [decision service](../packages/guardrails/src/service.ts) | Extract reusable guarded admission, resume, projection and transcript publication behind injected session ports. Preserve checked inbound reconstruction, webChatMessageId and stable in-reply-to identity. Extend guard transaction to accept the receipt write. |
| [Gateway](../apps/api/src/concierge/chat-gateway.ts) accept/processInbound/runTurn/confirm/dispatchInboundConfirmation/finishVerification/caseIdFor/handOff and [repositories](../apps/api/src/concierge/repositories.ts) withChatSession/recordInbound/readCaseSnapshot | Route-specific resolver and constrained application service, origin check before every shortcut, real paged SQL query. Keep checked legacy booking flow. |
| [Session store](../apps/api/src/concierge/chat-session-store.ts), [verification metadata/provider](../apps/api/src/concierge/verification.ts), [identity service](../apps/api/src/cases/identity-service.ts) startVerification/submitVerificationResult/resumeCase/authorizeResourceAccess | Extract session/proof-routing interface, SQL implementation for API, separate legacy file adapter. Split provider issuance, counted check, deterministic identity completion and turn continuation. |
| [Schema](../packages/db/prisma/schema.prisma), [Prisma store](../packages/db/src/store.ts), [inbound](../packages/db/src/repositories/inbound.ts), [verification reservations](../packages/db/src/repositories/verifications.ts), [guard store](../packages/db/src/repositories/guardrails.ts) | Add API schema, scoped repository and population rehearsals. Keep legacy setVerificationLink behavior confined to eligible legacy messages. Reuse verification-before-reservation lock order and successfulSubmissionRef. |
| [Execution wiring](../apps/api/src/concierge/execution.ts), [engine](../packages/workflow-engine/src/execution/execution-service.ts), [recovery](../packages/workflow-engine/src/execution/recovery-service.ts), [booking adapter](../apps/api/src/concierge/booking.ts), [operator wiring](../apps/api/src/concierge/operator.ts) | Apply the immutable ceiling at prepare, dispatch/redispatchAfterLease, recordResult, reconcile and projectOutcome, inside repository transactions and at connector mutation. RecoverDue, operator approval and recovery all share it. |
| [Handoff intake](../apps/api/src/handoffs/handoff-intake.service.ts), [operator case service](../apps/api/src/handoffs/operator-case.service.ts), [handoff store](../packages/db/src/repositories/handoffs.ts) | Expose transaction-bound intake, audit and queue transition. Honor OperatorResult and check terminal rows under a shared case lock. |
| Proposed `apps/api/src/conversations/`, `packages/conversations/`, `tests/acceptance/conversations/` | Nest controller/auth/errors/application adapters, versioned OpenAPI 3.1 file packaged with a standalone ESM SDK, and ordinary compiled-process tests. Existing [workspace glob](../pnpm-workspace.yaml) covers the package. No Remix UI change. |

## Storage and transaction design

Use additive Prisma migrations after `20261215140000_bind_qa_correction_evidence`. Keep the original [migration chain](../packages/db/prisma/migrations), including the attempt reservations, inbound disposition, delivery binding and successful/reservation submission references. Proposed tables below describe logical constraints. Use existing tenant composite foreign keys and identifiers where they fit.

| Record | Durable identity and protected facts |
| --- | --- |
| Principal, kid and subject owner | Principal pins company/endpoint and scope ceiling. Kid stores keyed digest, digest version, grants, expiry and revocation. Unique owner by principal/company/endpoint/versioned subject HMAC, with a controlled alias migration on key rotation. Keep private keys outside DB. |
| Conversation, start binding and case origin | Globally unique C, unique scoped K/tombstone, opaque internal session and address in a disjoint namespace, one case per C and one C per API case. Mandatory immutable case origin/capability plus classification evidence; mutation disabled for ambiguous history. Keep origin when replay material retires. |
| Receipt/turn and spent identity | Unique (C,M), immutable acceptedAt and derived messageId, admitting/bound kid and reauthorization history, exact-text restricted witness, checkpoint/decision FK, state and deadline. Partial unique unresolved slot per C including pre-case intake, plus unique negative/spent key independent of deleted payloads. |
| Issuance, slot verdict and completion | Unique (C,M) intent, H alias and original verification/provider issue key, subject/contact binding, current state, generation, deadline. Restricted SQL metadata holds channel/handle. Existing numbered attempt reservation unique by scoped submission. Store immutable API verdict for (C,H,S); unique completion and continuation tied to the same M/H and successfulSubmissionRef. |
| Visibility and handoff | Unique (C,sequence) and message membership. Allocate visibility at publication/attachment under conversation row lock. Reuse existing HandoffRecord and case status augmented with deterministic audit identity and case serialization. |

**Lock discipline.** Resolve an untrusted identifier to a candidate scoped session, then re-resolve binding inside the protected operation. Use one outer withChatSession(company,actual address) advisory lock for gateway processing, verification and their reconciliation on the existing dedicated connection. A request paused before lock acquisition must reread current state when it enters. Never reacquire that lock through a nested new transaction. Short admission/negative-retry transactions serialize on C without obtaining the advisory lock afterward inside the transaction. Workers observing work release their scan/claim transaction before acquiring the advisory lock. In write transactions take applicable locks in the fixed order principal/kid, owner/C, case/origin, verification, reservation, receipt/derived records; order multiple same-kind keys consistently. Use existing verification→slot order for expiry sweeps too. Serialize guard/replay claims after scoping, retry deadlock/unique conflicts from the transaction boundary and recheck authorization. Do not hold ordinary row transactions open across model/provider IO. A session advisory lock is mutual exclusion; durable step commits and generation/CAS checks establish recovery after process death.

## Dependency order and phase exits

### 1. Prove the fences on a dark composition

Implement DB constraints and origin lookup first. Populate a scratch database through the exact main schema and synthetic parent-format records **before** applying the new migration. Include proven original creation/contact/channel/inbound/audit evidence for web chat, email, SMS, voice and WhatsApp, queued pending, in-flight and unknown work, mutable owner changes, missing and conflicting evidence. Join by company and original case. Assign only the capability proven for each original channel, quarantine ambiguous rows and their effects; record immutable evidence references. Add mandatory transactional origin on all new case writers. Stop old ingress, drain workers, exclude prior writer generation/roles from DB and connector, catch up writes and assert no unclassified writable rows before enforcement. Rehearse rollback by disabling v1 while fence-aware legacy writers continue. Old binaries must stay fenced and origin rows retained.

Create a real API-origin test case with constrained capabilities through the new scoped adapter. Exercise direct confirm, model proposal/yes, persisted confirmation replay, verified held input, legacy header cross-entry, operator approvals and maintenance. Use read-only booking facts; a verified actor cannot create a proposal/confirmation/approval/operation. Refuse in processInbound before replay and in runTurn before proposal recording. Fence operation preparation, freshness/claim, mutating connector calls and applying provider outcomes. Inject impossible API operations and synthetic “found/confirmed” at lookup and result projection, including stale lease reclaim. Require quarantine with zero effects, charges, positive claims or reference. Independently establish a real legacy booking happy path and one real legacy reconciliation. Prove two principals/subjects cannot resolve each other’s C or private web-chat sessions; prove browser lookup/verify/confirm cannot reach the API case with its internal address or session ID. Run the proof-race protocol below using the real SQL adapter as soon as proof persistence exists. These are release gates before general route/SDK work.

### 2. Commit owner-scoped start, intake and negative recovery

Implement offline fixture provisioning and per-request bearer/subject authentication from the spec. Constant-time keyed digest checks, principal/kid scopes, endpoint/company binding and subject HMAC use distinct key domains from cursor and guard keys. Never treat integration identity as booking proof. Atomically start C with its isolated session and K; same scoped K returns the original 201. Open case, immutable origin and case link together. Disable caseIdFor address-only adoption for API. New service receives the DB session port, legacy code receives DurableChatSessionStore.

Authenticate before scoped content decisions. Reserve M and sole turn, decide full input, write admitted sanitized checkpoint, protected exact-text witness and immutable 202 receipt/work in one commit. Preserve raw-size checks before trim, exclude proof-bearing input from fingerprinting, guard refusals durably. Existing M compares before a new-M busy check. Unequal text conflicts even when sanitization is equal. Competing M gets 409 turn_pending with no key consumption. On absent bodyless retry, lock C and spend negative M before 409 intake_not_committed; a delayed original cannot enter afterward. Worker/retry uses only checked content. Repair from stable inbound, linked case, prompt/held and final reply identities after every fault. Release the slot only on durable final reply/withholding/retirement. Cross-kid reauthorization applies only to the explicitly retried receipt.

### 3. Prove issuance, proof and delayed authority

Persist prepared issuance with bound M, verified target contact, current policy deadline, H and immutable issue key. CAS prepared→contacting before the unique provider call. Record acceptance in a separate durable fixture-provider ledger. On crash, a second process may only look up that original key under a generation fence. Unknown delivery stays issuing; definite nonacceptance or expiry settles with audited withholding; stale completions cannot activate retired intents. One transaction activates verification/handle/held link, then publishes a single stable prompt. Keep implicit and explicit renewal off.

Verify H/S against the current owner, case, address, resource, action, deadline and M. Reserve before provider check, record slot-time verdict with settlement, and on match record outstanding identity completion. Distinguish pre-reservation/no slot, pending, spent unknown, expired during check, mismatched with attempts left, final mismatch and success per the [outcome matrix](conversations-api-sdk.md#challenge-issuance-and-proof-settlement). The completer transaction links the exact channel, inserts deterministic identity_verified, marks identity complete and enqueues the unique (C,M,H) continuation if live. Repair historical audit even if expired without new live authority. Outages return 503 without resubmitting proof. Verify-only may recover a verdict after the admitting kid is revoked. Case-derived model work, reply and both handoff entries must independently obtain the receipt kid’s live read+send and current authorized actor projection. Keep work paused until an explicit same-owner bodyless message retry binds an eligible kid. Recheck before effect/publication.

**Mandatory delayed S1/S2 test.** Open a single owned challenge H for held M, with at least two attempts. Delay original proof POST S1 at a request barrier **before it takes the session lock or commits a reservation**. From another process send empty retry(H,S1): 409 verification_unavailable, no pending hint, slot, provider call or spent S1. Proof retry has no message-style negative tombstone. GET still shows answerable. Construct the permitted fresh S2; release S1 and S2 in the schedules below, using separate requests and the same owned C/H/M. Observe actual commit order through the independent connection. Do not force a second grant by seeding proof tables.

| Ordered outcome while H remains live | Required HTTP and independent evidence |
| --- | --- |
| S2 matches first, delayed S1 arrives afterward; repeat with S1 matching first | Winner returns 200 verified, exactly one counted slot/check. Other fresh POST sees settled H and returns 409 verification_unavailable before reserve/check. Bodyless retry winner returns 200 verified; loser 409. |
| First wrong, second correct; swap which S wins the lock | 200 mismatched then 200 verified, two numbered slots and two provider checks. Before expiry exact retries return each original verdict, including earlier mismatch after success. With both wrong and limit two, the second returns locked. With limit one the first wrong returns locked and the other fresh request returns 409 with zero second check. |
| Both released concurrently | Session lock serializes complete provider-check operations; assert one of the corresponding serial histories above by committed identity/order. Re-run with QPS overlap, restarts after reservation/settlement and duplicates of both exact retries. A pending/unknown slot produces only the approved pending/unknown result and consumes its attempt; reread remaining capacity, status and deadline before a later reservation. |

For each schedule query exact counters, submissionRef, effective limits, public verdicts, H/M and held-link FKs, provider calls **by key**, grant/link, success audit, continuation, published prompt/final reply and zero booking mutations. Exactly one of each success fact when matched, zero on the two-wrong path. Bodyless retries spend zero slots and invoke no provider. Later expiry/ownership loss yields the specified denial. The spec permits fresh S2 while H is still answerable, and only a committed slot spends S1. That distinction determines the delayed-S1 outcome. If a required normal-entry history cannot be mapped to the approved state matrix, record the smallest failing interleaving and seek a spec decision before implementing that behavior.

### 4. Implement authorized reads, handoff, cleanup and HTTP

Project model input field by field from live authorized evidence with the active revision, including the duplicate case.request.summary, held inbound, handoff summary/next step and allowed facts. Never pass raw case/proposal/handoff objects. Bind pagination to owner tuple, C, page size, first committed visibility watermark, last scanned sequence and 15-minute expiry. Seek in SQL beyond the existing 200-row snapshot cap, exclude unknown outbound provenance, and recheck policy/permission before final disclosure. On outage discard partial output. Serialize explicit and text-triggered handoff against the same case. Commit requested row, deterministic handoff_started and queue-visible awaiting_operator together; on refusal do not change case status or claim transfer. Terminal handoff on open case stays terminal.

At 24h, under session/row fencing, stop recovery, preserve spent identities and remove witnesses, API GuardInboxCheckpoint including fields/deliveryFacts and work payloads. Preserve required audit. At 30d retire C, invalidate cursors/aliases and outstanding work, retain start tombstones and historical origin. Test cleanup racing two processes and late responses.

Mount all eight operations under /v1/conversations in ordinary compiled Nest only with the explicit fixture flag. Implement exactly the [wire contract](conversations-api-sdk.md#wire-contract), including DTO property allowlists, credential/subject headers, K/M/H/S syntax, no-store and request ID. HTTP parsing order is transport byte cap, credential, route scope, subject/path syntax, rate limit, ownership, bodyless/media/JSON/query/shape and domain verdict. Scoped failures require audit. A bodyless route rejects any bytes. Preserve legacy callback raw-body handling. Implement application/errors without exposing internal IDs, proof, raw content, credentials, upstream traces or cursor values. Polling, verification and handoff are the entire preview.

### 5. Ship the contract and external consumer fixture

Create `packages/conversations/openapi/v1.yaml` (OpenAPI 3.1.0, info.version 0.1.0) with security headers, strict requests, scoped error/status matrix, response headers and stable operationIds. Export fetch-based ConversationsClient, typed ConversationsError and declarations in `@teekirol/conversations@0.1.0` for Node 22+; closed request schemas, unknown optional response fields tolerated. One method per operation. AbortSignal and network/unknown-commit errors are distinguishable. Reject credential redirects, keep subject immutable, never auto-retry a POST or save code/text. Ship the quickstart binary, README, contract, ESM exports and declarations without workspace/runtime dependencies. Pack and inspect actual contents.

Implement the CLI’s durable 0600 state file, fsync/atomic rename, retained K before start and M/H/S before sends. Recover dropped start via K, uncertain send/proof with empty retries, negative recovery only via fresh input/ID. Honor --state/--resume and the specified 0/1/2/75 exits, including timeout and changed origin. No publishing step. Fixture-only provisioning, simulator ledgers, effective tenant settings and a staffed synthetic queue are enough for local proof. External release still depends on partner identity mapping, secrets/TLS, actual identity provider reconciliation, read-only booking integration, approved model/data policy, operational retention and staffed operator access as listed in the spec.

## Acceptance entry points and independent oracles

Add a fixture-only compiled runner `tests/acceptance/conversations/run.mjs`, proposed root script `test:conversations`, with named groups below. Run real HTTP through two compiled API processes, fixture provider, actual operator entry point and maintenance worker. Keep deterministic crash/barrier controls in the fixture harness, inaccessible by public request headers. Use a separate DB connection and independent provider, model-input and booking fixture ledgers for assertions. For impossible historic states only, arrange synthetic rows/results before exercising the real entry point. Compare scoped before/after counts per identifier. The CLI must exit nonzero on failed, missing or skipped mandatory observations.

| Group name | Inputs and acceptance evidence |
| --- | --- |
| origin-cutover | Populate parent migrations, classify positive and ambiguous origins, disable/drain old writer including stale lease, enforce new writers, roll back fixture exposure, replay queued workloads. Compare historical record counts, capabilities, prior legitimate operations and DB permissions. |
| booking-fence | Drive API-origin model/text/direct/held/legacy-cross-entry/operator/recovery paths, lookup-only synthetic found and late projection. Zero new proposals, confirmations, executable approvals, operations, dispatch, writes or charges. Quarantine impossible rows. Legacy confirmed change, matching independent provider reference and exactly one charge after restart. |
| scope-and-bootstrap | Run missing mode, flag off, enabled with missing config and valid fixture. Two tenants/endpoints, two principals in one company, duplicate K/M/S across subjects, rotated/revoked/expired kids and partial scopes. Try guessed private session IDs both directions. Verify stable owned results, generic denials and no foreign SQL/audit effects. |
| intake-crashes | Equal/different K/M races, pretrim length, equal-redaction/unequal-text conflict, proof-in-text and refusal audit; race missing retry with delayed original, checkpoint rollback, post-commit response loss, partial attach, lost final reply. Inspect decision/checkpoint/receipt/message identities and timestamps across restart. |
| single-turn | Concurrent distinct messages before drain and during held proof. Observe one 202 and one audited 409 turn_pending, no losing M rows. After interrupted proof resume twice, one final reply, winner released once, losing ID available for fresh input. |
| issue-and-proof | Crash before/after contacting claim, provider acceptance before activation, unresolved lookup, definitive rejection, expiry and late response. Count original issue key and provider calls. Test no-slot, pending, matched, unknown, challenge tightening, mismatch/final lock, expiry at entry/during provider check and retry after deadline, stale H, wrong tuple and refusal to renew. Compare HTTP State with SQL before/after restart. |
| proof-race | Run the delayed S1/S2 matrix above with both orders and concurrent arrival. Collect per-slot provider counts and persisted outcomes independently of the API. |
| success-audit-and-authority | Kill after matched settlement, during link/audit and after commit before HTTP. Repeat exact retry twice. Require single identity_verified and one continuation. Revoke admitter; verify-only settles without model, final reply or transfer, read+send receipt retry authorizes exactly one continuation. Revoke before handoff/route publication. |
| projection-and-pages | Seed 237+ eligible tied timestamps plus foreign/unknown provenance, concurrent insert and late attach. Walk 37 at a time against SQL membership/watermark, reject tampered/expired/crossed cursors and wrong limit. Check all stored-field sentinels, tightened policy before first/held/recovered model input, revision/permission changes mid-page and separate projection outage. No partial disclosure or model leak. |
| handoff-queue | Race text and explicit requests, verify one requested row/audit/queue transition. Restart and claim through real operator queue, observe accepted/in-progress and terminal status. Inject refusal and transactional fault, repeat text/explicit on still-open terminal case, empty/locked/foreign cases. Compare results to durable rows, no misleading copy. |
| retention | Race cleanup with retry/send, inspect actual witness/checkpoint deletion, spent identities, retained decisions and origin; day-30 stale GET/cursor return 404 and spent K cannot recreate C. |
| parser-and-contract | Raw HTTP including chunked boundary at 65,536/65,537 bytes, malformed JSON, wrong media, nonempty GET/retry, invalid query/UUID, missing/duplicate credentials, insufficient scopes, foreign case and scoped audit outage. Validate exact status, error/request ID, headers, zero leakage to logs and decision trail. Lint OpenAPI 3.1 and validate actual positive/negative fixtures for all eight routes, response headers, limits, scopes, bodyless operations and SDK method/field parity. |
| offline-consumer | Real tarball install, strict TypeScript consumer and Node ESM import outside workspace. Drop start/send/proof responses, force timeout, resume saved phase and K/M/H/S, test fresh-input exits and negative tombstone, inspect request bodies and fixture ledgers. Assert stdout, stderr and state file exclude secrets and proof. |

## Reproducible command gates

Existing CI runs `pnpm verify` (build/typecheck/tests/acceptance). The CI additions below are proposed commands to deliver with their owning phase. No acceptance results are claimed by this plan. Use fresh synthetic DBs and fixture directories per run; a shared Turbo cache hit alone is insufficient evidence for crash or PostgreSQL gates. [Root scripts](../package.json), [DB harness](../packages/db/scripts/verify-postgres.sh), [Pilot](../tests/acceptance/pilot/README.md), [Team](../tests/acceptance/team/README.md), [Coach](../tests/acceptance/coach/README.md).

In a clean CI job, provision Node 22, pnpm 10.12.1, Python 3.12, Docker with local PostgreSQL 16 and preinstalled external TypeScript tooling. Reserve a free loopback port and unique Compose project for the job. The following uses 15482 on an exclusive runner. Mount the approved frozen synthetic Coach calibration corpus read-only outside the repository. An unavailable corpus is a named regression prerequisite, never a passing Coach result.

```sh
set -eu
export COMPOSE_PROJECT_NAME="conversations_ci_$$" POSTGRES_PORT=15482
docker compose up -d --wait postgres
for db in conv_pilot conv_team conv_coach conv_api; do
  docker compose exec -T postgres createdb -U kingfisher "$db"
done
db_url() { echo "postgresql://kingfisher:kingfisher@127.0.0.1:$POSTGRES_PORT/$1?schema=public"; }
export DATABASE_URL="$(db_url conv_api)"
pnpm install --frozen-lockfile
pnpm db:generate
python3.12 -m venv apps/ai-service/.venv
apps/ai-service/.venv/bin/pip install -r apps/ai-service/requirements.txt
export PILOT_PYTHON="$PWD/apps/ai-service/.venv/bin/python"
export TEAM_PYTHON="$PILOT_PYTHON" COACH_PYTHON="$PILOT_PYTHON"
pnpm verify
pnpm --filter @teekirol/db verify:postgres
for db in conv_pilot conv_team conv_coach conv_api; do
  DATABASE_URL="$(db_url "$db")" pnpm --filter @teekirol/db db:migrate:deploy
done
DATABASE_URL="$(db_url conv_pilot)" pnpm test:pilot
DATABASE_URL="$(db_url conv_team)" pnpm test:team
: "${COACH_CALIBRATION_DIR:?mount the approved frozen synthetic corpus}"
COACH_RUN_PILOT=1 COACH_DATABASE_URL="$(db_url conv_coach)" DATABASE_URL="$(db_url conv_coach)" pnpm test:coach
```

Extend DB verification without replacing the populated workflow/legacy record tests it already runs. Add `tests/acceptance/conversations/rehearse-cutover.sh` to stage *all* parent migrations (use the pinned Git tree), seed every origin/queued-operation case, apply candidate migrations, exercise the cutover/rollback barrier and inspect SQL. Have it allocate its own disposable loopback DB, refuse production URLs and rerun safely. Implement all named groups; the full runner should invoke the cutover and offline helpers too. New phase commands:

```sh
bash tests/acceptance/conversations/rehearse-cutover.sh
pnpm test:conversations --group booking-fence
pnpm test:conversations --group scope-and-bootstrap
pnpm test:conversations --group proof-race
pnpm test:conversations --group parser-and-contract
pnpm test:conversations
```

Use `pnpm --filter @teekirol/api test`, `pnpm --filter @teekirol/integrations test`, `pnpm --filter @teekirol/guardrails test` and `pnpm --filter @teekirol/workflow-engine test` after their respective edits, after building dependencies. Keep the web-chat Remix, inbound recovery, verification reservation, Guardrails projection/dispatch, ownership/handoff, execution and migration regression suites in root/DB CI. Build the SDK and pack it locally. Define the following external-smoke interface in `tests/acceptance/conversations/offline-consumer.sh`:

```sh
pack_dir="$(mktemp -d)"
pnpm --filter @teekirol/conversations build
(cd packages/conversations && npm pack --pack-destination "$pack_dir")
bash tests/acceptance/conversations/offline-consumer.sh "$pack_dir/teekirol-conversations-0.1.0.tgz"
```

The helper launches the loopback fixture and consumer in an isolated network environment permitting only loopback (or equivalent enforced egress denial). Put the PostgreSQL/fixture endpoints reachable **inside** that environment, plus Node 22, npm and standalone tsc. Inside a fresh temporary project external to the repository, remove NODE_PATH, verify no parent node_modules, initialize an empty npm cache and run the following core commands. The helper writes consumer.mts importing the public types and using the eight public methods, supplies fixture-only environment and protected stdin, and runs the restart/failure matrix. Verify the tar list contains built JS, declarations, CLI, README, contract and no workspace specifiers or secrets. CI artifacts point to the tested tarball digest and exact implementation SHA.

```sh
npm init -y
export npm_config_cache="$(mktemp -d)" npm_config_offline=true
npm install --offline --no-audit --no-fund "$ABSOLUTE_TARBALL"
tsc --strict --module NodeNext --moduleResolution NodeNext --target ES2022 --noEmit consumer.mts
node --input-type=module -e "import { ConversationsClient } from '@teekirol/conversations'; if (typeof ConversationsClient !== 'function') process.exit(1)"
./node_modules/.bin/teekirol-conversations-quickstart --state ./attempt.json
# In the response-loss scenario, capture the expected exit 75 before invoking resume.
./node_modules/.bin/teekirol-conversations-quickstart --resume ./attempt.json
```

**Exit to review.** Record commands, exact implementation head, tool/model verification, migration inventory/quarantine counts, per-schedule DB and fixture-effect deltas, parser/contract results, offline evidence and legacy pilot booking reference comparison. Strip identifiers traceable to people or credentials. Scope decisions in the approved preview suffice for these phases, including S1/S2. Escalate a demonstrated missing provenance path, ambiguous proof history, or proposed change to public recovery behavior with its failing synthetic case before proceeding across that gate. Any reduced release needs fresh owner approval.
