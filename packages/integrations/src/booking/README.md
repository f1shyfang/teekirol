# Booking connector (assignment G-booking)

Provider-neutral booking integration for the concierge: company- and resource-scoped
reads, availability and priced change quotes, a conditional and idempotent update keyed by
the operation key, and lookup by that key. It ships with a reusable fixture fake and a
documented HTTP adapter mechanism.

Everything in this directory is owned by G-booking. `packages/integrations/src/index.ts`,
the package manifest and the lockfile are owned by J and are not touched here.

## What this is, and what evidence it gives

**No external booking backend has been selected.** `BOOKING_BACKEND_SELECTION.selected` is
`false`. Results produced by the fixture fake are *fixture evidence*: they prove the
connector holds up its side of the contract, not that a provider does. `describeBookingBackend`
labels every provider so a trace, a test log or a report can say which it was:

| Provider | `environment` | `evidence` | `external` |
|---|---|---|---|
| `createBookingFixtureProvider` / `createPilotBookingProvider` | `fixture` | `fixture` | `false` |
| `createHttpBookingProvider` | `http_sandbox` | `sandbox` | `true` |

The HTTP adapter is a mechanism, not a selection. Its guarantees
(`idempotentWrite`, `lookupSupported`, `conditionalRevision`) are adapter assumptions that
must be confirmed against whichever backend the pilot owner chooses, before any sandbox
evidence is quoted for a release gate.

## Public surface

| File | Contents |
|---|---|
| `models.ts` | Strict zod schemas for slots, bookings, availability, quotes, change parameters, conditions, applied changes, operation records and read requests. |
| `ports.ts` | `BookingProvider` and its query/command types, `ProviderResult`/`ProviderFailure`, guarantees, backend descriptor and `BOOKING_BACKEND_SELECTION`. |
| `connector.ts` | `BookingConnector` / `createBookingConnector`, the shared-request adapters, `quoteMatchesParameters`. |
| `fake-provider.ts` | `InMemoryBookingProvider` / `createBookingFixtureProvider`, fault injection, snapshot/restore, `BookingFixtureStore`, `createMemoryFixtureStore`. |
| `pilot-fixture.ts` | `PILOT_BOOKING`, `pilotChangeParameters()`, `pilotParametersDigest()`, `createPilotBookingProvider()`. |
| `http-provider.ts` | `BOOKING_HTTP_ADAPTER_CONTRACT`, `HttpBookingProvider`, `createHttpBookingProvider`. |
| `test/` | `node:test` suite; `tsconfig.test.json` compiles it into `dist-test/`. |

## Connector methods

`createBookingConnector(provider, { clock })` returns an object implementing the three
shared connector interfaces from `@teekirol/shared-types`:

- `read(request, context)` → `ReadConnector`
- `execute(request, context)` → `ExecuteConnector`
- `lookupByOperationKey(operationKey, context)` → `OperationLookupConnector`

`connectorId` is the provider id (`booking-sandbox` for the pilot fixture), `guarantees`
mirrors the provider's guarantees so the execution layer can persist them on the operation,
and `backend` is the descriptor above.

### `read` — one company-scoped read

```ts
await connector.read({ kind: 'booking', bookingId }, context);
await connector.read({ kind: 'availability', serviceId, fromDate, toDate }, context);
await connector.read({ kind: 'quote', bookingId, toSlot }, context);
```

- The company comes from `context.companyId` only. There is no company id in a payload, so
  a caller cannot widen its scope.
- `ok` returns `{ kind, booking }`, `{ kind, availability }` or `{ kind, quote }` — narrow on
  `kind`.
- An unknown resource **and a resource of another company** both return
  `failed` / `resource_not_found` with `retryable: false`, so a read cannot be used to learn
  that a booking exists elsewhere. The connector re-checks `companyId` on every record the
  provider returns, so a buggy provider cannot leak one either.
