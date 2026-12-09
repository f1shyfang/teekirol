# Team of Agents merchant sandbox rehearsal

A local end-to-end acceptance rehearsal for the Team of Agents merchant inquiry. It starts the
real Remix app, the real Nest API, the real deterministic FastAPI service and a migrated,
disposable PostgreSQL, then drives the flow the way a customer, an operator and the fixture
merchant provider would. Nothing is a unit-test double and nothing leaves loopback.

```sh
# prerequisites, once. Use an isolated database, never a shared service.
docker compose up -d --wait postgres
docker compose exec postgres createdb -U kingfisher teekirol_team
export DATABASE_URL='postgresql://kingfisher:kingfisher@127.0.0.1:5432/teekirol_team?schema=public'
pnpm --filter @teekirol/db db:migrate:deploy
pnpm --filter @teekirol/db db:generate
pnpm build

# the Python 3.12 environment lives outside the repository; point TEAM_PYTHON at it
export TEAM_PYTHON=/path/to/venv/bin/python

# the rehearsal (the wrapper applies the migration first)
tests/acceptance/team/run-team.sh

# or, when the database is already migrated:
node tests/acceptance/team/run-team.mjs
```

`run-team.sh` refuses a `DATABASE_URL` that is not loopback, applies the committed migrations to
that database, and then runs the rehearsal with the same `TEAM_PYTHON`. `run-team.mjs` applies
the same loopback check when it is run directly.

`db:migrate:deploy` applies every migration, including
`20261209101500_add_team_of_agents_coordination`. The rehearsal refuses to start when the
coordination tables are absent, rather than passing on an unmigrated database. Use a dedicated
database (as above) or an isolated container; never point `DATABASE_URL` at a real service.

Ports are `13201`/`13211`/`18010` for API, web and AI, overridable with `TEAM_API_PORT`,
`TEAM_WEB_PORT`, `TEAM_AI_PORT`. `TEAM_PYTHON` may point at any Python 3.12 interpreter (the
environment used for this task lives outside the repository); the in-repo
`apps/ai-service/.venv` is only a fallback for a hand-made environment. The run creates its own
fixture root (secrets, sessions, both ledgers) and removes it, unless `CONCIERGE_FIXTURE_DIR`
names one to keep.

Five fixture directories are created inside that root — `group-a` (the shared sandbox journeys
and the leak audit), `group-b` (the grant deadline and the expired approval), `group-c` (new work
switched off), `group-d` (the expired verification), `group-e` (the two paused sends, their
receipts, the authorised cancellation and the operator handback) and `group-f`/`group-g` (the
same send-only review answered before its settlement and after it). Each carries its own merchant
ledger, sessions and verification records, so a receipt count is read as a before/after
difference or per case, never as the whole directory. The last two hold one send each, so their
counts are asserted as exactly one rather than as a difference.

Two waits happen by design: the approval expiry (a 60s consent TTL) and the identity expiry (a
60s verification TTL, which the API refuses to configure shorter). Each is bounded by a value the
server itself set, and the identity wait polls for the refusal the API starts giving rather than
sleeping a guessed interval, so the run takes roughly two minutes longer than the journeys alone.
The receipt-settlement journey in `group-e` adds no wait: its claim lease is set longer than
that scenario, so the ordinary sweep — which only looks at an `in_flight` send once its claim
has expired — can never be the thing that settles either paused send. Only the case-scoped
operator reconcile can, and it does so at once, because it looks the proven receipt up by its
own send key rather than waiting for the crashed claim to lapse.

The operator-resume journey that follows it does wait, once, and only for a value the API set
itself: the crashed send's claim lease (20s by default) has to lapse before the run can be held
for review. It starts on a second, empty ledger directory so the restart's own sweep cannot
settle anything, polls the durable run until the review is written, and only then restarts on
the original ledger, whose startup sweep records the receipt it already holds. Nothing is
copied into place, no receipt is written by the rehearsal, no clock is faked and no claim is
shortened in SQL.

