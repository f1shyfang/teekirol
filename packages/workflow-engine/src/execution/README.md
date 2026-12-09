# Reliable execution (assignment E)

Dispatch, retries, reconciliation and the handoff interlock. The vocabulary is
`@teekirol/shared-types` (assignment A), used as published: every record written here is
validated against the shared zod schemas, and the shared `evaluateDispatchGuard`,
`planOperationRetry`, `reconcileOperation` and `verificationAuthorizes` helpers are used
rather than reimplemented.

Owned directories:

- `packages/workflow-engine/src/execution` — this package.
- `apps/api/src/operations` — the operator-facing read/reconcile surface.

Not owned and deliberately absent: `packages/workflow-engine/src/index.ts` (J wires the
export), `package.json`, `pnpm-lock.yaml`, the Nest module graph and any scheduler.

## What the dispatch boundary guarantees

```text
prepare ──▶ transaction 1: load ─▶ exact preflight ─▶ claim (CAS + lease) ─▶ project
                                  │
                                  └─ refused: record the block, never call the provider
     ──▶ lease re-read (handoff check) ──▶ provider.execute(operationKey)  [outside any transaction]
     ──▶ transaction 2: record attempt + status + reference + audit + case projection
```

- One operation id and one operation key per logical write. `prepare` is idempotent on the
  key, so a second channel or a retry returns the same operation instead of creating one.
- Everything the write depends on is re-read in the claiming transaction: the actor's
  identity assurance, the scoped verification, authority over the exact resource, the
  case owner and handoff, the policy decision in force, the approval, the confirmation
  digest, and the operation's own digest.
- The provider call happens outside the transaction; the result is recorded in a second
  transaction conditional on the claim token.
- The case keeps a readable trail: `pendingActions`, `lastConfirmedStep` (`dispatched`,
  `outcome_confirmed`, `handoff`) and status, plus append-only audit events
  (`operation_claimed`, `operation_dispatched`, `operation_result_recorded`,
  `operation_reconciled`, `handoff_started`, `handoff_completed`).
- A refused preflight is recorded as `operation_result_recorded` with
  `details.outcome = "blocked"` or `"re_evaluate"`, the precise code and
  `dispatchAttempted: false`. The shared audit kinds are closed, so the outcome is carried
  in `details` rather than in a new kind.

### Unknown is not rejected

| Provider answer | Recorded | Customer-visible meaning |
|---|---|---|
| confirmed with reference | `confirmed` + `externalReference` | the change is applied |
| rejected | `rejected`, no reference | nothing was written; a new confirmation is needed |
| failed | `failed` | the provider refused to apply it |
| timeout / transport / unparsable | `unknown` + `requiresReconciliation` | may have been applied; never reported as success or failure |

An `unknown` outcome is resolved by `lookupByOperationKey` on the same operation key.
If the provider cannot report it, the operation stays `unknown` and `nextStep` is
`manual_review`: nothing is retried on a guess.

### At-most-once under the provider's guarantee

- A repeat reuses the operation key, so a provider with `idempotentWrite` cannot apply it
  twice. Tests assert the fake backend's `appliedWrites` stays at one.
- Without deduplication, recovery asks the provider (`lookupSupported`) instead of
  re-issuing the key. If the provider has no record, the operation is recorded as `failed`
  and a fresh confirmation is required — the only safe answer when a lookup cannot prove
  that nothing was applied.
- A registry or policy change is a re-evaluation, not a reuse: a superseded policy version,
  a disabled action, or a connector that now offers weaker guarantees than the operation was
  prepared with returns `re_evaluate`.

## Preflight checks on top of `evaluateDispatchGuard`

`evaluateExecutionGuard` runs the shared guard first (keeping its `DispatchBlockReason`),
then enforces what a digest or a resource type cannot express:

| Code | Check |
|---|---|
| `resource_binding_mismatch` | the verification scope names the same resource **id** as the typed workflow request (`bookingId`, `paymentId`, `cardId`); a same-type resource is refused |
| `workflow_action_mismatch` | proposal, request and verification agree on workflow and action |
| `verification_subject_mismatch` | `verification.subjectActorId` is the acting actor, whose identity is established |
| `confirmation_subject_mismatch` | the confirmation belongs to the verified subject, or is an operator's on the same parameters |
| `decision_scope_mismatch` | the decision carries this company, case and proposal, and is not dated after the dispatch |
| `approval_scope_mismatch` | the approval carries this company, case, proposal and decision, and the requirement the policy asked for |
| `approval_role_unauthorized` | the deciding operator's role equals the required approver role |
| `approval_expired` | the approval has a validity window and it has not passed |
| `case_status_blocked` | the case is not `handed_off`, `closed` or `resolved` |
| `operation_key_unstable` | every recorded attempt reuses the operation key |

Mutable backend facts are **not** checked here. Availability, refundable balance and card
state are decided by the provider's conditional commit at the moment of the write; this
layer only refuses to send a request that the recorded decisions no longer authorise.

Notes for A/D on the approval checks:

- `approvalAuthorizes` (shared) checks status, proposal and digest. It does not check
  company, case, decision, approver role or expiry, so those are enforced here.
- An approved approval without `authorization.validUntil` is refused, because it cannot be
  shown to be current. **Contract request for A:** make `authorization.validUntil` required
  when `status = "approved"` (or state that an approval without a window never authorises).
- The approver's own identity and `approve` authority are D's approval-time duty. At
  dispatch this layer sees only the recorded role, so it can check the role but not the
  operator's live grants. **Contract request for A/B:** record the approver's actor id so
  the dispatch boundary can re-check authority if the requirement is ever tightened.

## Repository requirements (for B and J)

The store must be durable and company-scoped. `ExecutionStorePort` uses the shared
`TransactionScope` unchanged and adds the methods below. Every method is called inside
`transaction(companyId, work)`; the company is a parameter of the transaction, not a filter.

### Transaction and context

| Method | Required semantics |
|---|---|
| `transaction(companyId, work)` | one database transaction for one company; a row lock or conditional update for ownership and dispatch claims, never read-then-write |
| `ExecutionScope.loadDispatchContext({companyId, operationId, actorId, now})` | read the actor, case, **scoped** verification record (not the case summary), proposal, operation, current decision, approval and handoff **inside** that transaction; return `operation_not_found` / `actor_not_found` / `case_not_found` / `proposal_not_found` rather than throwing |
| `listRecoverableOperations({companyId, staleBefore, limit})` | operations with an unknown outcome, plus non-terminal operations whose lease expired at or before `staleBefore` |

### Operations

| Method | Required semantics |
|---|---|
| `createOperation(operation)` | insert one operation; unique on `(companyId, operationKey)`; a duplicate insert must fail, not overwrite |
| `findById` / `findByOperationKey` | company-scoped reads |
| `claimDispatch({companyId, operationId, claimedBy, claimedAt, expectedStatus, leaseExpiresAt})` | one conditional update: succeeds only when the stored status still equals `expectedStatus` and no live lease is held; returns `claimed` with a fresh `claimToken`, or `already_claimed`, `not_found`, `blocked`. This is the only place a concurrent confirmation is decided |
| `reclaimDispatch({…, expiredClaimToken})` | same, but only when the stored token equals `expiredClaimToken` and its lease has expired; two recovery workers cannot both win |
| `readLease({companyId, operationId})` | `held` / `expired` / `cancelled` / `none`, with the token, expiry, reason and handoff id |
| `cancelLease({companyId, operationId, reason, cancelledAt, handoffId?})` | stop any **new** dispatch; it must not discard a result for a request that was already issued |
| `recordAttemptResult({…, claimToken, attempt, status, statusDetail, externalReference?, requiresReconciliation})` | conditional on the claim token; append the attempt (max 20 in the contract); must accept the result of a request issued before a handoff cancelled the lease, otherwise a real write is lost |
| `recordLookup({found, status, externalReference?, observedAt})` | apply the shared `reconcileOperation` decision table; clear `requiresReconciliation`, set `lastReconciledAt` |