- `quote.available` says whether the target slot can be taken now, `quote.changeable`
  whether the booking may be changed at all, `quote.reason` why not, `quote.fee` is money in
  minor units plus an ISO-4217 code, and `quote.bookingRevision` /
  `quote.availabilityRevision` are the freshness tokens.

### `execute` — the confirmed change

```ts
await connector.execute(
  { parameters, parametersDigest, conditions? },
  { ...context, operationKey },
);
```

- `parameters` are exactly the parameters the customer confirmed, and are the shape
  published in the shared fixture: `{ bookingId, serviceId, fromSlot, toSlot, feeMinor,
  currency }`. The connector refuses the call with `digest_mismatch` unless
  `parametersDigest(parameters) === request.parametersDigest`, so the confirmation cannot be
  swapped after the fact.
- `conditions` are execution-time freshness guards — `quoteId`, `bookingRevision`,
  `availabilityRevision`. They are **not** hashed, because they are not something the
  customer confirmed: they are the `If-Match` of this connector. The provider re-checks the
  slot, the fee and the conditions atomically before writing, so a stale quote is refused
  instead of applied at a price that was never confirmed.
- Outcomes: `confirmed` (with the backend `externalReference` and applied revision),
  `rejected`, `failed`, `unknown`. `unknown` covers a timeout, a transport drop and an
  unreadable success body; it is never reported as `rejected` and never as success. The
  connector does not retry; retry decisions belong to the execution layer and
  `planOperationRetry`.

### `lookupByOperationKey` — reconciliation

Returns `found` (with the provider status and reference), `not_found` (the only answer that
makes a repeat dispatch safe) or `unavailable`. It validates the key and keeps the company
scope.

### Shared wire requests

- `changeRequestFromConnectorRequest(wireRequest, conditions?)` — checks operation
  `execute`, action `booking.update`, presence of the operation key and digest, and parses
  the payload strictly.
- `lookupOperationKeyFromConnectorRequest(wireRequest)` — returns the operation key.
- `readRequestFromConnectorRequest(wireRequest)` — maps `{bookingId}` to a booking read. The
  shared read example carries `includeAvailability: true`; availability is a separate read
  here (it needs a date range and a revision), so the flag is **refused with guidance**
  rather than ignored. Send `{kind:'availability', …}` as a second read.
- `quoteMatchesParameters(quote, parameters)` — local staleness check before dispatch.

### Error codes the connector produces

| Code | Meaning | Retryable |
|---|---|---|
| `invalid_context` | missing or malformed company id / operation key | no |
| `invalid_request` | payload failed strict validation | no |
| `digest_mismatch` | digest does not bind these parameters | no |
| `resource_not_found` | unknown, or not this company's | no |
| `slot_unavailable` | target slot went while the customer was deciding | no |
| `fee_changed` | the change fee moved after the quote | no |
| `quote_superseded` | the stated quote is no longer current | no |
| `stale_availability` | availability revision moved after the quote | no |
| `booking_changed` | booking revision moved after the quote | no |
| `from_slot_mismatch` | booking is no longer on the confirmed `fromSlot` | no |
| `booking_not_changeable` | booking is cancelled or completed | no |
| `service_mismatch` | service does not belong to the booking | no |
| `operation_key_conflict` | key reused with different parameters | no |
| `provider_timeout` / `provider_unreachable` | write outcome unknown → look it up | no (as an execution result it is `unknown`) |
| `unparsable_response` | body did not match the model | no |
| `applied_parameters_mismatch` | provider confirmed terms that differ from the confirmation | no |

## Provider port (`ports.ts`)

Five calls, all company-scoped; the doc comment on `BookingProvider` is the normative list.

| Method | Semantics |
|---|---|
| `getBooking({companyId, bookingId})` | `null` when unknown for this company; includes `revision` and the current `changeFee`. |
| `listAvailability({companyId, serviceId, fromDate, toDate})` | Slots with `available`/`remainingCapacity` and an `availabilityRevision` that moves with capacity. |
| `quoteChange({companyId, bookingId, toSlot})` | Quote with quote id, numeric fee, both revisions, `available`, `changeable`, `expiresAt`. |
| `applyChange(command)` | Conditional, idempotent write keyed by `operationKey`; returns the applied change with `externalReference`. |
| `getOperation({companyId, operationKey})` | The provider's ledger record for the key, durable across restarts; `null` if never seen. |

