# Acceptance suite (assignment Q)

Black-box acceptance scenarios, reproducible local execution, and the
measurement rules for [issue #1](https://github.com/f1shyfang/teekirol/issues/1).

This directory is the whole deliverable for assignment Q. It does not modify
`apps/*` or `packages/*`; the cross-service suite follows the interfaces that
assignment J wires.

## What is real in this directory

| Thing | Status |
| --- | --- |
| 34 black-box scenarios across the six launch gates | Defined, each with expected evidence |
| 12 measurement and counting rules | Executable now, passing, no dependencies |
| Synthetic case ledger fixture | Test data only, not evidence |
| Provider, sandbox, and end-to-end acceptance | **Not run. No gate is verified.** |

Nothing here is provider evidence. `RESULTS.md` therefore reports `0 of 6 launch
gates verified`. The report generator is written to fail closed: a gate only
turns `verified` when it has behavioural scenarios and every one of them carries
recorded evidence, evidence records with a missing actor, timestamp, or reference
are ignored, and any scenario expecting `provider_log` or `backend_sandbox`
evidence additionally requires provider-backed evidence. A gate with no
behavioural scenarios stays pending.

## Run it

Requirements: Node 22 or newer. No install step, no PostgreSQL, no Redis, no
credentials, no network.

```sh
node tests/acceptance/run.mjs                    # suite result and gate table
node --test tests/acceptance                     # raw Node test runner
node tests/acceptance/run.mjs --markdown > tests/acceptance/RESULTS.md
node tests/acceptance/run.mjs --markdown --generated-at 2026-01-01T00:00:00.000Z \
  | diff - tests/acceptance/RESULTS.md            # reproducibility check
```

The runner exits non-zero if any local test fails, if no test is discovered, or
if it is given an unknown flag. It never marks a gate verified. Regenerating
`RESULTS.md` rewrites the `Generated ...` line with the current timestamp and
Node version; pin it with `--generated-at` when diffing.

The suite is wired into the root verification workflow: `pnpm test` runs the package test
tasks and then `pnpm test:acceptance`, which is `node tests/acceptance/run.mjs --quiet`.
`pnpm verify` runs build, typecheck, and test. Wiring it in still needs no install step,
database, credentials, or network.

## Layout

```
tests/acceptance/
  run.mjs                    reproducible entry point
  RESULTS.md                 generated results table mapped to the six gates
  lib/scenarios.mjs          gates, channels, workflows, scenario catalogue
  lib/measurement.mjs        verified resolution measurement over a case ledger
  lib/report.mjs             fail-closed gate rollup and markdown report
  fixtures/ledger-synthetic.json   synthetic ledger, labelled non-evidence
  measurement.test.mjs       counting rules, executable today
  scenarios.test.mjs         catalogue integrity and evidence honesty
```

## The six launch gates

Gate identifiers match the checklist in issue #1, in order:

1. `LG1` one response on each of the five channels, including a call to a
   provisioned Australian local number
2. `LG2` verified channel switch mid-request, and denial for a second person on
   a shared phone or inbox
3. `LG3` every initial workflow end to end against a backend sandbox, with a
   successful and a blocked or failed outcome
4. `LG4` approval above threshold, no payment instruction before an authorized
   approval
5. `LG5` duplicate messages, concurrent confirmations, and a timeout after a
   successful write produce at most one customer-visible change
6. `LG6` operator handoff carries the history and the uncertain transaction

`lib/scenarios.mjs` is the single source of truth. Each scenario records
channels, workflows, preconditions, steps, the evidence an assessor has to
inspect, and the dependencies blocking it. Scenario `kind` says what it needs:

- `measurement` — runs here today on synthetic data
- `integration` — needs the repo services (case store, policy, execution,
  connectors, operator routes) running locally
- `sandbox` — needs a third-party backend sandbox (booking, refunds, card issuer)
- `provider` — needs a messaging or telephony provider and the Australian number

## Measurement rules

`lib/measurement.mjs` is the executable definition of the reporting rules in
issue #1, and the counting rules the eventual PostgreSQL query must reproduce.

- The denominator is every in-scope request, including failures, handoffs,
  pending operations, and open requests.
- A request counts as resolved only when the case outcome is confirmed, the
  backend operation is confirmed, there is a verified timestamp, and that
  timestamp is not earlier than first contact. A submitted refund awaiting
  settlement, an attempted action, or a help article never counts.
- A transfer on its own is not a resolution. A case handed off and then completed
  with a confirmed outcome counts as resolved and is still reported as a handoff.
- Pending or unknown operations are excluded from resolved counts. A record that
  claims a confirmed outcome next to a non-confirmed operation is reported as
  inconsistent evidence instead of being rounded up.
- One row per case: a request resumed on a second channel counts once and is
  attributed to the channel that started it, so multi-channel continuity cannot
  inflate or split the rate. The report counts multi-channel cases so that
  attribution is visible.
- Out-of-scope records are counted separately and never enter the rate.
- Duplicate case ids, unknown channels, and unknown workflows are rejected
  instead of silently skewing a breakdown.
- One report covers one company. A ledger mixing companies is rejected rather
  than aggregated.
- Also reported: time to resolution (mean, true median, and nearest-rank p90 over
  resolved cases), repeat contact for the same issue, handoff reasons, duplicate
  writes, and unauthorized actions.

### Ledger contract this depends on

When the case and operation stores land, they have to expose one row per case
with the fields consumed by `validateRecord`: `caseId`, `companyId`, `workflow`,
`originChannel`, `channelsTouched`, `firstContactAt`, `inScope`, `outcome`,
`verifiedAt`, `operation.status`, `operation.externalRef`, `handoffReason`,
`repeatContacts`, `duplicateWrites`, `unauthorizedAttempts`. The same fixtures
must keep passing when that query replaces the synthetic ledger. B owns the
schema and J owns the query wiring; this file defines only the semantics.

## Pending sandbox and provider gates

Each of these needs an owner decision or credentials before its scenario can
produce evidence. They stay pending until that evidence exists:

| Dependency | Blocks | Owner |
| --- | --- | --- |
| Australian local number provisioned on a telephony provider | `LG1-VOICE-01`, voice half of `LG1-CONSENT-01` | pilot owner, H-voice |
| Telephony, SMS, WhatsApp, and email provider credentials | all channel scenarios | pilot owner, H |
| Booking sandbox | `LG3-BOOKING-*`, `LG5-CONCURRENT-01`, `LG5-TIMEOUT-01` | pilot owner, G-booking |
| Refund processor sandbox and configured approval threshold | `LG3-REFUND-*`, `LG4-*`, `LG5-UNKNOWN-01` | pilot owner, G-refund, D |
| Card issuer sandbox and approved delivery address | `LG3-CARD-*` | pilot owner, G-card |
| Verification rules and the verification sandbox | `LG2-*`, `LG3-IDENTITY-*` | pilot owner, C |
| Operator authentication and the operator queue | `LG6-*`, `LG4-APPROVAL-02` | D, I |
| PostgreSQL, Redis, and the composition root running locally | every `integration` scenario | B, J |

`RESULTS.md` lists the exact scenarios behind each row.

## When a dependency lands

1. Run the scenario by hand or in the new suite and collect the evidence named
   in its `expectedEvidence` entries.
2. Only then add an evidence record for it. Keep the provider/sandbox reference
   in the record; `providerBacked` must be true for `sandbox` and `provider`
   scenarios.
3. Regenerate `RESULTS.md` with the command above.

Do not mark a scenario passed from a fixture, a fake, or a locally simulated
transport. If a provider cannot produce the evidence, the scenario stays pending
and the gate stays pending.

## Known limits of the measurement

- The ledger cannot tell that one request was split across two case ids. One case
  per request is a case-store guarantee (B), not something the query can repair.
- Channel breakdown uses the originating channel, so a channel that joined a
  request later does not get credit for the resolution. `multiChannelCases`
  reports how often that happens.
- The measurement scenarios borrow the closest gate for grouping. They are
  specification tests and can never move a gate out of `pending`.
- No scenario consumes a report produced from PostgreSQL yet; the query belongs
  with B and J, and this file defines only the semantics it must satisfy.

## Cross-service follow-up

The scenarios already name the evidence each owner should produce, so they can
be consumed as written once J lands the slices. The remaining Q work is to add
the transport-backed harness under this directory, run the scenarios against the
API, AI service, and sandboxes through their normal entry points, and publish
the evidence table. That work needs the interfaces from A to F first; it is
deliberately not simulated here.
