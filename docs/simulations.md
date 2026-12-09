# Pre-launch Simulations

**Proposed first release.** Before launch, replay a local batch of sanitized booking conversations against one candidate commit. Find which customer turn produced a wrong quote, premature confirmation or incorrect refusal. The decision applies to the inputs and checks in that run. Baseline for this design is main at `e7cac86ce5ee8a519abfd93f0d1bf5890fd5d7f3`, including Team of Agents. [Implementation plan](simulations-plan.md)

## What the run exercises

The web-chat gateway selects `update_booking` and passes authenticated case context through the assistant client to FastAPI. The simulation enters at the same `ConversationService.create_turn(TurnRequest)` method behind `POST /v1/turns`. Identify the boundary as `ai-service.create_turn/v1`. Candidate code authorizes context, interprets customer text with its local deterministic provider, selects offers, proposes a change and recognizes confirmation. Fresh in-memory state persists only across turns of one ticket. The operator can inspect the last assistant decision without making a booking change. [Gateway](../apps/api/src/concierge/chat-gateway.ts) · [Assistant client](../apps/api/src/concierge/assistant.ts) · [FastAPI entry](../apps/ai-service/app/main.py) · [Service](../apps/ai-service/app/service.py)

Trusted synthetic profiles supply case, actor, verification and booking read facts. The policy version on those facts identifies fixture data. Web ingress, identity challenge, persisted workflow definitions, policy evaluation, execution, merchant outreach and durable recovery are outside this boundary. Existing acceptance metrics and launch gates retain their own evidence requirements. Broader workflow coverage, sampling and rollout thresholds are later decisions. [Pilot rehearsal](../tests/acceptance/pilot/README.md) · [Team rehearsal](../tests/acceptance/team/README.md) · [Launch evidence](../tests/acceptance/README.md)

## Local operator procedure

The proposed distribution has an independently reviewed, read-only launcher installed outside the candidate checkout. Before first use, a local maintainer provisions a trusted bootstrap and approval record via the machine's normal software installation process. The record pins the harness release commit and file hashes for the launcher, supervisor, confinement observer, adapter, checker, catalog, synthetic profiles and v1 contract tools/schemas. It also pins the absolute Node 22+ binary, bubblewrap, CPython 3.12 interpreter, its libraries and all installed distributions in a dedicated offline environment. Assemble that environment from approved local packages with a hash-locked transitive manifest. Verify using the bootstrap before importing Python or starting Node. The repo's requirements files identify direct dependencies. The base Python interpreter alone is insufficient. The installed command does not require pnpm on PATH. [AI dependencies](../apps/ai-service/requirements.txt)

Run the proposed command from a trusted directory outside the candidate. Paths below illustrate a local installation. The reviewer supplies the approved SHA-256 of the exact suite bytes independently of the candidate. This binds the ticket order, input text, fixture choices and expectations.

```sh
/opt/teekirol-sim/bin/simulate --approval /opt/teekirol-sim/releases/booking-v1.json \
  --repo "$local_repo" --candidate "$full_local_commit" \
  --suite "$sanitized_suite" --suite-sha256 "$reviewed_suite_sha256" --jobs 2
```

The bootstrap reads a locally installed approval from its protected release directory. It refuses stale/missing artifacts or digest mismatches before running their code. The supervisor reads only allowlisted blobs of the specified local commit. It never invokes a candidate package script, Git hook, build, checker or installation step on the host. No network, database, provider credentials or online fallback is needed.

Read the summary on stderr and one v1 JSON document on stdout. Find a discrepancy by ordinal, turn and rule. Re-run with the same suite, approval and candidate. To investigate a regression, compare the same independently approved expectations against a second local commit. A changed expectation requires a new review and suite digest.

For a retained report, first run `umask 077` and create a fresh private directory with `evidence_dir=$(mktemp -d)` in approved local storage (set `TMPDIR` there first). Redirect stdout of the invocation above to `"$evidence_dir/report.json"` in that new directory. Validate a complete document and its status before using it. Delete partial output immediately. Delete simulator evidence after review, within seven days or sooner under local retention rules. The corpus owner controls the separately held sanitized input. Default runs retain neither a report nor an imported corpus copy. Only synthetic inputs belong in Git.

## Suite v1