Lease metadata (`claim_token`, `lease_expires_at`, `cancelled_at`, `cancel_reason`,
`handoff_id`) lives on the operations table: the shared `Operation` record is closed and
carries no lease fields.

### Cases

`ExecutionCaseRepository` is the shared `CaseRepository` plus:

| Method | Required semantics |
|---|---|
| `findProposal(companyId, caseId, proposalId)` | read the proposal recorded on that case |
| `recordPendingAction({operationId, action, status, requiresReconciliation, updatedAt})` | upsert the operation's entry in `case.pendingActions` so an operator sees an uncertain action |

Status projection: `awaiting_backend` on dispatch, then `resolved` (confirmed),
`awaiting_customer` (rejected/failed) or `awaiting_operator` (unknown), overridable through
`ExecutionService`'s `caseStatusProjection`. The projection is skipped while an operator
owns the case, so a handoff that lands mid-write keeps its own state.

## API exports (for J)

`packages/workflow-engine/src/execution/index.ts`:

| Export | Method | Semantics |
|---|---|---|
| `ExecutionService` | `prepare(request)` | record one operation for a confirmed proposal; idempotent on the operation key; throws `ExecutionConflictError` if the key belongs to another write |
| | `dispatch(request)` | revalidate, claim, call the provider, record the durable outcome |
| | `redispatchAfterLease(request)` | the only repeat path; needs the exact expired lease token |
| | `reconcile(request)` | lookup-first resolution; `includeInterrupted` lets recovery ask about an `in_flight` operation |
| | `find(companyId, operationId)` | company-scoped read |
| | `static operationKeyFor(action, proposalId)` | the default key, stable per proposal |
| `RecoveryService` | `recover({companyId, operationId, actorId?})` | resolve one operation; repeats a write only when the provider deduplicates and a verified subject is supplied |
| | `recoverDue({companyId, staleBefore?, limit?, actorId?})` | the scheduler's page; returns one outcome per recoverable operation |
| `HandoffService` | `open(request)` | ownership claim + automation pause + lease cancellation + handoff record + audit |
| | `close(request)` | conditional release, handoff completed, case resumes at `resumeStatus` |
| `evaluateExecutionGuard` | | the exact-identity preflight described above |
| `bindWorkflowResource`, `proposalBinding` | | the exact resource of a typed workflow request |
| `handoffVerificationStatus` | | case verification status → handoff summary vocabulary |
| ports | `ExecutionStorePort`, `ExecutionScope`, `ExecutionOperationRepository`, `ExecutionCaseRepository`, `ExecutionConnectorPort`, `ExecutionConnectorResolver`, `PolicyRegistryPort`, `ExecutionClock`, `IdSource` | implemented by B/J |
| fakes | `testing/fakes.ts` | `FakeExecutionStore`, `FakeConnector`, `FakePolicyRegistry`, `FixedClock`, `SequentialIds` — reusable for J's integration smoke tests |

Wiring J must add:

1. `packages/workflow-engine/src/index.ts`: `export * from './execution/index.js';`
2. `packages/workflow-engine/package.json`: dependency `@teekirol/shared-types`; a `test`
   script (see below). `apps/api/package.json`: dependency `@teekirol/workflow-engine`.
3. A Nest provider for `ExecutionService`, `RecoveryService`, `HandoffService` and the
   `ExecutionStorePort` implementation; register `OperationsController` from
   `apps/api/src/operations` and provide `OPERATIONS_SERVICE` / `OPERATIONS_DEPENDENCIES`.
4. The scheduler that calls `RecoveryService.recoverDue` per company. Pass `actorId` only
   when it is the case's verified subject; an operator session must not redispatch.
5. The transport guard that attaches `request.actor` (an `AuthenticatedActor`) and the
   dispatch call site: `ExecutionService.dispatch` runs as the **verified subject**, after
   the customer's confirmation, never as an operator and never from a status page.

**Dispatch is not exposed over HTTP** on purpose. `apps/api/src/operations` can read
operation state, ask the provider for an outcome, and run recovery that cannot re-dispatch.

