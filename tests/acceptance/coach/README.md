# Coach rehearsal and calibration harness

`pnpm test:coach` runs the approved rehearsal for the Coach agent and Topics analytics: the
pure reducers against the frozen calibration corpus and the fixture facts the plan fixes, plus a
disposable loopback PostgreSQL and a read-only booking-fixture digest. It emits a report as
compact JSON and Markdown outside the repository.

The suite does not implement the feature. It executes what the in-flight storage, domain,
worker and HTTP work exposes, and it records every requirement it cannot yet observe as a
`PENDING` check — `PASS`, `FAIL` and `PENDING` are the only outcomes, and any failure or pending
check makes the run exit non-zero. A pending check is never a passing assertion.

The report is the result of the run: it carries every check with its expectation, its
observation and the case ids behind it, the metrics with the denominator each was computed
over, and the thresholds they were compared against. Nothing in this file is a measurement, so
nothing here goes stale when the gate moves; the numbers belong to the report written beside
the run.

## Run it

```sh
# always available: the domain scenarios over the repository’s TypeScript sources
node tests/acceptance/coach/run-coach.mjs

# with a disposable database (a local server or a container of your own)
docker run --rm -d --name coach-harness-pg -p 127.0.0.1:15432:5432 \
  -e POSTGRES_USER=coach -e POSTGRES_PASSWORD=coach -e POSTGRES_DB=coach postgres:16-alpine
export COACH_DATABASE_URL='postgresql://coach:coach@127.0.0.1:15432/coach?schema=public'
node tests/acceptance/coach/run-coach.mjs

# calibrated against the frozen corpus (a read-only copy outside the working tree)
export COACH_CALIBRATION_DIR=/path/to/read-only/coach-calibration-frozen

# with the booking-fixture ledger the supported process already wrote
export COACH_SIMULATOR_LEDGER=/path/to/retained/pilot-fixture-directory

# or let this run drive the pilot first (needs the API/web builds and a Python environment)
export COACH_RUN_PILOT=1 COACH_PYTHON=/path/to/venv/bin/python
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `COACH_CALIBRATION_DIR` | read-only directory holding `input.json` and `adjudicated.json` | none: the calibration checks are pending until it is set |
| `COACH_DATABASE_URL` | disposable loopback PostgreSQL; falls back to `DATABASE_URL` | none, so the database checks are pending |
| `COACH_SIMULATOR_LEDGER` | a `booking-fixture.json`, or a fixture directory that holds one | none, so the simulator check is pending |
| `COACH_RUN_PILOT` | `1` runs `tests/acceptance/pilot/run-pilot.mjs` to create the ledger | off |
| `COACH_PYTHON` | interpreter for the AI service when the pilot runs | `apps/ai-service/.venv/bin/python` |
| `COACH_REPORT_DIR` | where the report is written; must be outside the repository | `~/.cache/teekirol-coach/<timestamp>` |
| `COACH_DROP_SCHEMA` | `1` drops the run’s schema after the checks, leaving the database as it was | off, so the migrated schema stays inspectable |

The external inputs are named, never guessed: the corpus, the database and the ledger are all
paths or URLs this run is told about, the way the pilot and team runners take
`CONCIERGE_FIXTURE_DIR` and `DATABASE_URL`. There is no workstation path in the default
configuration, and a corpus path inside the repository is refused.

Flags: `--sections=calibration,qa,trends,reviews,shadow,scope` runs a subset (the report names
what ran), `--quiet` prints only failures, pending checks and the summary.

The TypeScript sources are executed with the repository’s own `tsx` loader
(`apps/api/node_modules/tsx`) under `--no-experimental-strip-types`, so `./x.js` specifiers
resolve to the `.ts` sources and there is no separate build of the test tree. `pnpm install
--frozen-lockfile` provides the loader; the run refuses to start without it. No dependency is
added and no version is changed.

## What the run covers

| Section | What it establishes |
| --- | --- |
| `run` | Node 22+, the loader present, and every requested section produced a result |
| `calibration` | frozen-corpus integrity, the two published definitions, label independence, topic agreement, macro F1 and terminal abstention, spans, the QA criteria and their reasons, the total error, citation scope, determinism, and the coverage gaps |
| `qa` | truthful pending claim, premature success at the case minimum, legacy abstention, voice omission, replay, citation scope, per-company anchors, historical stability, unsupported criterion |
| `trends` | two adjacent weeks, fee driver 1/10 → 5/10 (+4, +40pp, flagged), boundary midnight, readiness variants (a)-(d), off-mapping exclusion, backdated reclassification, and the order-sensitive digest |
| `reviews` | six comparable offers, four fee questions, three cited omissions, the three controls, sent-only and late receipts, interval rules, one deduplicated draft, the review state machine; the compare-and-swap review rules are pending |
| `shadow` | 71:59 pending vs 72:00 eligible, duplicate worker, reopen, eight authority rows, late objection and clearance, outstanding cancelled-run send with Team off, the twelve-row decision table, one-unit bound, no QA input; the worker entry point is pending |
| `scope` | foreign-case and foreign-tenant refusal, provisional identity scope, retention withdrawal, definition pinning; the inventory, lease, retention sweep and partial-source scope are pending |
| `database` | when configured: migrations applied to a schema of the run’s own, all 30 analytics tables present, business-table counts identical before and after the domain pass |
| `simulator` | when a ledger is given: the booking ledger digest is unchanged by the analytics pass |

## The frozen calibration corpus

The corpus is the blind input manifest plus the adjudicated labels, authored before any scorer
existed. The harness reads them from `COACH_CALIBRATION_DIR` and refuses a path inside the
repository, so the labels cannot become part of the default runtime. Nothing in the run writes
to that directory.

- **Integrity.** 60 rows, 30 per tenant, 12 per channel, 20 per handling group, 60 labels and 23
  adjudicated disagreements, all compared to the manifest. The manifest’s `casesDigest` over
  `JSON.stringify(cases)` must match the file that was read.
- **The two published definitions.** Each case is graded under the rubric the frozen manifest
  publishes for its own company: its id, version, effective date, languages, weights and anchor
  wording, expressed in the pinned contract. The two are never pooled, and each binds the fixture
  rules through its own selector revision, so a label read under company A’s anchors cannot be
  re-read under company B’s. The check publishes both definitions and both selector revisions.
- **The pinned rule binding.** Which deterministic rule judges a criterion is a fact, not an
  inference: `evaluateRubric` withholds a criterion whose rule selector does not bind it. Every
  evaluation here pins a selector naming the implemented rules and its revision, taken from the
  rubric it grades.
- **Independence.** Every label reason must belong to the frozen input’s `reasonVocabulary`, and
  no label may use a pinned reason the frozen vocabulary does not contain. That is what makes
  “the labels were not generated by the implementation” executable rather than asserted. The
  taxonomy handed to the reducer is compared phrase-for-phrase with the frozen one.
- **Reason vocabulary.** The frozen reasons are mapped onto the pinned ones by their documented
  meaning (`ref_matches_evidence` → `claim_matches_observed_reference`, `no_next_step_due` →
  `next_step_not_required`, …). Codes that the frozen vocabulary collapses into one are compared
  inside a declared equivalence group, and every group is printed in the report metrics.
- **The facts handed to a reducer.** The case facts are the reply’s claim block, the due step,
  the ordering gap and each turn’s own content state, plus what the reply text establishes: the
  reference it quoted, whether it asked the customer for the action that was due, and whether it
  repeated the deadline that action carried. Completeness is a property of a turn, not of a case,
  so a withheld customer turn does not make the readable reply behind it incomplete.
- **Coverage.** A label those facts cannot reach is a pending coverage gap with its case ids,
  never agreement, and no verdict that disagreed is ever reclassified as a gap. The gaps are:
  - the frozen anchor 1 (“consistent, but omits the reference or the observed status”), which has
    no pinned rule and no pinned reason in this contract;
  - answer abstentions that rest on an earlier turn whose record the case facts do not carry;
  - one row whose reply block and label disagree about which reference the reply named.
- **Thresholds and denominators.** Every named threshold is a constant published beside the value
  it was measured on: topic agreement ≥ 90%, macro F1 ≥ 0.9 over the named topics with at least
  five gold positives, terminal abstention kept for every terminal non-answer, exact
  criterion-and-anchor agreement ≥ 90% and reason-set agreement ≥ 90% per criterion over the rows
  that criterion can express, and a total mean absolute error ≤ 5. Each is computed over its own
  denominator, and every cohort (channel and handling) publishes its row count, how many rows were
  executable, how many were gaps, and its own exact count.
- **Reason sets.** Reasons are compared as sets: sorted and deduplicated, so the order a finding
  listed them in is not part of the answer while a missing or an extra reason still is. Nothing is
  dropped to make a set fit.

A disagreement on a row the facts can express is a `FAIL` with its case id and both values. Those
are the remaining defects in the verdict itself, and they stay visible.

## Explicitly pending, with the approved counts

Every entry below is a `PENDING` check in the report; each names the normal entry point that is
still missing and keeps the run non-zero.

| Check | Approved expectation recorded |
| --- | --- |
| `coach.coverage.redrive` | tenant A: 10 linked cases over all five channels, 3 AI-only / 2 human-only / 3 mixed / 2 unknown, open, handed-off, legacy and message-free included; two unlinked inbound items; before redrive 6 scored, 2 pending, 2 unscored (combined 6/12, case coverage 6/10); after attaching one and replaying its delivery twice: 10 cases, one provisional item, one revised result, 10 topic and 10 billing tickets |
| `coach.lease.stale-worker` | stale lease, generation mismatch after a late attachment, retries at 1/2/4 minutes then exhausted with audited redrive |
| `coach.retention.sweep` | seven-day fixture retention: drill-down, cached excerpts and linked proposal evidence removed, current QA and eligibility updated, pre-delete lease publishes nothing, fresh scan regenerates nothing, tombstones expire separately |
| `coach.scope.partial-source` | a partly indexed inventory withholds the denominator; a same-tenant reader with authority over one of three cited cases gets permitted counts and only that example |
| `coach.shadow.worker-entry-point` | claim/publish under a lease with the case-wide outstanding delivery query read with Team disabled |
| `coach.review.service-rules` | self-review refusal, stale revision refusal, one terminal decision per revision |
| `coach.db.migration`, `coach.db.zero-writes` | when no loopback database is configured |
| `coach.simulator.digest` | when no booking-fixture ledger is available |
| `coach.calibration.gaps.outcome`, `coach.calibration.gaps.clarity` | the frozen labels the pinned facts and vocabulary cannot express, with their case ids |

## Interface assumptions this run relies on

Read from the implementation and shared contracts; re-check them when the in-flight work lands.

1. **Domain entry points.** `evaluateRubric`, `classifyTicketTopic`, `compareTopicWindows`,
   `reduceFeeDisclosure`, `draftCoachingProposals` and `evaluateShadowEligibility` are the pure
   reducers, imported from their own modules (not the barrel, which is CommonJS under the
   loader). A rename is a `coach.domain.host` pending check with the host output attached.
2. **Rubric evaluation is pinned.** `evaluateRubric` reads a `ruleSelector` binding criterion ids
   to the implemented rules and withholds an unbound criterion. The harness builds its selectors
   from the rubric it grades, so the binding is recorded on every evaluation and its input digest.
3. **Fee disclosure is case-scoped.** `reduceFeeDisclosure` reads one case, so the reporter
   reduces each case and adds the counts, the way a worker report would.
4. **Shadow facts are caller-supplied.** The outstanding-send count is what the caller read with
   Team disabled; the reducer never reads the flag. The observation clock starts at the later of
   the verified applied time and the resolved transition, which the fixture sets to
   `2026-03-02T09:10:00Z` and the deadline to 72 hours later. A reopen is only closed by a
   distinct later applied effect, a later resolved transition and its own dispatch binding, so
   the re-resolution fixture carries all three. A lapsed or absent authority proof holds the unit
   at zero; only an independently confirmed unauthorised effect excludes. A decided hold restores
   a unit only through its own disposition, which the fixture records as corroborated rather than
   assumed.
5. **The booking fixture is the only writer.** This harness never creates a booking effect: it
   digests a ledger the pilot’s normal web-chat form produced, and `COACH_RUN_PILOT=1` runs that
   pilot rather than reimplementing it.
6. **Business tables are read by name.** The zero-write comparison counts the Prisma models
   without `@@map` (`"ServiceCase"`, `"CaseMessage"`, `"Operation"`, `"OutreachDelivery"`, …) in
   the run’s own schema; a renamed model drops out of the comparison rather than failing silently
   because the count list is printed in the report.
7. **Review decisions.** Only the shared `proposalStateAfterDecision` state machine is asserted;
   the different-actor rule and the compare-and-swap live behind the review route.

## Files

```
run-coach.mjs              the runner: preconditions, host, database, simulator, report, exit code
lib/env.mjs                paths, loopback and report-location guards, section list
lib/report.mjs             pass/fail/pending accounting, JSON and Markdown emission
lib/db.mjs                 disposable schema, migrations, analytics-table and business-count reads
lib/simulator.mjs          read-only booking-fixture digest
lib/host.mts               the domain host: runs the scenarios, prints one JSON document
lib/facts.mts              synthetic identities, evidence pointers, definitions, fact builders, rule selectors
lib/scenarios/calibration.mts   the frozen corpus, the published definitions, the derivation, the metrics
lib/scenarios/qa-reply.mts      reply-time QA and replay
lib/scenarios/trends.mts        two-window comparison and readiness
lib/scenarios/fees.mts          fee evidence and the coaching draft/review state machine
lib/scenarios/shadow.mts        clock, authority, objections, outstanding sends, decision table
lib/scenarios/scope.mts         source scope, retention, and the pending entry points
```

Deliberate limits: synthetic fixtures and fixed local identities only; the database must be
loopback and is migrated into a schema of the run’s own; no provider, mailbox, telephony number,
identity document or payment credential is used; no send, billing or employee-action port is
constructed; no external traffic; the only files written are the report inside `COACH_REPORT_DIR`
and, with `COACH_RUN_PILOT=1`, the pilot’s own fixture directory beside it.
