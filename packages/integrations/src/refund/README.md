# Refund connector (`packages/integrations/src/refund`)

Provider-neutral implementation of the `issue_refund` workflow's backend boundary: read the
original transaction and refundable balance, submit a refund, resolve an unknown outcome,
and read the processor's settlement state. It is built against the contracts published by
`@teekirol/shared-types` (assignment A) and against the sandbox fake in this directory.

**Evidence status: fixtures and the sandbox fake only.** No payments provider has been
selected, so nothing here is provider sandbox or production evidence. The `RefundProvider`
port is the seam a real adapter implements; the launch gate for this workflow stays open
until that adapter is exercised against the selected provider's sandbox and the results are
recorded separately from the results below.

## Files

| File | Contents |
|---|---|
| `parameters.ts` | `RefundParameters` (the confirmed `refund.issue` parameter set), strict parsing, digest binding helpers, destination fingerprint, operation key helper. |
| `provider.ts` | The `RefundProvider` port, its reads/outcomes/records, and the atomicity, deduplication and lookup guarantees an adapter must provide. |
| `connector.ts` | `RefundConnector`: implements shared-types `ReadConnector`, `ExecuteConnector` and `OperationLookupConnector`, plus `readSettlement`. |
| `sandbox.ts` | `createSandboxRefundProvider`: reusable in-memory processor fake with a ledger, an idempotency store, serialised commits and fault injection. |
| `wire.ts` | `handleRefundConnectorRequest`: dispatch for a shared `connector-request` document, answering with a `connector-response`. |
| `index.ts` | The public surface, and the interface notes summarised in this file. |
| `test/` | Behavioural and wire tests (`node:test`). |

## Method names and semantics (for J and E)

`RefundConnector` is constructed once per company-scoped provider:

```ts
const connector = new RefundConnector(provider, { now });
```

| Method | Semantics |
|---|---|
| `read({ paymentId }, context)` | Authoritative read of the original transaction: captured amount and currency, destination with fingerprint, refunded total, remaining refundable balance, provider settlement estimate if it supplies one (`observedAt`, `balanceVersion`). Quote from this, and re-read it before committing. Returns `ok` or `failed` (`payment_not_found`, `invalid_request`, `provider_error`). |
| `execute({ parameters, confirmedParametersDigest }, context)` | Submits the refund. `confirmedParametersDigest` must equal `refundParametersDigest(parameters)`, otherwise the call is rejected as `parameters_mismatch` without touching the provider. `context.operationKey` is used verbatim as the provider's idempotency key. Results: `confirmed` with `externalReference` (the processor refund reference) and `data.state = 'submitted'`; `rejected` (definitive, nothing written); `failed` (provider error, nothing written); `unknown` (may have been applied — reconcile, never report either way). |
| `lookupByOperationKey(operationKey, context)` | Resolves an operation key. `found` carries a shared `OperationLookup` with status `confirmed` (submitted or settled), `in_flight`, `rejected` or `failed`; `not_found` when the provider has no record; `unavailable` when it cannot answer yet. |
| `readSettlement(refundReference, context)` | The processor's state for one refund: `submitted`, `settled` or `failed`, with `settledAt`/`failedAt`/`failure` when the processor reports them. This is the evidence a refund completed. |
| `guarantees` | `{ connectorId, idempotentWrite, lookupSupported }` re-published from the provider adapter; `planOperationRetry` consumes it. |
| `refundParametersDigest(parameters)` | `sha256(canonicalJson(parameters))` using the shared canonical encoding — the value to bind confirmations, approvals and operations to. |
| `refundOperationKey({ caseId, proposalId })` | Deterministic key derived only from identifiers that exist before dispatch, so every channel and retry computes the same key. Callers may supply their own key; it must never include timestamps, channel names or attempt numbers. |
| `createSandboxRefundProvider({ payments, now, guarantees })` | The fake; `control` exposes `failNextSubmission`, `settle`, `fail`, `changeDestination`, `applyExternalRefund`, `refundableFor`, `refundsFor`, `submissionAttempts`. |
| `handleRefundConnectorRequest(connector, request)` | Validates a `connector-request` document and returns a `connector-response`. `execute` requires `operationKey` and `parametersDigest`; `lookup` requires `operationKey`; anything else is a `read` whose payload carries `paymentId`. An unparsable document throws. |

## Submission versus settlement

These are different facts and the connector keeps them apart:

- **Submission** — `execute` returned `confirmed`. The processor accepted the refund
  instruction and issued a reference; the money has not moved. The customer may be told
  "submitted, settlement pending" and quoted a settlement estimate only if
  `read`/`execute` carried one from the provider.
- **Settlement** — `readSettlement` (or a lookup that reports `settled`) establishes the
  processor's report that funds moved. Only then may a reply claim the refund is complete,
  and only then is the request resolvable as a verified resolution.

`RefundSubmission.state` is typed as the literal `'submitted'`, so no call site can treat
an execution result as settlement evidence. `remainingRefundable` in the submission is the
balance the provider returned at commit time, not a client-side subtraction.