A provider must never report a possibly-applied write as `rejected`/`failed`: use
`{ kind: 'ambiguous', reason: 'timeout' | 'transport' | 'unparsable_response' }`.

## Fixture fake

```ts
const provider = createPilotBookingProvider({ clock, store });   // pilot data
const provider = createBookingFixtureProvider({ services, bookings, slots, clock, store });
```

The pilot fixture uses the identifiers the shared contracts use
(`companyId 4f3d2c1b…`, `bookingId 1f2e3d4c…`, Thursday 5 March 09:00 → Friday 6 March
10:00, AUD 15.00 fee) and seeds two places on the target slot, an afternoon alternative and
a Saturday alternative. `pilotParametersDigest()` recomputes A's published digest
(`sha256:f31f3137…`) from the parameters, so a divergence fails a test rather than a
deployment.

Scenario control (all queued through the same lock):

| Method | Use |
|---|---|
| `failNextApply(fault)` / `failNext(method, fault)` | `ambiguous_after_apply` (timeout after a successful write), `ambiguous_before_apply` (request lost), `rejected`, `failed`. |
| `setChangeFee({serviceId, fee})` | a price change between quote and confirmation. |
| `takeSlot({companyId, serviceId, slot})` / `releaseSlot(...)` | a slot lost after the quote, or freed. |
| `setBookingStatus(...)` | a permanent refusal, e.g. a cancelled booking. |
| `inspectBooking({companyId, bookingId})` | the booking record, its charges and the operations recorded. |
| `listOperations(companyId)` | the operation ledger for one company. |

Guarantees:

- **Idempotent.** One ledger entry per `operationKey`. A replay returns the recorded outcome,
  the same reference and **no second fee**. A key reused with different parameters is
  `operation_key_conflict`.
- **One fee per applied change.** The fee is appended once, inside the same locked section
  that moves the slot and resolves the booking. A rejection appends nothing.
- **Conditional.** Slot capacity, current fee, `quoteId`, `bookingRevision` and
  `availabilityRevision` are checked inside the lock before the write.
- **Serialised.** Every call runs through a FIFO queue, so two confirmations arriving on two
  channels apply in arrival order and the second sees the first one's effect. Real backends
  must provide their own equivalent; the connector assumes only the guarantees declared on
  the provider.
- **Restart.** `snapshot()` is plain JSON; `restore()` reinstates it; passing a
  `BookingFixtureStore` saves after every mutation and reloads in the constructor. The
  operation ledger and quotes are part of the snapshot, which is what lets a timeout that
  happened before a restart be reconciled afterwards. `createMemoryFixtureStore()` is the
  test double; J supplies a durable one.

Limits: single process, injected clock, no capacity contention beyond the seeded rows, and
quote expiry is recorded but not enforced on write (the revision conditions are).

## HTTP adapter

`createHttpBookingProvider({ baseUrl, providerId, fetch, headers, timeoutMs })`. `fetch` and
`headers` are injected: the adapter reads **no** credentials or environment itself, and the
caller decides how auth is obtained and which sandbox to point at.

| Call | Route |
|---|---|
| `getBooking` | `GET /v1/bookings/{bookingId}` |
| `listAvailability` | `GET /v1/services/{serviceId}/availability?from=&to=` |
| `quoteChange` | `POST /v1/bookings/{bookingId}/change-quotes` `{toSlot}` |
| `applyChange` | `POST /v1/bookings/{bookingId}/changes` `{operationKey, caseId, parameters, parametersDigest, conditions?}` with `Idempotency-Key: <operationKey>` |
| `getOperation` | `GET /v1/operations/{operationKey}` |