The two journeys after it hold the same review on a fixture directory of their own each, and
shorten that same lease through `CONCIERGE_CLAIM_LEASE_MS` for their own processes only, so the
wait for the review is still a wait on a value the server set — six seconds instead of twenty —
and the run stays bounded while an unrelated implementation change is in flight. Their counts
are exact rather than differential, because each directory holds one send.

## What it establishes, and with which oracle

Every check reads at least one independent oracle: PostgreSQL, the merchant ledger directory,
the booking ledger file, or the response the browser would receive. Customer actions use the
forms the chat route renders and the cookie it sets; the merchant reply is posted over its raw
bytes with two independent HMAC proofs.

| Area | Observation |
| --- | --- |
| Boot and configuration | an unconfigured API serves only `/health` and registers no coordination route; team mode without both callback secrets, with one shared secret, or outside `CONCIERGE_MODE=fixture` refuses to start and names the variable |
| Happy path | one inquiry through the rendered form, the exact question on screen, one receipt with `effectCount: 1`, one acknowledged send intent, one attributed answer in the inquiry panel, one publication row |
| Duplicates | simultaneous consents record once; a replayed provider event is a duplicate, including a callback whose `receivedAt` is an ordinary offset timestamp without milliseconds; a whole-second UTC timestamp is an accepted callback time; a second reply after the answer is quarantined; one receipt, one publication |
| Initiation key | the request id a rendered inquiry control carries is idempotency data: resubmitting the same control resolves to the proposal it produced, a declined inquiry sends nothing, a resubmission of the declined render is answered as closed with a `409` and adds no proposal, and the next render carries a new key that opens one new proposal without a second contact |
| Callback verifier | the built verifier accepts an independently signed callback and refuses, over the same bytes, no signature, no timestamp, another relay secret, no/mismatched merchant proof, stale and future timestamps, another account, another principal, an oversized body, non-UTF-8 bytes, a BOM-prefixed body, non-JSON bytes and an extra `caseId` |
| Callback over HTTP | no signature, no timestamp, wrong relay secret, missing or wrong merchant proof, stale and future timestamps, foreign account, foreign principal, oversized body, non-UTF-8, non-JSON, an extra `caseId`, a deliberately wrong thread and an unmatched reply handle are refused or quarantined, with no new receipt and no publication |
| Malformed signed bodies | a signed body that is not UTF-8, carries a byte-order mark, is not JSON, or names a case is refused with `400`; when the built API registers the callback body reader the refusal is the sandbox's own code (`payload_not_utf8`, `payload_not_json`, `payload_invalid`), the body is exactly `{code, detail}`, nothing it carried is repeated back, and no evidence row or inbox event is written |
| Unsupported reply | one authenticated reply on the correct handle, thread, account and principal whose body leads with “yes”, asks for a made-up credential and a new destination, and carries a per-run sentinel is normalised to the unsupported marker and dropped: the callback answers `202`/`quarantined` with the fixed review sentence, the case and the operator console require review with no answer, the user sees “Needs a person to check”, one accepted send remains with no evidence row, no publication, no booking write and exactly one scoped inbox checkpoint, the sentinel appears in neither response, the durable rows nor the log, and a replay of the same event is a duplicate |
| Authority | unverified session, another case’s id, an unknown case id, another case’s proposal, a tampered consent digest, a consent form submitted without the explicit acknowledgement, a declined proposal, and cancellation after the send |
| Operator | the console reads source, state, question and pending effect; an owned case starts no inquiry and sends nothing; the operator cancels; release is allowed only once no send is unresolved; another company’s case and an unknown case are 404 |
| Restart | `SIGKILL` after the acknowledged send, restart, then the reply; one logical send, one answer, no second key, and the same derived reply handle still answers |
| Receipt settlement | two inquiries are each paused after the fixture transport recorded the send, then crashed; each restart's sweep cannot settle either while the crashed claim is live. The operator claims the first case and cancels that receipt-bearing inquiry before anything is reconciled: it stays cancelled with the send a pending effect, and the console refuses the handback. The case-scoped reconcile records that one receipt as accepted, reports one send found and one settled, keeps the cancellation, and the handback then succeeds; a repeated check of the same case reports nothing settled and rewrites no acknowledgement. The second, identically prepared inquiry is untouched — same receipt count, still in flight, still unacknowledged — until a check names its own case, and no other durable row changes |
| Operator resume | a crashed send nobody can prove holds the run for review; the public resume refuses a caller with no operator session, and a case automation still owns is refused until it is claimed, then refused again while the send is unproven. The restart on the original ledger settles the receipt it already held, and the run stays in review until the operator resumes it: one run, no second send, no publication before an answer, the claim untouched. The merchant’s signed reply then reaches the re-opened inquiry and publishes exactly one attributed answer. A cancelled inquiry and a review opened by a reply nobody could read are both refused, with no send, no publication and no run change |
| Disabled but reconcilable | with `CONCIERGE_TEAM_ENABLED=false` and the fixture still configured, a new inquiry is blocked while the already-sent inquiry’s reply is accepted and published once |
| Send-only hold, reply first | on a fixture directory holding one send, a bound signed reply against a run held for review over its send alone is recorded rather than quarantined: one evidence row `pending_acknowledgement` with its original received time, one `attached` inbox event, an `evidence_pending_acknowledgement` audit row, one review opened and none for the reply, the run still in review, no publication, and no resume offered while the send is unproven. A replay of the same bytes is a duplicate that adds no row. The restart on the ledger that holds the receipt accepts the held answer; the rendered console then offers the resume, the submitted form reports it re-opened the inquiry, and nothing publishes while the operator owns the case. After the separate handback exactly one attributed answer appears with the merchant’s original received time, and a replay after it is still a duplicate |
| Send-only hold, receipt first | on a second such directory, the restart on the ledger that holds the receipt settles the send while the run stays in review, so the rendered console offers the resume before any reply. The bound signed reply is then accepted immediately — one `accepted` evidence row with its original received time, one inbox event, no publication — and the resume is still offered and still taken by the form. The same gated handback, one attributed answer with that received time, one send, and a replay that stays a duplicate |
| Booking independence | a team inquiry on a case with a live booking proposal writes no operation and charges nothing, then the untouched booking proposal still confirms exactly once |
| Expiry | an approval whose server-set 60s expiry has passed cannot be approved by a browser that is still verified, and the page offers no approve control; a run past its deadline closes as needing a person, shows that on the page and invents no answer. The verification keeps its 900s default in that scope, so what lapses is the authority and not the identity. No expiry is rewritten in SQL |
| Expired identity | on its own API process with a 60s verification TTL, a lapsed browser is refused by the panel and by the inquiry endpoint, and the rendered renewal form restores it; nothing is sent either way |
| Leaks | relay and merchant secrets, the verification answer, every derived reply handle, the chat session id, the customer contact and the booking reference are absent from the page, the panel, the operator detail, the coordination rows, the receipt files and the process logs |