The balance, currency and destination are re-checked by the provider inside the commit:
the connector binds the customer's confirmed digest, and the provider rejects a currency
mismatch, a destination that is no longer the original transaction's destination, and an
amount above the remaining refundable balance. A balance that moved after the quote is
therefore caught at the write, not trusted from the read.

## Provider port

`RefundProvider` (`provider.ts`) is the concrete port. A real adapter implements four
methods — `readOriginalTransaction`, `submitRefund`, `lookupByOperationKey`,
`readRefundSettlement` — and declares `guarantees`. `submitRefund` must, atomically:
deduplicate on `operationKey` and return the recorded outcome; reject an unknown
transaction, a currency mismatch, a destination mismatch and an amount above the remaining
refundable balance; otherwise record the refund as `submitted`. It must answer `unknown`
for any attempt whose outcome it cannot establish, and its lookup must report `in_flight`
rather than `not_found` while a submission is unresolved.

`guarantees.idempotentWrite` must be `true` only when the provider documents durable
idempotency keys. The sandbox fake declares `{ idempotentWrite: false, lookupSupported:
true }`, which is the same pair recorded on the shared `payments-sandbox` operation
fixture, because its deduplication does not survive a process restart. A test asserts that
the connector re-publishes exactly those guarantees, so the fixture and this package cannot
disagree.

## Verification

Reproduce on this branch (the local workspace link below is temporary and is not part of
the commit; the dependency wiring is J's):

```sh
pnpm install --frozen-lockfile
pnpm --filter @teekirol/shared-types build
mkdir -p packages/integrations/node_modules/@teekirol
ln -sfn ../../../shared-types packages/integrations/node_modules/@teekirol/shared-types
pnpm --filter @teekirol/integrations typecheck
pnpm --filter @teekirol/integrations build
node --test packages/integrations/dist/refund/test/
```

Current result: `27 tests, 27 pass`. The suite covers the successful submission, dedup on a
repeated operation key (including two deliveries at once), two different confirmations
racing for one balance, a balance changed by an out-of-band refund, a rejected destination
both supplied and changed after confirmation, a currency mismatch, a timeout after the
write reconciled by lookup without a second refund, a timeout before the write, a transport
failure, a declined refund, malformed parameters that never reach the provider, a stale
confirmation digest, company scoping, settlement and failure after submission, and
wire-level compliance with the published schemas.

Fixture tests read `packages/shared-types/fixtures/v1` directly: the confirmed parameter
set reproduces `sha256:92a122e1…` from `case-snapshot.refund-awaiting-approval`, and the
changed-amount fixture reproduces the new proposal/decision digest while not matching the
older approval digest, so a changed amount invalidates prior authorisation.

## Wiring needed from J

1. Add `@teekirol/shared-types` (workspace) to `packages/integrations/package.json`
   dependencies; this package imports it and does not declare it, because common manifests
   are centrally owned. Ensure `^build` runs first (turbo already does).
2. Publish the subpath in `packages/integrations/package.json`, e.g.
   `"exports": { "./refund": { "types": "./dist/refund/index.d.ts", "default": "./dist/refund/index.js" } }`,
   or re-export from `src/index.ts`, which this assignment does not edit.
3. Add the package `test` script, and split test compilation out of the build: today
   `tsconfig.json` includes `src`, so `dist/refund/test` is emitted with the library.
4. Register `RefundConnector` for `refund.issue` in the execution layer (E) with the
   provider adapter and the company's connector id; `execute` must be given the confirmed
   digest from the proposal and the operation key from the claimed operation.
5. Wire `handleRefundConnectorRequest` only if an out-of-process caller needs it; in-process
   dispatch should call the connector directly.

## Caveats and follow-ups

- **Retry planning after reconciliation (E/ A).** `planOperationRetry` returns
  `reconcile_first` for a `failed` operation when `idempotentWrite` is false, even when the
  failure came from a reconciliation that established nothing was written. With the
  conservative refund guarantees that path does not terminate on its own; E needs an
  explicit "reconciled as not applied, dispatch with the same key" step, or A needs a
  status detail that says so.
- **Settlement polling** is not scheduled here. Something in J's composition root must poll
  `readSettlement` for submitted refunds and stop when a terminal state is read; until then
  the customer-visible outcome stays "submitted".
- **Destination kinds** other than `original_payment_method` are modelled and rejected by
  the fake. A provider that supports paying a bank account must add its own account
  validation; the connector's rule — pay only the transaction's authoritative destination —
  is deliberate and should not be relaxed for convenience.
- **The fake's dedup store is in memory.** A restart loses it, which is why the guarantees
  declare `idempotentWrite: false`. Do not use the fake to argue that a real provider is
  idempotent.
- **`settlementEstimate`** is only ever passed through from the provider. If a provider
  supplies none, no timing promise may be made to the customer; a test pins that.