Every request carries `x-company-id`. Bodies for reads are the models in `models.ts`.

Status mapping: 2xx with a parsable body → success; 400/401/403/404/409/410/422 →
`rejected`; 408/425/429/5xx, a transport error, the adapter deadline, or an unparsable
success body → for a write `ambiguous` (the change may have been applied), for a read
`failed`. 404 on `getBooking`/`getOperation` is `null`, i.e. `resource_not_found` /
`not_found`. The adapter never retries and always sends the operation key as the
idempotency header.

## Wiring for J

1. `packages/integrations/package.json`: add `"@teekirol/shared-types": "workspace:*"` and
   `"zod": "^3.24.0"` (this directory imports both), plus a test script, e.g.
   `"test": "tsc -p src/booking/tsconfig.test.json && node --test src/booking/dist-test/test"`.
   The booking test tsconfig emits into `src/booking/dist-test`, which is git-ignored here.
2. `packages/integrations/src/index.ts`: `export * from './booking/index.js';` (that file is
   shared wiring, so it is left untouched).
3. The package tsconfig currently compiles the whole of `src`, tests included. Either add
   `"exclude": ["src/**/test"]` and rely on the test script, or leave it: the tests typecheck
   cleanly against the package build because their Node ambient declarations live in
   `src/booking/test/support/node-ambient.d.ts`. They will conflict if `@types/node` is added
   later — that reconciliation belongs to the manifest owner.
4. Composition root: build one provider explicitly —
   `createPilotBookingProvider()` for local work, `createHttpBookingProvider()` when a
   sandbox URL and a header source exist — and one `createBookingConnector(provider)`.
   Nothing selects a backend implicitly.
5. Execution (E): call `execute` with the digest-bound parameters and the operation key from
   the claimed operation; on `unknown`, call `lookupByOperationKey` **before** any retry;
   persist `connector.guarantees` on the operation.
6. Conversation (F): `read` quote/availability for the offer, `quoteMatchesParameters` before
   proposing, and only claim `action_confirmed` from a `confirmed` result's
   `externalReference`. `rejected` codes `slot_unavailable`, `fee_changed`,
   `quote_superseded`, `stale_availability` mean "re-read, re-offer, confirm again".
7. Acceptance (Q): fixture runs are reproducible and clock-controlled; record them as
   fixture evidence, separately from any sandbox run.

## Verification performed here

```sh
# connector sources only
node_modules/.bin/tsc --noEmit --strict --target ES2022 --module NodeNext \
  --moduleResolution NodeNext packages/integrations/src/booking/*.ts

# the package build as J will run it (tests included)
node_modules/.bin/tsc -p packages/integrations/tsconfig.json --noEmit

# the suite
node_modules/.bin/tsc -p packages/integrations/src/booking/tsconfig.test.json
node --test packages/integrations/src/booking/dist-test/test
```

Result: 44 tests, 44 pass. Cases: company and cross-company reads, a provider leaking
another company's record, availability with two openings, a quote with a numeric fee and
revisions, a confirmed change with reference and one charge, **changed price** (refused, and
a stale quote refused), **slot lost after quote** (refused, alternatives offered, nothing
charged), **timeout after a successful application** (unknown → lookup confirmed → replay
with the same reference and no second fee, including across a restart), **no double fees**
(two concurrent confirmations, two racing keys, replay), **permanent provider rejection**
(cancelled booking, stable rejection on retry, no charge, lookup reports `rejected`), digest
tampering, operation-key conflict, HTTP mapping for success/refusal/5xx/transport/deadline/
unreadable body/lookup, and replay of A's shared request fixtures.

Local verification needed two git-ignored links inside `packages/integrations/node_modules`
(`@teekirol/shared-types`, `zod`) because J owns the manifest that should declare them; they
are not part of the committed diff.

## Not in this package

Case/verification/policy records, operation persistence, retries, channel transport, operator
UI, provider selection and credentials. The booking workflow composes those; this package
answers "what does the booking backend say, and what happened to this write".
