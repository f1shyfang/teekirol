# teekirol AI service (assignment F)

A FastAPI conversation service for the concierge. One turn is: accept **authorised
context only**, interpret the customer's words into typed intent, present options with
their fees, build a typed action proposal, record an explicit confirmation, or answer from
a verified read or execution result.

It does not execute writes, does not hold credentials and makes no network calls.
`POST /v1/turns` proposes and confirms; `POST /v1/turns/{turnId}/results` phrases the
customer reply from what a backend or execution record reported.

| Concern | Owner |
|---|---|
| schemas, fixtures, digests, semantic rules | A — `packages/shared-types` (consumed, never copied) |
| persistence of cases, operations, ownership | B — `packages/db` |
| identity, verification, case continuity | C — `apps/api/src/cases` |
| policy, approvals | D — `packages/workflow-engine/src/policy` |
| dispatch, retries, reconciliation, handoff interlocks | E — `packages/workflow-engine/src/execution` |
| real availability, quote, conditional update, lookup | G — `packages/integrations/src/booking` |
| channel transports | H — `packages/integrations/src/channels`, `apps/api/src/channels` |
| operator queue and approval UI | I — `apps/api/src/handoffs`, `apps/web` |
| composition root, manifests, lockfile | J |

## Contract dependency

`app/contracts.py` loads the Python runtime that ships with the contract package and uses
it directly:

- `tools/contracts.py` — `SchemaRegistry` over `schemas/v1`, `canonical_json`,
  `parameters_digest`, `find_forbidden_keys`
- `tools/semantic.py` — `run_checks`, the cross-field rules the fixtures pin
- `fixtures/v1` — the shared examples the tests read

There is no second copy of a schema in this app. Discovery order is
`TEEKIROL_SHARED_TYPES_DIR`, then walking up from `app/contracts.py` to the repository
root. When the package cannot be found, `/health` still answers and `/v1/*` returns `503`
with `contract_runtime_unavailable`, so a misconfigured deployment fails visibly.

**Container note.** `Dockerfile` is unchanged, and it is built with context
`./apps/ai-service`, which does not contain `packages/shared-types`. The current image
therefore serves `/health` and returns `503` on `/v1/*`. Two ways to wire it, both for J:

```sh
# no compose change: mount the package and point the service at it
docker run -p 8000:8000 \
  -e TEEKIROL_SHARED_TYPES_DIR=/packages/shared-types \
  -v "$PWD/packages/shared-types:/packages/shared-types:ro" \
  teekirol-ai-service
```

```yaml
# or build from the repository root; change the Dockerfile COPY paths in the same commit
ai-service:
  build:
    context: .
    dockerfile: apps/ai-service/Dockerfile
```

## Run and verify

```sh
cd apps/ai-service
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest                 # 48 tests
.venv/bin/uvicorn app.main:app --port 8000 # then GET /health
```

`uv` works too: `uv venv .venv && uv pip install --python .venv/bin/python -r requirements-dev.txt`.

Settings (all optional, all environment): `TEEKIROL_SHARED_TYPES_DIR`,
`TEEKIROL_AI_PROVIDER` (default `deterministic`), `TEEKIROL_AI_MAX_READ_AGE_SECONDS`
(default `600`), `TEEKIROL_AI_COMPANY_ID` (bind the service to one company).

## Endpoints for J

| Method and path | Purpose | Status codes |
|---|---|---|
| `GET /health` | liveness, unchanged | `200 {"status":"ok"}` |
| `GET /v1/contracts` | contract version, schema/fixture paths, provider | `200` (`status` `ok` or `unavailable`) |
| `POST /v1/turns` | one conversation turn | `201` result, `422` bad document, `400` unknown provider, `503` no contracts |
| `GET /v1/turns/{turnId}` | the result stored for that turn | `200`, `404` |
| `POST /v1/turns/{turnId}/results` | verified results for a turn → customer reply | `200`, `404`, `422` |
| `GET /v1/turns/{turnId}/results` | outcomes and replies recorded for a turn | `200`, `404` |
| `POST /v1/held-replies` | one closed held-turn view → one typed reply draft (read-only, fixture-only) | `200`, `401`, `404` when not opted in, `422`, `400` |

