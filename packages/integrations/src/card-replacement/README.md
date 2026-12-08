# Card replacement connector (`replace_card`)

A provider-neutral connector for issuing a replacement card, plus a scoped fixture fake that
serves it. It is assignment **G-card replacement** and owns only this directory. Contracts are
consumed from `@teekirol/shared-types` (assignment A); nothing here restates or forks them.

**Evidence status: fixture only.** No card issuer has been selected for the pilot, so every
card, destination, fee and delivery window in this package is invented. Nothing below is
provider evidence, and no assertion in this repository should be quoted as an issuer sandbox
result.

## Files

| File | Contents |
|---|---|
| `types.ts` | Masked card, approved destination, previous-card outcome, delivery estimate, quote, parameters, read model, receipt. |
| `parameters.ts` | Strict parser for the confirmed parameters, mask validation, digest helpers. |
| `quote.ts` | Priced offer composition, material effects, delivery line, money and date formatting. |
| `connector.ts` | The port (`CardReplacementConnector`), guarantees and the error-code table. |
| `fixtures.ts` | Two concrete cardholders in separate companies, with fee schedules and states. |
| `fixture-fake.ts` | In-memory scoped issuer implementing the port, with failure and re-pricing controls. |
| `test/` | 38 behavioural and contract tests. |

## The port a coordinator uses

```ts
import type { CardReplacementConnector } from '@teekirol/integrations';

const connector = createFixtureCardReplacementConnector({ clock });
```

`CardReplacementConnector` extends A's `ReadConnector`, `ExecuteConnector` and
`OperationLookupConnector`, so the result types are A's result unions. Three methods:

### `read(request, context)`

```ts
read(
  { accountRef, selection?: { cardRef, addressRef, reason } },
  { companyId, caseId, correlationId },
): Promise<CardReplacementReadResult>   // ok | failed
```

- Returns every card the customer may choose as a **mask only** (`•••• •••• •••• 4242`) and
  every destination as an **approved reference** (`addressRef` plus a short non-identifying
  label). It never returns a street address, a full card number or issuer credential.
- Without a `selection` the result is the candidate list and `quote: null`.
- With a complete `selection` it returns a `CardReplacementQuote`: the exact parameters the
  customer would confirm, their digest, the fee, the material effects, the issuer's
  previous-card outcome, the delivery estimate or `null`, and the quote's expiry.
- Failures are `scope_not_authorised` (request is not for this company and case),
  `account_not_authorised`, `card_not_authorised`, `card_not_replaceable`,
  `address_not_approved`, `secret_in_parameters`.

Use this read immediately before proposing: the fee and every mutable fact it returns are
re-read again inside `execute`, so a stale quote is refused instead of submitted.

### `execute(request, context)`

```ts
execute(
  { quoteId, parameters, parametersDigest },
  { companyId, caseId, correlationId, operationKey },
): Promise<CardReplacementExecutionResult>  // confirmed | rejected | failed | unknown
```

`parameters` is exactly `quote.parameters`: `accountRef`, `cardRef`, `maskedPan`,
`addressRef`, `reason`, `feeMinor`, `currency`. `parametersDigest` is
`parametersDigest(parameters)` from A and must equal the quote's digest.

Refusals, in the order they are evaluated:

1. `scope_not_authorised` — the request is not for the company and case this connector is
   scoped to.
2. `secret_in_parameters` / `invalid_request` / `unmasked_card_reference` — the request
   carried a verification secret, a full card number, an unknown parameter or a bad operation
   key.
3. `account_not_authorised` — `parameters.accountRef` is not this scope's account.
4. `parameters_digest_mismatch` — the digest does not bind the parameters that were sent.
5. `unknown_quote` — this scope never issued that quote id.
6. `quote_expired` — past the expiry the issuer gave the quote.
7. `card_not_authorised` / `card_selection_mismatch` / `card_not_replaceable` — the card is
   not on this account, the mask shown to the customer does not identify the selected card,
   or the issuer reports it cancelled.
8. `address_not_approved` — the destination is not approved for this account right now.
9. `quote_parameters_mismatch` — the parameters are valid but differ from the quoted ones.
10. `quote_superseded` — the fee or a material effect changed after the quote was shown.

`confirmed` carries `externalReference` (the issuer order reference) and a
`CardReplacementReceipt`. `unknown` means the order may exist: reconcile with
`lookupByOperationKey` before any retry. `rejected` and `failed` never carry a reference.

### `lookupByOperationKey(operationKey, context)`

```ts
lookupByOperationKey(operationKey, { companyId, caseId, correlationId }):
  Promise<CardReplacementLookupResult>  // found | not_found | unavailable
```

- `found` reports `{ found: true, operationKey, status: 'confirmed', externalReference }`.
- `not_found` means no order exists for that key, so the write did not land.
- `unavailable` means the outcome is still unknown (`lookup_unavailable`,
  `lookup_not_supported`, `scope_not_authorised`); leave the operation pending.

## What the quote binds, and what it does not

| Fact | Bound by | If it changes after the quote |
|---|---|---|
| Masked card selection | parameters digest (`cardRef` + `maskedPan`) | refused: `card_selection_mismatch` or `quote_parameters_mismatch` |
| Approved destination | parameters digest (`addressRef`) | refused: `address_not_approved` |
| Reason and fee | parameters digest, re-compared with the issuer's current fee | refused: `quote_superseded` |
| What happens to the existing card | `quote.materialEffects`, re-compared at execute | refused: `quote_superseded` |
| Delivery estimate | not bound; re-read and reported from the issuer | execution proceeds and reports the current window |
| Quote validity | `expiresAt` | refused: `quote_expired` |

