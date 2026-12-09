# @teekirol/shared-types

Versioned contracts for the teekirol concierge, shared by the TypeScript services, the
web app and the Python AI service. Contracts version `1.0`; the major version is part of
every document, every schema path and every fixture path.

```text
schemas/v1/    JSON Schema 2020-12 documents — the cross-language wire contract
fixtures/v1/   shared example documents, each with an expected verdict
src/           zod schemas, digests, connector and repository interfaces
test/          TypeScript verification of the fixtures and the contract helpers
tools/         Python runtime verification and the fixture generator (stdlib only)
```

## Contract documents

| Document | zod schema | Purpose |
|---|---|---|
| `actor` | `authenticatedActorSchema` | A verified actor and the resources it may act on. Contact evidence alone never grants authority. |
| `inbound-message` | `inboundMessageSchema` | One normalised inbound message with its delivery key, case link and consent. |
| `inbound-message-batch` | `inboundMessageBatchSchema` | A group of deliveries, used to reject duplicate delivery before any case event is written. |
| `outbound-message` | `outboundMessageSchema` | A customer reply plus the `resolutionClaim` it makes: answered from a record, action confirmed, still pending, or next step. |
| `verification` | `verificationSchema` | A scoped verification attempt with level, attempt limits, expiry and `secretsRecorded: false`. |
| `action-proposal` | `actionProposalSchema` | A typed action with the parameters a customer would confirm and their digest. |
| `confirmation` | `confirmationSchema` | Confirmed parameters bound to a proposal by digest, with the material effects explained first. |
| `policy-decision` | `policyDecisionSchema` | `allow` / `deny` / `require_approval` / `review` with the policy version, reason, conflicts and approval requirement. |
| `approval` | `approvalSchema` | An approval request bound to the same digest, with the operator's decision. |
| `operation` | `operationSchema` | One logical write, its idempotency key, attempts and status. |
| `handoff` | `handoffSchema` | Operator transfer carrying request, verification status, decision, attempted operations and next step. |
| `case` | `caseSchema` | The request, verified participants, linked channels, decisions, owner and pending actions. |
| `case-snapshot` | `caseSnapshotSchema` | The aggregate the invariants are checked against; the shape an execution snapshot should be readable as. |
| `connector-request` / `connector-response` | `connectorRequestSchema`, `connectorResponseSchema` | Read, execute and lookup calls, and their typed results. |
| `audit-event` | `auditEventSchema` | Append-only records that let an operator reconstruct who authorised what. |

Every document is closed (`additionalProperties: false` / `.strict()`): adding a field is
a contract change, not an accident.

## Rules the contracts encode

- **Unknown is not a rejection.** `operation.status = "unknown"` and
  `connector-response.status = "unknown"` mean the write may have been applied. They
  require reconciliation through the connector's lookup and are never retried blindly.
  `rejected` means nothing was written and carries no reference. `planOperationRetry`
  and `reconcileOperation` implement this decision table.
- **Confirmations and approvals are bound by digest.** `parametersDigest` is
  `sha256(canonicalJson(parameters))`. Changing an amount, a slot or a destination
  invalidates every earlier confirmation and approval.
- **A reply cannot invent success.** `resolutionClaim.kind = "action_confirmed"` requires
  the backend `externalReference`. Submitted-but-unsettled work is `pending_update`, so a
  refund can be reported as submitted while settlement is pending.
- **Verification is scoped and expires.** `verificationAuthorizes` requires a succeeded
  attempt, the exact action, and a time before `expiresAt`.
- **Secrets stay out of records.** `verification.secretsRecorded` may only be `false`, and
  both runtimes reject any document carrying keys such as `otp`, `pin`, `password` or a
  full card number (`findVerificationSecrets`).
- **Handoff pauses automation.** An accepted or in-progress handoff requires
  `automationPaused` and an operator-owned case.
- **Channels are linked through verification.** A channel may only be linked to a case via
  a verified participant, so a shared phone or inbox cannot retrieve the case.
- **One operation key per logical write.** Every attempt reuses the operation key, and a
  case never holds two operations with the same key.

### Canonical JSON