`POST /v1/held-replies` is not a turn: it accepts no actor, case, proposal, operation, handoff or
booking fact, stores nothing and drafts nothing but a `reply`, a `clarification`, a
`declined_change`, the discrete `booking_status` outcome — a kind, whose text describes no date, time,
zone or record because the orchestrator renders what a customer reads from the facts it read itself —
or the discrete `request_handoff` outcome. It is answered by the local
deterministic provider only and exists only when `TEEKIROL_AI_HELD_REPLY_FIXTURE` opted the process
in; a normal start answers as if it did not exist.

### `POST /v1/turns`

```json
{
  "contractVersion": "1.0",
  "companyId": "uuid",
  "caseId": "uuid",
  "messageId": "uuid",
  "channel": "web_chat | email | voice | sms | whatsapp",
  "sender": {"channel": "web_chat", "address": "chat-session-8f21a0"},
  "text": "I need to move my booking to Friday.",
  "requestedAt": "2026-03-04T02:16:00.000Z",
  "actor": "<authenticated-actor document>",
  "case": "<case document>",
  "verification": "<verification document, required before any write>",
  "proposal": "<existing action-proposal, optional>",
  "operations": ["<operation documents for this case, optional>"],
  "handoff": "<handoff document, optional>",
  "live": {"readAt": "...", "sourceRecord": "...", "booking": {}, "availability": []},
  "provider": {"name": "deterministic"}
}
```

- `actor`, `case`, `verification`, `proposal`, `operations` and `handoff` are validated
  against the shared schemas on every turn; a violation is `422` with
  `{"code": "contract_violation", "schema": ..., "errors": [...]}` and changes nothing.
- `requestedAt` is the evaluation instant: it decides verification freshness and is the
  `createdAt` of the reply, so a replay is reproducible.
- `live` is a scoped booking read taken for this turn (see `LiveBookingFacts` below). It is
  required to quote times and to confirm anything; `TEEKIROL_AI_MAX_READ_AGE_SECONDS`
  bounds how old it may be. Supply a fresh read on every turn that could change facts.
- `provider.name` selects a registered local provider; the default `deterministic` needs no
  credentials.

The result:

```json
{
  "contractVersion": "1.0",
  "turnId": "uuid",
  "caseId": "uuid",
  "kind": "clarification | options | proposal | confirmation_ready | reply | handoff | unsupported | blocked",
  "evaluatedAt": "2026-03-04T02:16:00.000Z",
  "intent": {"kind": "update_booking", "affirmation": false, "declined": false, "slotHint": {}, "references": []},
  "customerMessage": "<outbound-message document, or null when nothing should be sent>",
  "offers": [{"offerId": "...", "slot": {}, "fee": {}, "priceDifference": {}, "totalDelta": {}, "materialEffects": []}],
  "proposal": "<action-proposal document, or null>",
  "confirmation": "<confirmation document, or null>",
  "reason": {"code": "...", "detail": "..."},
  "resolutionClaimKind": "none | answer_from_record | action_confirmed | pending_update | next_step",
  "grounding": {"provider": "deterministic", "providerDraftUsed": true, "rejectedDrafts": []}
}
```

`customerMessage` is always a valid `outbound-message`: send it, do not re-word it. Its
`resolutionClaim` is derived from evidence, never from the model:

| Situation | `kind` | `resolutionClaim` |
|---|---|---|
| nothing recognised, or no authority | `unsupported`, `blocked` | `next_step` |
| more than one time fits, or the named time is gone | `options` | `next_step` |
| one time fits | `proposal` (`status: awaiting_confirmation`) | `next_step` |
| customer affirmed and the live price still matches | `confirmation_ready` | `none` |
| a booking read answered the question | `reply` | `answer_from_record` |
| backend has not settled | `reply` | `pending_update` (`backend_pending`) |
| timeout after the write may have applied | `reply` | `pending_update` (`outcome_unknown`) |
| backend confirmed with a reference | `reply` | `action_confirmed` |
| backend rejected, policy denied, awaiting approval, handoff | `reply`/`handoff` | `next_step` |