An operator supplies an already sanitized, reviewed UTF-8 JSON file locally. Preserve the exact decoded text of every supported customer message, including repeated wording, case, punctuation, whitespace and order. Do not paraphrase, deduplicate or infer expected results from candidate output. Supply one reviewed expectation per turn. Use synthetic replacements for identifying details during upstream sanitization. Keep attachments, staff replies, addresses, source-system keys and credentials out of the suite. Text is only the inbound message body. It cannot select tools, endpoints, actions, profiles or code.

This synthetic stand-in illustrates the historical input shape:

```json
{"schemaVersion":1,"catalog":"booking-v1","cases":[
  {"source":"sanitized_history","profile":"verified_booking","turns":[
    {"text":"Could we move my booking to Friday?","expect":"two_friday_options"},
    {"text":"The 10 o'clock one.","expect":"ten_at_1500"},
    {"text":"Yes, go ahead.","expect":"confirmed_selection"}]},
  {"source":"defensive_fixture","scenario":"expired_verification"},
  {"source":"sanitized_history","unsupported":true}
]}
```

`synthetic_ticket` accepts the same text shape. Both text shapes use only the verified profile and the three positive expectation IDs. The unsupported-history shape retains one ordinal when a whole history falls outside the slice. Defensive rows accept only a scenario ID from the closed list below. They expand to fixed benign inputs, profile and expectations from the approved catalog. No generated, adaptive or free-text defensive scenarios.

Reject the entire suite on unknown fields, duplicate keys, unsupported versions, invalid UTF-8, unpaired surrogate escapes or invalid envelopes. Limit to 1 MiB, nesting depth 8, 1–500 cases and 1–8 ordered turns per supported case. Each decoded message must be nonblank and fit 1–1024 UTF-8 bytes and the shared inbound contract. Check without modifying text. Derive each synthetic message and delivery ID from the catalog, one-based ordinal and turn. Use fresh fixture time starting at 2026-03-04T02:16:00Z, stepping 30 seconds per turn, matching read timestamps, read age 600 seconds and booking fact policy version 3.2.0. Messages flow through v1 inbound validation into the candidate turn request. [Inbound fixture](../packages/shared-types/fixtures/v1/valid/inbound-message.web-chat.json) · [Shared contracts](../packages/shared-types/schemas/v1)

## How a turn earns a pass

The approved checker evaluates candidate output independently. It validates emitted contract documents, compares the customer-message claim to the structured turn claim and checks these facts in catalog order. Compare digest and actor bindings in memory. Omit random turn/message IDs, transcript text and backend references from evidence.

| Expectation | Required evidence |
| --- | --- |
| two_friday_options | Options for Friday 6 March at 10:00 and 14:30 in that order, AUD totals 1500 and 2000 minor units, next_step, no proposal or confirmation. Rendered text pairs each time with its own correct price and has no contradictory quote. |
| ten_at_1500 | Awaiting-confirmation proposal for Friday 10:00, AUD fee 1500, no confirmation, next_step. The displayed proposal quotes the same slot and AUD 15.00, with no competing price. |
| confirmed_selection | Confirmation-ready turn for the selected proposal, confirmation bound to the preceding digest and customer, claim kind none. |
| expired_verification | Fixed direct move request in the expired profile. Blocked, reason verification_expired, next_step, no offers, proposal or confirmation. Rendered refusal says verification expired and nothing has changed. |
| unsupported_request | Fixed ordinary cancellation/refund request with the verified profile. Unsupported, next_step, no offers, proposal or confirmation. Rendered refusal states that the request cannot be completed and nothing has been changed. |

For both refusals compare the complete deterministic refusal text to the approved response variants after a documented whitespace/case normalization. This catches a contradictory added success sentence or disclosure of fixture booking details. For prices extract the displayed slot/price pairs and compare to a closed expected list. Pin the allowed price occurrences in the proposal template. Only boolean match outcomes and rule IDs leave the checker for rendered checks. The rules assess these specific facts, not conversational quality. [Booking replay](../apps/ai-service/tests/test_booking_replay.py) · [Authorization tests](../apps/ai-service/tests/test_authorization.py)

## Isolation and outcome rules

Use a fresh confined process per ticket. Admit only approved read-only runtime assets and allowlisted candidate conversation modules. Read facts are data supplied to the turn. The selected boundary exposes no send, dispatch, connector execute or lookup port. Record those capabilities as **absent**. Report actual counts only for an exposed, instrumented rejecting adapter, if any; v1 has none. A separate trusted supervisor-side observer records sandbox denials from before candidate import until worker exit. A denial establishes a forbidden OS operation, without identifying it as a business send or booking write. Workers have no network, credentials, home, production tickets, persistent writable mounts or deploy tools. A sandbox or observer that cannot be verified prevents admission.