Keys are printable ASCII and sorted by code unit, numbers are safe integers (`±(2^53-1)`,
the range both runtimes hold exactly), strings are well-formed UTF-16 so they have a
single UTF-8 encoding, arrays are dense, only plain objects may be encoded and `null` is
not allowed. There is no insignificant whitespace and no Unicode normalisation, so the
NFC and NFD spellings of one visible word are different parameters. `src/digest.ts` and
`tools/contracts.py` implement the same encoding and reject the same values; the fixtures
pin the result, so a divergence fails verification.

SHA-256 comes from `@noble/hashes`, an audited implementation that is synchronous and
runs in the browser, so `sha256Hex` and `parametersDigest` keep their signatures and the
web app can import the schemas without a Node built-in.

## Connector interfaces

`ReadConnector`, `ExecuteConnector` and `OperationLookupConnector` in `src/connector.ts`
are the boundary a workflow may use. `ExecuteConnector` requires an operation key and
publishes its `idempotentWrite` and `lookupSupported` guarantees; `OperationLookupConnector`
resolves a timeout or a crash after dispatch. `executionResultFromResponse` maps a wire
response onto the result union so a timeout or a body without a reference becomes
`unknown`, never `rejected` or `confirmed`.

## Transaction-safe repository boundaries

`src/repository.ts` defines the only places a write may start. Each method is intended to
be a single statement or conditional update inside one transaction, not a read followed by
a write:

- `InboundDeliveryRepository.recordDelivery` — unique on company, channel, address and
  delivery id; a repeat returns `duplicate` and appends nothing.
- `OperationRepository.claimDispatch` — atomic claim on the operation key, with an
  `expectedStatus`; a second channel gets `already_claimed`, so concurrent confirmations
  produce at most one dispatch.
- `CaseOwnershipRepository.claim` / `release` — conditional on `claimVersion`, so an
  operator claim and an automated dispatch cannot both win, and pausing automation happens
  in the same transition.
- `TransactionScope` groups cases, deliveries, ownership, operations and audit for one
  company, so a company boundary is a parameter of the transaction, not a filter someone
  can forget.

`evaluateDispatchGuard` is the pre-dispatch checklist and is evaluated inside that
transaction: company coherence, ownership and handoff, identity assurance, scoped
verification validity, authority over the resource, confirmation binding, policy outcome
and approval, operation digest, terminal status and unknown outcome. It also binds each
record to this write: the verification to this company, case, workflow and subject actor;
the confirmation to the authenticated customer who is a participant on the case; the
decision and approval to this case, proposal, action and exact parameter digest, with the
decision the case records as its current one. An approval only counts when it is the
approval for that decision, from the required approver role, and before `validUntil`. A
proposal whose parameters name a resource id the verification does not cover is refused
here; a proposal that names no resource is left to the connector mapping, which validates
the concrete id. Booking pilot order: accept delivery → establish identity → read live
facts → propose and confirm → evaluate policy → claim the operation → dispatch → record
the result and reference → reply, with handoff taking the case at any point.

## Verification

```sh
npm run typecheck      # tsc over src
npm test               # compiles src + test, then node --test
npm run test:fixtures  # python3 tools/verify_fixtures.py
npm run fixtures:generate  # rewrites fixtures/v1 from tools/generate_fixtures.py
```

The TypeScript tests check every fixture three ways: against the published JSON Schema,
against the zod schemas consumers use, and against the cross-field rules. The zod and JSON
Schema verdicts must agree, and zod property and required sets are compared with each
schema so the two hand-maintained definitions cannot drift silently. The Python verifier
runs the same manifest through `tools/contracts.py` and `tools/semantic.py`, which use only
the standard library. An invalid fixture names the check it must trip, so both runtimes
have to reject it for the intended reason.

## Changing a contract

1. Add or change the JSON Schema in `schemas/v1`, the matching zod schema in `src`, and the
   same rule code in both runtimes if the change is cross-field.
2. Add the fixture in `tools/generate_fixtures.py` (valid, or invalid with the expected
   code) and regenerate.
3. Run `npm test` and `npm run test:fixtures`. Both must pass before the change merges, so
   sibling branches consume a fixture that two runtimes already reject or accept.

A change that removes or renames a field is a new major (`schemas/v2`); `2.0` documents are
rejected by `assertSupportedContractVersion`.

## Not in this package

Persistence, connectors, channel adapters, policy evaluation, execution and operator UI are
owned by their assignments; this package defines their shared vocabulary and the invariants
they must uphold. Fixtures are contract evidence only: they are not provider sandbox
evidence, and no fixture represents a real backend response.