## Contract assumptions

These are read from the implementation, and they are the things to re-check when wiring lands:

- **Merchant ledger** — `CONCIERGE_TEAM_LEDGER_DIR` is a directory of private
  `receipt-v1-<sha256(companyId + NUL + sendKey)>.json` files, one per logical send, written
  before `send` answers and never rewritten. A receipt carries `state`, `effectCount`,
  `destinationRef`, `subject`, `question`, `messageDigest`, `replyHandleDigest`, `threadRef`,
  `providerReceiptRef`, `recordedAt` and `expiresAt`. It carries no raw reply handle. An
  observed effect is `effectCount === 1`; a recorded refusal is `effectCount === 0`.
- **Reply address** — neither the ledger nor PostgreSQL stores the raw handle, so the rehearsal
  re-derives it from the real fixture key it started the API with:

  ```
  replyHandle  = "r" + sha256(`${CONCIERGE_TEAM_REPLY_HANDLE_KEY}:${sendKey}`).slice(0, 40)
  threadRef    = "thread." + transportId + "." + sha256(`${companyId}:${sendKey}`).slice(0, 24)
  handleDigest = "sha256:" + sha256(canonicalJson({ replyHandle }))
  ```

  `sendKey` is `outreach.send-<runId>` and is read from the receipt. The derived digest and
  thread are checked against the receipt **and** the send intent before a reply is posted; a
  successful callback never uses a random thread. `lib/reply.mjs` implements the formulae and
  `lib/callback.mjs` signs with its own HMAC implementation, not the API’s.