## Interlocks with C, D, I

- **C** issues the scoped verification this layer re-reads; `subjectActorId` must be the
  actor the dispatch runs as. A new channel joins the case only through a verification.
- **D** records the decision and the approval. The decision's `policy.version` must equal
  the version `PolicyRegistryPort` reports at dispatch, or the write is re-evaluated.
- **I** uses `HandoffService.open`/`close` (or its own equivalent) and reads operation state
  through `OperationsService`. Ownership moves only through `CaseOwnershipRepository`'s
  conditional claim, which is also where automation pauses.

`ExecutionScope.policy` allows the store to read the policy on the claiming transaction's
connection. A registry supplied directly to `ExecutionService` must use local or cached
data. Returning `null` means the action is not enabled and forces re-evaluation.

## Contract gaps recorded for A/B

1. `OperationRepository` has no insert, no lease and no expiry, so B adds
   `createOperation`, `claimDispatch(…, leaseExpiresAt?)`, `reclaimDispatch`, `readLease`
   and `cancelLease` (see the table above).
2. `CaseRepository` has no `findProposal` and no way to project `pendingActions`.
3. `DispatchContext` carries no lease state and no policy revision, so the policies in force
   are read through `PolicyRegistryPort` inside the claim.
4. `planOperationRetry` allows a retry of `failed` with an idempotent provider, but
   `evaluateDispatchGuard` treats `failed` as terminal. This layer follows the guard: a
   failed operation is settled and a repeat needs a fresh confirmation and a new operation.
   Worth an explicit line in the contracts.
5. `approvalAuthorizes` does not check company, case, decision, role or expiry; make
   `authorization.validUntil` required once approved.

## Verification

```sh
packages/workflow-engine/src/execution/verify.sh
```

The script builds `@teekirol/shared-types`, links the workspace package locally (gitignored,
removed before commit), typechecks `@teekirol/workflow-engine`, compiles the sources and
tests into the ignored `dist-test`, runs `node --test` over them, and typechecks
`apps/api/src` against the package sources.

Result at commit time: `31` tests, `31` pass, `0` fail; both typechecks clean.

Covered against the fakes:

- a confirmed booking change writes once, with one attempt and the audit trail;
- a repeat after confirmation is refused and never reaches the provider;
- two channels confirming at once: one claim, one backend write, the second gets
  `concurrent_dispatch`;
- rejection vs unknown are distinguished, with the reference and the pending status honest;
- timeout after apply: `unknown`, lookup resolves it to the same reference, no second write;
- crash after the claim before the request: no calls, then recovery redispatches the same
  operation id and key and applies the write once;
- crash after the provider applied the write: recovery is deduplicated by the operation key,
  so the customer sees one change and one reference;
- a provider that cannot report an unknown outcome: `pending_review`, no retry;
- a provider that cannot deduplicate: a lookup instead of a repeat, then `failed`;
- wrong-resource/same-type verification, verification issued to another person, expired
  verification, changed parameters, superseded and disabled policy;
- cross-case and cross-company approvals, an approval without a validity window, an expired
  approval, an approval from the wrong role, and a refund still awaiting approval;
- handoff before the provider call (no write), during the provider call (outcome recorded,
  case stays operator-owned), after the write (no new dispatch), concurrent operator claims,
  and an explicit release that lets the confirmed change proceed once.

## Caveats

- The fakes are in-memory. They enforce company scoping and conditional claims in code, not
  with database constraints; B's PostgreSQL implementation is what proves the real race.
- The handoff interlock narrows the window between the claim and the provider call with a
  second lease read. A handoff that arrives *during* the provider call cannot recall the
  request: the outcome is still recorded and surfaced to the operator, and no new dispatch
  starts.
- Verification expiry, approval expiry and the lease are compared with timestamps from the
  injected clock; the composition root must supply a real UTC clock.
- Fixtures are contract evidence, not provider evidence. No test here claims sandbox
  behaviour, and the booking, refund and card connectors still owe their own sandbox runs.