### `POST /v1/turns/{turnId}/results`

```json
{
  "observedAt": "2026-03-04T02:20:00.000Z",
  "results": [
    {"kind": "operation", "operation": "<operation document>"},
    {"kind": "connector_response", "response": "<connector-response document>",
     "operationId": "uuid", "caseId": "uuid"},
    {"kind": "booking_read", "facts": "<LiveBookingFacts>"},
    {"kind": "policy_decision", "decision": "<policy-decision document>",
     "approval": "<approval document, optional>", "operationId": "uuid"}
  ],
  "channel": "web_chat",
  "sender": {"channel": "web_chat", "address": "chat-session-8f21a0"}
}
```

Returns a `TurnResult` of `kind: "reply"` for the same `turnId`. Rules the service
enforces, mirroring the shared contracts:

- `connector_response` must carry the `operationId` and `caseId` the orchestrator claimed
  (`422 missing_operation_id` / `missing_case_id`), and every result must belong to this
  case (`422 case_mismatch`).
- an `execute` response of `ok` without an `externalReference` is treated as `unknown`,
  exactly like `executionResultFromResponse`; a `lookup` settles a key, and `found: false`
  means the write was not applied.
- the strongest outcome wins: `confirmed` > `unknown` > `pending` > `rejected`/`failed` >
  policy > read.

### `LiveBookingFacts` (the one shape this service owns)

```json
{
  "readAt": "2026-03-04T02:16:00.000Z",
  "sourceRecord": "booking-sandbox.bookings",
  "booking": {
    "bookingId": "1f2e3d4c-...",
    "serviceId": "2a3b4c5d-...",
    "serviceName": "Initial consultation",
    "currentSlot": {"date": "2026-03-05", "startTime": "09:00"},
    "reference": "BK-88213"
  },
  "availability": [
    {"slot": {"date": "2026-03-06", "startTime": "10:00"},
     "feeMinor": 1500, "priceDifferenceMinor": 0, "currency": "AUD",
     "available": true, "availabilityId": "avail-20260306-1000"}
  ],
  "policyVersion": "3.2.0"
}
```

`feeMinor` is the change fee, `priceDifferenceMinor` the extra cost of the new time;
`totalDelta` in an offer is their sum. `reference` is what the customer may quote;
anything else they name is refused. G/J map the real read payload onto this shape.

## Python interfaces

For J wiring, and for E which receives the confirmation:

- `ConversationService(runtime, store=None, provider_resolver=..., max_read_age_seconds=600, company_id=None)`
  - `create_turn(request: TurnRequest) -> TurnResult` — validate, guard, interpret, route.
  - `submit_results(turn_id: str, submission: ResultsSubmission) -> TurnResult` — reply from verified evidence.
  - `get_turn(turn_id: str) -> StoredTurn` — `result`, `outcomes`, `replies`; raises `KeyError` for an unknown turn.
- `app.provider.resolve_provider(name) -> ModelProvider`; register a hosted model by
  adding it to `PROVIDERS`. `ModelProvider` has exactly two methods:
  `interpret(InterpretationRequest) -> Interpretation` and
  `compose(ReplyRequest) -> str`. A provider never decides what is true: `compose` output
  is used only when every reference and required fact in it is one the service holds.
- `app.fakes.FakeBookingConnector(runtime, facts)` — deterministic backend for local
  integration: `read`, `execute`, `lookup`, `read_facts(read_at)`, plus scripting
  `set_fee(slot, fee, price_difference)`, `lose_slot(slot)`, `add_slot(slot, fee)`,
  `timeout_next_write(key)`, `reject_next_write(key)`. Writes are idempotent per
  `operationKey` and every response is validated against the shared contracts.