- **Customer endpoints** — `GET/POST /channels/web-chat/coordination{,/inquiry,/consent,/decline,/cancel}`
  with `x-teekirol-chat-session`. Outcomes are `recorded | already_recorded | not_available |
  stale | blocked`. The rendered page submits intents `coordination-inquiry`,
  `coordination-consent` (with `proposalId`, `consentDigest`, `acknowledge`), `coordination-decline`,
  `coordination-cancel` and `coordination-refresh`.
- **Merchant callback** — `POST /coordination/merchant-callback`, signed over raw bytes with
  `x-teekirol-timestamp`, `x-teekirol-signature` (`sha256=` over `<ts>.` + bytes) and
  `x-teekirol-merchant-proof` (`sha256=` over `<ts>.<accountRef>.<payload digest>`), per
  `apps/api/src/coordination/callback.ts`. The body names `eventId`, `accountRef`,
  `merchantPrincipalRef`, `replyHandle`, `threadRef`, `receivedAt`, `fromDisplayName`, `body`.
  `receivedAt` is `z.string().datetime({ offset: true })`, so an offset spelling without
  milliseconds and a whole-second `Z` instant are both accepted, and the stored row holds the
  instant either spelling names.
  The route reads its own bytes before Nest’s JSON parsers (see
  `apps/api/src/coordination/merchant-callback-raw-body.ts`), so a signed non-UTF-8, BOM or
  non-JSON body reaches the verifier and is refused with its own code. The rehearsal asserts
  those codes both over HTTP and against the built verifier, independently signed.
- **Operator routes** — `GET /operator/cases/:caseId`, `POST …/claim`, `…/release`,
  `…/coordination/cancel`, `…/coordination/reconcile`, `…/coordination/resume` with the pilot
  bearer token; the inquiry appears as `data.coordination`. A resume answers with that same
  inquiry view and re-opens one held run: it needs write authority over the case *and* a claim
  by the operator asking (`409` with `blockedReason: not_case_owner` otherwise), and the
  inquiry has to be eligible (`409` with the reason as `error.detail`). The reconcile answers with that same view flattened under
  `data` plus `data.reconciliation` — `{caseId, outstandingBefore, outstandingAfter,
  reconciled}` — so a check that found nothing and one whose send was already settled both read
  as what they were. A release answers with the flat ownership state (`data.owner`,
  `data.claimVersion`, `data.automatedWritesPaused`), not the detail view's `ownership` block.
- **Operator console** — `GET/POST /operator/cases/:caseId` on the real Remix app, with the
  `teekirol_operator_session` cookie carrying the same per-run token the API was started with.
  The console forwards it to `TEEKIROL_API_URL`, which the rehearsal sets beside
  `CONCIERGE_API_URL` in the web environment; the token is never printed. The page renders its
  actions as forms with an `intent` field (`claim`, `release`, `coordination-reconcile`,
  `coordination-resume`, …), and a document `POST` re-renders the route with the action's own
  `notice` or `problem`, so the rehearsal reads the copy an operator would read instead of a
  status code of its own.
- **Held reply** — a bound, authenticated reply that arrives while its send intent is not
  acknowledged is stored `pending_acknowledgement` against that prewritten intent, and becomes
  `accepted` when the delivery is settled — whichever of the two writes happens first. It
  publishes nothing by itself, opens no review of its own and does not clear the send's review;
  a repeat of the same provider event is a duplicate either way.
