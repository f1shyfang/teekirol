# @teekirol/db

Prisma schema, migrations and company-scoped repositories for the concierge case
store. Owned by assignment B; consumed by C (identity), D (policy/approvals), E
(execution), I (handoff) and J (composition root).

The package implements the repository boundaries published in
`@teekirol/shared-types` (`TransactionScope`, `CaseRepository`,
`InboundDeliveryRepository`, `OperationRepository`, `CaseOwnershipRepository`,
`AuditRepository`) and adds the repositories those interfaces do not cover yet
(messages, verifications, policy versions, approval decisions, handoffs,
proposal reads). Every document it writes or reads is parsed against the shared
v1 schemas.

## What is preserved

`Workflow`, `Execution` and `Trace` are untouched: the migration adds no column,
index or constraint to them, and the suite compares their schema signature before
and after migrating a database that already holds rows. The one schema edit on an
existing model is the inverse relation `Execution.operations`, which exists so an
`Operation` can point at the execution that dispatched it; it adds no column and
no record.

## Migration

```sh
prisma migrate deploy          # apply (CI, production)
prisma migrate dev             # develop, with a shadow database
```

`prisma/migrations/20261208064032_add_concierge_case_store` is additive:
`CREATE TYPE`/`CREATE TABLE`, indexes, and one foreign key
`Operation.executionId → Execution.id ON DELETE SET NULL`. `prisma migrate diff
--from-migrations … --to-schema-datamodel` reports an empty migration, so
`migrate dev` will not generate drift.

## Tables and the rules they enforce

| Table | Rule the database enforces |
|---|---|
| `Company` | root of the company scope; every case, policy version and delivery belongs to one |
| `ServiceCase` | `UNIQUE (companyId, caseId)`; `claimVersion` is the ownership concurrency token |
| `CaseParticipant`, `CaseLinkedChannel`, `CaseMessage`, `VerificationRecord`, `ActionProposalRecord`, `PolicyDecisionRecord`, `ApprovalRecord`, `Operation`, `HandoffRecord`, `AuditEventRecord` | composite FK `(companyId, caseId) → ServiceCase` (or `(companyId, proposalId) → ActionProposalRecord`), so a row from another company cannot be attached |
| `InboundDelivery` | `PRIMARY KEY (companyId, channel, address, deliveryId)` — one accepted delivery per provider event, per company |
| `Operation` | `UNIQUE (companyId, operationKey)` — one logical write per key; `UNIQUE (companyId, operationId)` for company-scoped ids |
| `OperationAttempt` | `PRIMARY KEY (operationId, attemptNumber)`; the row must reuse the operation's key |
| `ConfirmationRecord` | `UNIQUE (companyId, proposalId, parametersDigest)` and an insert that selects from the proposal's current digest |
| `ApprovalRecord` | `UNIQUE (companyId, proposalId)` and an insert bound to the proposal digest |
| `PolicyVersionRecord` | `PRIMARY KEY (companyId, policyId, version)`; versions are immutable |

Contract enum domains are Prisma enums, so PostgreSQL rejects a status the
contracts do not define. Action kinds are stored with their contract spelling
(`booking.update`); only the TypeScript client identifier differs
(`booking_update`), and `src/contract.ts` maps both directions totally.
Free-form kinds (proposal author, approval requester, message content type, consent
status) are text and are validated by the contract schemas on write and read.

## Repository API

```ts
import { PrismaClient } from '@prisma/client';
import { createConciergeStore } from '@teekirol/db';

const store = createConciergeStore({ prisma: new PrismaClient() });

await store.transaction(companyId, async (scope) => {
  const outcome = await scope.messages.recordInbound(inboundMessage);
  if (outcome.kind === 'duplicate') return;
  // …identity, proposal, policy, claim, dispatch, reply
});
```

`transaction(companyId, work)` opens one PostgreSQL transaction (READ COMMITTED,
20 s timeout), binds every repository to that company, and commits when `work`
returns. Throwing rolls back, so a deduplicated delivery that is not followed by a
message leaves no row. Every method also re-checks the company on its arguments and
throws `company_scope` before touching the database; a record that belongs to
another company is indistinguishable from one that does not exist.

Errors are `ConciergePersistenceError` with a `code`:
`not_found`, `conflict`, `contract_violation`, `claim_lost`, `company_scope`,
`stale`, `forbidden`.