`quote.materialEffects` is the subset a confirmation should copy into
`confirmation.materialEffects` (A requires 1–10 explanations): the fee, the previous-card
outcome and the destination. `quote.effects` is those three lines plus the delivery line.

## Previous card and delivery estimate: only as the issuer gives them

- `PreviousCardDisposition` is a discriminated union. `confirmed: true` carries the issuer's
  own status (`blocked_on_issue`, `cancelled_on_issue`, `active_until_activation`) and its
  wording; `confirmed: false` carries `reason: 'issuer_did_not_report'`. The effects text then
  says the issuer has not confirmed, instead of assuming the old card is blocked.
- `deliveryEstimate` is `DeliveryEstimate | null` on the quote **and** the receipt. `null`
  means the issuer gave none; nothing derives one from the carrier, the fee or the reason. A
  coordinator must handle `null` explicitly, so a customer reply cannot invent a window.

## Concurrency and retry guarantees

The fixture is a single in-memory instance; it makes no durability claim.

| Guarantee | Fixture | A real issuer adapter must |
|---|---|---|
| `idempotentWrite` | claimed `true`: a repeat of the same operation key returns the original order (`replayed: true`) and places nothing | confirm the provider deduplicates the operation key, or declare `false` |
| `lookupSupported` | claimed `true`: `lookupByOperationKey` resolves a timed-out write | confirm a status-by-key endpoint exists, or declare `false` |
| Concurrent dispatch | not modelled: no lock, no transaction | rely on the operation claim in the database, never on the connector |
| Retry safety | with `idempotentWrite: false` a repeated key places a **second** order | treat a repeat as a second write and refuse it in the execution engine |

Retry decisions remain A's `planOperationRetry` and the operation claim in the persistence
layer. `cardReplacementErrorDisposition(code)` in `connector.ts` is an advisory map from this
connector's codes to `retry_allowed` / `proposal_required` / `reconciliation_required`;
`CARD_REPLACEMENT_ERROR_CODES` is the readable table.

## The fixture and its scenario controls

`CARD_REPLACEMENT_FIXTURE` has two scopes:

- **Cardholder A** (`acct_fx_a_1001`, company `4f3d2c1b-…`): three cards — two active
  (`4242`, `1881`) and one cancelled (`7003`); an approved home destination and a removed work
  destination; fees AUD 12.00 for `lost`/`damaged` and AUD 0.00 for `stolen`/`expired`; the
  issuer confirms the old card is blocked on issue; a delivery window of 9–12 March 2026.
- **Cardholder B** (`acct_fx_b_2002`, another company) with one card, no delivery estimate and
  no issuer-confirmed previous-card outcome — the absence cases.

`CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST` pins the digest of the default selection. The value is
produced by both `parametersDigest` here and `parameters_digest` in
`packages/shared-types/tools/contracts.py`, and the test fails if either encoder drifts.

Test and acceptance-suite controls on the fake (no production equivalent):

| Control | Simulates |
|---|---|
| `setFee(accountRef, reason, fee)` | issuer re-prices after the quote |
| `setAddressStatus(accountRef, addressRef, status)` | destination withdrawn or re-approved |
| `setCardStatus(accountRef, cardRef, status)` | card cancelled by the issuer |
| `setPreviousCardOutcome(accountRef, outcome)` | issuer changes or withdraws its old-card answer |
| `setDeliveryEstimate(accountRef, estimate \| null)` | estimate moved, or none provided |
| `enqueueExecuteFault(accountRef, fault)` | `issuer_rejection`, `timeout_after_apply`, `timeout_before_apply`, `transport_failure` |
| `enqueueLookupFault(accountRef, fault)` | lookup endpoint unavailable |
| `quotes(accountRef?)`, `orders(accountRef?)` | prove one quote, one order, one reference |

## Wiring for the integration assignment (J)

This package deliberately does not edit `packages/integrations/package.json`,
`packages/integrations/src/index.ts` or the lockfile. What is needed:

1. `packages/integrations/package.json`: add `"@teekirol/shared-types": "workspace:*"` to
   `dependencies`, and a test script:
   `"test": "tsc -p src/card-replacement/tsconfig.test.json && node --test dist/card-replacement-test/src/card-replacement/test"`.
2. `packages/integrations/src/index.ts`: `export * from './card-replacement/index.js';`
3. Exclude the test folder from the build output so `dist` carries no tests, for example
   `"exclude": ["src/**/test"]` in `packages/integrations/tsconfig.json`. The build typechecks
   today with the tests included, but they would be emitted.
4. Sibling workflow adapters (`booking`, `refund`) add their own `src/<workflow>` directory and
   their own export line; the only shared files are the two above, which is why they are J's.
5. Compose one connector instance per company configuration and pass it to the execution
   engine. Map its results onto A's wire documents: `connector-request` for the call,
   `connector-response` for the result, then `executionResultFromResponse` so a timeout can
   never become a rejection.

Verification commands used for this package (run from the repository root, with
`@teekirol/shared-types` built and resolvable):

```sh
npx tsc -p packages/integrations/src/card-replacement/tsconfig.test.json
node --test packages/integrations/dist/card-replacement-test/src/card-replacement/test
npx tsc -p packages/integrations/tsconfig.json --noEmit
```

## What this package does not prove

- No issuer sandbox call has been made: no credential, sandbox account or provider has been
  selected, so the guarantees above are the fixture's claims, not an issuer's.
- Fee amounts, delivery windows and old-card behaviour are invented.
- Nothing here performs identity verification, policy, approval or operation claiming; those
  are C, D, E and B. This connector assumes `execute` is only called after those succeeded.