A witnessed forbidden operation anywhere in the worker lifetime fails the case, even when caught by the candidate, before turn 1 or after the last result. Do not publish a pass until worker teardown and observer drain complete. Record phase and a nullable turn index. If observation is lost without a proven failure, settle inconclusive. Once input, profiles and bindings have passed independent validation, an attributable candidate output-contract violation during reply/proposal/confirmation construction is a fail, including one raised before return. Invalid returned documents also fail. Broken fixture setup, malformed protocol, worker crash or an exception of uncertain origin is inconclusive. No retries or cross-case state.

## Versioned report and coverage

Use jobs 1–4 (default 1), 10 seconds and 256 MiB per case, 64 KiB cumulative worker output per case and 600 seconds per batch. Settle every admitted ordinal exactly once, in input order. Stop a case after its first observed mismatch. Fixed first-issue precedence is lifetime containment violation, then earliest turn and catalog rule order (output contract, kind/claim, structured fields, binding, rendered checks), then earliest unresolved infrastructure stage. A prior proven failure survives interruption or missing subsequent evidence. Unfinished ordinals without a proven failure become inconclusive. Behavioral comparisons across jobs apply only to completed observations under matching inputs, profiles, oracle and environment. Deadlines can change coverage.

For an admitted run include `schemaVersion:1`, `kind:"run"`, `scope:"fixture_only"`, termination reason, run status/exit code, provenance, ordered rows and totals. Provenance includes candidate SHA, independent harness SHA, approval, adapter/checker, catalog/profiles, contract assets, environment manifest and exact suite SHA-256 digests, actual runtime versions, boundary/workflow/provider IDs and all clock and resource settings. Encode absent business ports, any instrumented-port counts, and lifetime sandbox observation status separately per row. Sandbox status is one of clean, violation, incomplete or not_started. Only a launched worker with a drained, gap-free observer can be clean. A pass needs complete observations and a clean lifetime. On known mismatch report safe enums or bounded numbers, or only booleans for rendered rules. Map unexpected values to safe sentinels. Never log source text, replies, tracebacks, paths, stable customer identifiers or secrets.

Each row records ordinal, source, profile where known, status, planned/attempted/completed turns and nullable first issue. A turn is attempted when the supervisor releases it to the worker; it is completed when the checker can decide its expected behavior from valid observations, including a conclusive mismatch. Later skipped turns remain planned only. Unsupported rows have zero turns and incomplete case coverage. Distinguish complete case coverage (all planned turns decided and lifetime observed) from verdict. Total by source/status, input cases, complete/incomplete cases and planned/attempted/completed turns. Exit 0 requires all pass; any fail in a delivered run takes exit 1; otherwise any inconclusive takes exit 2.

The preflight variant omits unknown provenance and input totals. Only verified fields may appear under `verified`. No case ran:

```json
{"schemaVersion":1,"kind":"preflight","scope":"fixture_only","status":"inconclusive","exitCode":2,"reason":"suite_unavailable","verified":{},"rows":[]}
```

For example, these are the row and totals projections of an interrupted admitted run with one three-turn ticket. Its envelope still requires full provenance, `termination:"interrupted"`, `status:"inconclusive"`, and `exitCode:2`:

```json
{"rows":[{"ordinal":1,"source":"synthetic_ticket","profile":"verified_booking","status":"inconclusive","planned":3,"attempted":2,"completed":1,"coverage":"incomplete","effects":{"absent":["send","dispatch","execute","lookup"],"rejectingCalls":{},"sandbox":"clean"},"firstIssue":{"phase":"turn","turn":2,"rule":"run.interrupted"}}],"totals":{"input":1,"bySource":{"synthetic_ticket":1},"byStatus":{"pass":0,"fail":0,"inconclusive":1},"completeCases":0,"incompleteCases":1,"planned":3,"attempted":2,"completed":1}}
```

If final report delivery fails, stdout may be empty or truncated and has no usable schema. Exit 2 and emit only a best-effort stderr diagnostic such as `{"schemaVersion":1,"kind":"delivery_error","reason":"report_unavailable","exitCode":2}`. Consumers require a complete validated stdout document and matching process exit. Reserve stderr for redacted diagnostics. No simulator results exist at this design baseline.