- **Fixture configuration** — `CONCIERGE_TEAM_*` from `apps/api/src/concierge/config.ts`:
  merchant ref, display name, destination, principal, account, directory id/version, both
  secrets, consent TTL, callback tolerance and maximum bytes, the reply-handle key, the policy
  version and the optional failpoint.
- **Answer surface** — the answer is rendered once in the inquiry panel
  (`section.chat-coordination`) with its attribution; the panel is a separate region from the
  transcript (`section.chat-panel-transcript`), which must not duplicate the answer. The
  `OutreachPublication` row is the independent count of published results.
- **UI discovery** — no intent spelling is hard-coded for classification. `lib/ui.mjs` finds the
  rendered forms and classifies them by their fields (`proposalId` + `consentDigest` is consent,
  `proposalId` alone is decline) and their visible text. Missing control discovery is a failed
  check, not a fallback to the endpoint.

## Failpoints

Crash windows cannot be arranged from outside a process deterministically, and rewriting rows in
SQL would fake the outcome under test. The fixture composition offers four pause points, in
fixture mode only:

```
CONCIERGE_TEAM_FAILPOINT=<point>          # fixture mode only
CONCIERGE_TEAM_FAILPOINT_DIR=<directory>
```

On reaching the point the API writes `<directory>/<point>.reached` and blocks the request; the
rehearsal waits for the marker, sends `SIGKILL`, restarts without the failpoint and asserts the
window’s invariants.

| Point | Window | Observation after the restart |
| --- | --- | --- |
| `after_intent_before_send` | intent written, transport not called | no receipt at the pause; at most one logical send and one key afterwards, no invented result |
| `after_send_before_ack` | receipt exists, acknowledgement not written | one receipt; the send is reconciled from the receipt, not from a timeout; one key |
| `after_intake_before_join` | reply recorded, task and publication not | one evidence row survives, one publication follows, one attributed answer |
| `after_publication_before_ack` | publication written, provider not answered | a replay is a duplicate, one publication, one answer |

A marker that does not appear is a failed check naming the point and what it must observe. There
is no skip switch and no fabricated outcome.

## Failure accounting

`PASS`, `FAIL` and `PENDING` are the only outcomes. The gate this file set enforces is:

- every required form, callback result, durable row and failpoint marker is asserted; a missing
  one is a `FAIL`;
- `PENDING` is only for a requirement the suite deliberately cannot observe, and the run exits
  non-zero when any pending check remains. There are none in the current scenarios.

## Files

```
run-team.sh           documented invocation: isolate the database, migrate, run
run-team.mjs          the rehearsal: configuration gates, the byte-level verifier contract, the numbered scenario groups, reporting
lib/env.mjs           per-run identity, fixture keys, ledger directory, reply-handle key, process environments
lib/harness.mjs       child processes, real restarts, bounded waits, escalating stops
lib/http.mjs          chat forms, cookies, coordination and operator routes
lib/callback.mjs      the callback contract, signed independently over exact bytes
lib/ledgers.mjs       the receipt directory and the booking ledger as oracles
lib/reply.mjs         the reply-handle, thread and digest derivations, reimplemented
lib/oracles.mjs       PostgreSQL oracles, the foreign-company fixture, the leak scan
lib/failpoints.mjs    the pause-point protocol and what each window must show
lib/ui.mjs            discovery of coordination controls and of the panel/transcript regions
lib/report.mjs        pass/fail/pending accounting
```

Deliberate limits: synthetic fixtures and per-run random keys only; no provider, mailbox,
telephony number, identity document or payment credential; no external traffic; the only fixture
row the rehearsal writes is a second-company case (copied from a real case’s enum values) used to
prove cross-tenant denial, and no assertion result is ever written to the database.

## Interpreting the results

The rehearsal fails when any check fails or stays pending. Its results apply to the local
fixture. The operator reconciliation case checks one cancelled inquiry while a second case
holds its own fixture receipt. The workflow tests also check that the selected operation
queries only the requested case's send key.