### Store-level reads

| Method | Semantics |
|---|---|
| `store.readCase(companyId, caseId)` | the case aggregate or `null` |
| `store.listCases(companyId, filter)` | operator queue (`status`, `workflow`, `ownerKind`, `limit`), newest activity first |
| `store.ensureCompany({ companyId, name })` | create or rename the scope row |
| `store.disconnect()` | close the pool |

### Transaction scope

| Repository | Methods |
|---|---|
| `cases` | `findById`, `insert`, `updateStatus`, `linkChannel`, `recordProposal`, `recordConfirmation`, `recordDecision`, `recordApproval`, `recordHandoff`, `recordConfirmedStep`, `listIds` |
| `deliveries` | `recordDelivery` |
| `messages` | `recordInbound`, `recordOutbound`, `listForCase`, `findById` |
| `ownership` | `claim`, `release` |
| `operations` | `create`, `findById`, `findByOperationKey`, `claimDispatch`, `recordAttemptResult`, `recordLookup`, `linkExecution`, `loadDispatchRecords` |
| `verifications` | `record`, `findById`, `findForCase`, `settle` |
| `policies` | `recordVersion`, `findVersion`, `listEffective`, `listForCompany` |
| `approvals` | `decide`, `findById`, `findForProposal`, `listPending` |
| `handoffs` | `findActive`, `findById`, `listForCase`, `updateStatus` |
| `proposals` | `findById`, `findForCase` |
| `audit` | `append`, `listForCase` |
| `context` | `{ transactionId, companyId, startedAt }` |

## Transitions that matter for wiring (J, C, D, E, I)

1. **Accept a delivery.** `messages.recordInbound(message)` deduplicates and
   appends in one statement pair. `accepted` means this call created the row;
   `duplicate` means the delivery (or the message id) was already recorded and
   nothing was appended — stop, do not reply again. `deliveries.recordDelivery`
   is the same check without the transcript append.
2. **Resume a case.** `cases.findById` returns the aggregate the contracts
   describe, including `lastConfirmedStep`, `verification` and `pendingActions`.
   `cases.linkChannel` attaches a channel only through a `succeeded`, unexpired
   verification of that same case; otherwise it throws `contract_violation`.
3. **Propose and confirm.** `cases.recordProposal` stores the parameters and their
   digest (it recomputes the digest and refuses a mismatch).
   `cases.recordConfirmation` only stores a confirmation whose digest equals the
   proposal's current digest; two channels confirming the same parameters at the
   same time resolve to one stored confirmation, and both calls return it.
4. **Decide policy.** `policies.listEffective(companyId, at, action)` returns every
   enabled version in force; more than one match for an action is D's
   "conflicting rules" case, none is "missing rule". Record the outcome with
   `cases.recordDecision`; the decision is refused unless it was evaluated for the
   proposal's current digest and action.
5. **Approve.** `cases.recordApproval` stores at most one approval per proposal,
   bound to the proposal digest; re-requesting resets it to `pending` and clears the
   previous decision. `approvals.decide` only writes while the approval is `pending`
   and still matches the proposal; an operator who saw different parameters gets
   `stale`, and the old approval never authorises the new parameters.
6. **Dispatch.** `operations.create` (one key per logical write) →
   `operations.loadDispatchRecords` → `evaluateDispatchGuard` from
   `@teekirol/shared-types` → `operations.claimDispatch` →
   `operations.recordAttemptResult` → `cases.recordConfirmedStep` and `audit.append`.
   `claimDispatch` moves the operation to `in_flight`/`dispatched` and returns a
   `claimToken`; `recordAttemptResult` requires that token and the same operation
   key. The claim is a single conditional UPDATE whose predicate covers expected
   status, terminal status, unknown/reconciliation, live lease, automation pause and
   any active handoff. The loser of a race gets `already_claimed` with the winner's
   `claimedAt`/`claimedBy`, never a second dispatch.
7. **Recover.** A timeout after the request reached the provider is
   `recordAttemptResult({ status: 'unknown', statusDetail: 'timeout_after_write',
   requiresReconciliation: true })`. Claims stay blocked until
   `recordLookup` reconciles through the connector; a lookup never re-opens a
   decided operation. A crashed claim (expired lease, no attempt) may be retaken; if
   an attempt exists, the operation must be reconciled instead.