- `app.results.normalize(runtime, submission, observed_at)` / `primary(outcomes)` if J
  prefers to classify results without the HTTP layer.

`ConversationStore` is in-memory per process: it caches the proposal awaiting
confirmation, the offers presented, and the results recorded for a turn. B owns the real
records; losing the process loses only that cache, never a confirmed write.

## Semantics the router guarantees

- **Authorised context only.** The turn is refused before anything is read or proposed when
  the actor, case, verification and proposal do not belong to one company, the case is
  operator-owned or handed off, identity assurance is only `contact_evidence`, the actor is
  not a verified participant, the account lacks write authority, or the verification does
  not cover this booking or has expired. `intent.kind` is then `not_interpreted`: no intent
  is read from unauthorised context.
- **References must be in scope.** A UUID, booking reference, phone number or email quoted
  in the message that the case does not cover is refused (`reference_not_authorized`);
  the reply never repeats it.
- **Money and times come from the live read.** A slot without a quoted fee cannot become a
  proposal, because the material effect would be unknown.
- **A confirmation is bound by digest.** Affirming re-reads the facts and rebuilds the
  parameters; if the fee, slot or service changed, the previous proposal is superseded and
  a new one is proposed with both prices in the reply. No confirmation is recorded.
- **One confirmation, one write.** A repeat affirmation after confirmation returns
  "already confirmed" and never records a second confirmation, even on another channel;
  E still owns the atomic claim.
- **Pending is not completed.** `pending`/`in_flight` say submitted and not done yet;
  `unknown`/`timeout_after_write` say it is being checked and will not be resent; only a
  `confirmed` operation with a reference is read back as a change.

## Tests

| File | Evidence |
|---|---|
| `tests/test_booking_replay.py` | the full replay: ambiguity → offers with fees, selection → proposal, changed price → new proposal and no confirmation, explicit confirmation → `confirmation_ready`, pending, unknown, confirmed readback, repeat affirmation blocked; slot lost after quote; answer from the record; rejected write; confirmation without a fresh read |
| `tests/test_authorization.py` | unsupported intent, foreign and invented references, contact-evidence identity, missing authority, expired verification, operator-owned case, actor not on the case, another company, an inventing provider, grounding unit cases |
| `tests/test_contracts.py` | every shared fixture gets the verdict it declares, digest parity with the fixtures, later major rejected, secrets rejected, our proposal and confirmation are schema-clean |
| `tests/test_authority.py` | the identity/authority predicates pinned to the shared fixtures |
| `tests/test_endpoints.py` | `/health` unchanged, contract status, `422`/`404`/`400`/`503` shapes, result listing, injected runtime |
| `tests/test_fake_booking.py` | fake idempotency, timeout → lookup, rejection, lost slot, fee change |
| `tests/test_held_reply.py` | the read-only held reply: its own signed stage, closed request shape, tenant binding, the four typed outcomes, dark without the fixture opt-in, deterministic provider only |

These are fixture and contract tests. They are not provider-sandbox evidence: a real
booking backend (G) and the release gate in issue #1 still need a live run.

## Follow-on wiring

1. **J** — call `POST /v1/turns` from the chat/API path after C establishes identity and G
   returns a read mapped onto `LiveBookingFacts`; pass the returned `confirmation` to E with
   the operation key, then report E's result through
   `POST /v1/turns/{turnId}/results`. Replace `ConversationStore` with B's records.
2. **E** — treat `confirmation.parametersDigest` as the confirmation binding, and keep the
   `operationId` it reports identical to the one cited in the reply.
3. **G** — accept the proposal parameters (`bookingId`, `serviceId`, `fromSlot`, `toSlot`,
   `feeMinor`, `currency`, and `priceDifferenceMinor` when non-zero), and return read
   payloads that map onto `LiveBookingFacts`.
4. **D** — the `policy_decision` result path already renders allow/deny/review/approval
   outcomes without claiming success; send the decision on the same turn.
5. **H** — the reply is channel-neutral; send `customerMessage.content.text` on the
   originating channel and record `resolutionClaim` for measurement.