8. **Handoff.** `cases.recordHandoff` pauses automation as part of the same
   transaction; `handoffs.updateStatus` accepts/completes/cancels and resumes
   automation once no handoff is active. `ownership.claim` gives the operator the
   case (`claimVersion + 1`, automation paused); `ownership.release` is refused
   while a handoff is still active, so automation cannot resume underneath an
   operator.
9. **Audit.** `audit.append` is idempotent per `eventId` and refuses a case from
   another company; `audit.listForCase` returns events in occurrence order.

## Contract compatibility

- Documents are parsed with the shared schemas on read; a row that drifted fails as
  `contract_violation` instead of reaching a reply. The suite round-trips the
  published fixtures (`case-snapshot.booking-confirmed`,
  `case-snapshot.refund-awaiting-approval`, inbound/outbound messages, audit event,
  approvals, handoff) through the store and compares the result to the fixture.
- `case.pendingActions` lists every operation the case holds, ordered by
  `requestedAt`, capped at the contract's 20. That matches A's fixtures, which
  include a confirmed operation there; filter on `status` if a caller needs only
  unresolved work.
- `case.verification` is a denormalised summary kept in step by `cases.insert`,
  `verifications.settle` and `cases.recordConfirmedStep`; the full record lives in
  `VerificationRecord` (never containing secrets).
- Policy versions have no contract document; `PolicyVersionView` is this package's
  shape and `config` / `approvalRequirement` stay opaque JSON for D.
- `loadDispatchRecords` returns exactly the inputs `DispatchContext` needs except
  the authenticated actor, which C supplies from the session.

## Verification

```sh
npm run typecheck                 # tsc over src
npm run test:unit                 # no database required
npm run verify:postgres           # isolated Docker container: migrate + both suites
TEST_DATABASE_URL=… npm run test:postgres   # against an existing migrated database
```

`scripts/verify-postgres.sh` starts `postgres:16-alpine` under a random container
name on a random loopback port, applies the pre-existing migration, inserts a
workflow, an execution and two traces, applies the concierge migration, compares the
column signature of `Workflow`/`Execution`/`Trace` before and after, checks that the
seeded rows are intact, and then runs both suites. `KEEP=1` leaves the container
running. Nothing outside `127.0.0.1` and local Docker is used.

The PostgreSQL suite covers: fixture round-trips, duplicate delivery (sequential and
concurrent), outbound replay, operation-key uniqueness, two concurrent
confirmations, channel linking rules, audit idempotency and order, company-scoped
reads and inserts, concurrent dispatch claims, terminal/unknown blocking, crashed
claim recovery, handoff interlock, ownership race, approval invalidation, the shared
dispatch guard over persisted records, and the pre-existing table/row preservation.

## Caveats and follow-on wiring

- **Lockfile.** `package.json` now depends on `@teekirol/shared-types`
  (`workspace:*`). J owns the shared manifest and lockfile, so run `pnpm install`
  once on the integration branch; until then `scripts/verify-postgres.sh` creates a
  gitignored `node_modules/@teekirol/shared-types` symlink as a local fallback.
- **Client generation.** `build`, `test` and `test:postgres` need
  `prisma generate` first, exactly like the existing `db:generate` workflow. Turbo's
  `test` depends on `^build`, which runs it.
- **No `@types/node`.** The package declares the two Node built-ins it uses
  (`node:crypto`, and the test runner modules) in ambient `.d.ts` files, the same
  approach `@teekirol/shared-types` takes, because shared manifests are owned
  centrally.
- **`store.listCases`** assembles each case with its children (a bounded N+1). It is
  sized for an operator queue; a reporting query should read the tables directly.
- **Actors are not a table.** Authenticated actors come from C and are passed to
  `evaluateDispatchGuard` in memory; `CaseParticipant.actorId` and audit `actorId`
  record which actor was involved.
- **Not in this package:** channel adapters, connectors, policy evaluation, dispatch
  loop, operator UI, and the Nest wiring. `claimDispatch` decides only what the
  database can prove; authority, identity and policy are the guard's job.
- **Claim lease** defaults to 60 s (`createConciergeStore({ claimLeaseMs })` to
  change). Retaking an expired claim is only allowed before any attempt is recorded,
  so a live provider call is never duplicated.
