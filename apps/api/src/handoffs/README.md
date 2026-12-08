# Operator handoff (assignment I)

Company-scoped operator console for teekirol: case queue, take ownership, explicit release,
uncertain-operation review, prior confirmation and actionable summary, approval controls,
and customer-requested transfer.

This package is framework-free below `http/` and talks only to injected ports, so it runs
against fakes while B, D and E are in flight. It consumes `@teekirol/shared-types` v1
verbatim: `ServiceCase`, `CaseSnapshot`, `Handoff`, `Approval`, `Operation`, `AuditEvent`,
`CaseOwner`, `evaluateDispatchGuard`, `isUnknownOutcome`, `planOperationRetry`,
`reconcileOperation`, `confirmationMatchesProposal`, the zod schemas and the published
fixtures. No contract type is cloned or narrowed here.

## Layout

```text
domain/ports.ts        injected interfaces + injection tokens
domain/operator.ts     OperatorPrincipal and authority checks
domain/queue.ts        queue reason derivation, ordering, paging
domain/detail.ts       detail view: confirmation, policy, approvals, operations, next step
domain/release.ts      release interlock and preserved dispatch ids
domain/results.ts      result unions the HTTP layer maps to status codes
domain/runtime.ts      clock and id source
operator-case.service.ts    queue, detail, claim, release, approval decision, operation review
handoff-intake.service.ts   customer/operator-requested transfer intake
http/operator.controller.ts operator routes
http/operator-session.ts    bearer-session guard and `@Operator()` decorator
http/wire.ts           envelopes, query parsing, status mapping
handoffs.module.ts     NestJS dynamic module (`register(ports)`)
test/                  node:test suites over the shared fixtures
```

## Use-case methods

`OperatorCaseService` (framework-free; construct with ports + an optional `OperatorRuntime`):

| Method | Semantics |
|---|---|
| `listQueue(principal, query)` | Company-scoped read; derives `waitReason`, drops any row from another company, sorts most consequential then longest wait, caps `limit` at 200 (default 50). Resolved and closed cases are hidden unless a status filter asks for them. `assignedTo: 'me'` limits to cases the operator owns. |
| `getCase(principal, caseId)` | Loads the `CaseSnapshot`, requires `read` authority on the case or company, returns `CaseDetailView` with prior confirmation, policy decision, approvals, operations, uncertain operations, ownership interlock, next step and audit tail. Another company's case is `not_found`. |
| `claimCase(principal, caseId, { expectedClaimVersion })` | Requires `write`. Conditional ownership transition on the claim version the operator saw; sets `owner.kind = 'operator'`, `automationPaused = true`, accepts a `requested` handoff in the same transition, appends `handoff_started`. A repeated claim by the current owner is idempotent. A resolved or closed case, another owner, a lost race or a port block returns a typed failure and no state change. |
| `releaseCase(principal, caseId, { expectedClaimVersion, note? })` | Only the owning operator. Refused while any operation is in flight or its outcome is unknown. Returns ownership to automation, completes the handoff and appends `handoff_completed`. Returns `newDispatchBlocked: false`. |
| `decideApproval(principal, caseId, approvalId, { decision, parametersDigest, note? })` | Requires `approve`. Rejects a digest different from the approval's, an approval bound to superseded parameters, and a non-pending approval before calling D. Never dispatches and never releases a payment instruction. Appends `approval_decided`. |
| `reconcileOperation(principal, caseId, operationId)` | Requires `write`; only an operation with an unknown outcome qualifies. Delegates to E's lookup; appends `operation_reconciled`. Never re-dispatches. |
| `recordManualOutcome(principal, caseId, operationId, { outcome, externalReference?, note })` | Requires `write`; only an uncertain operation. A `confirmed` outcome requires the backend reference, and every review requires a note. Delegates to E. |

`HandoffIntakeService.requestHandoff(input)` records a customer- or operator-requested
transfer before any operator owns the case:

- one `requested` handoff, `automationPaused: false`, summary read from the case snapshot
  (verification status, policy decision id, attempted operation ids, derived next step)
- no ownership change, no automation pause, no backend call
- a repeat request returns the open handoff (`reused: true`) instead of adding a queue item
- a resolved case is refused; another company's case is `not_found`

## HTTP endpoints

`OperatorCasesController` is mounted at `operator/cases` and guarded by
`OperatorSessionGuard`. The guard resolves `Authorization: Bearer <session token>` through
the injected `OperatorAuthenticator`; with no token, an unknown token, a non-operator actor
or an authenticator outage it fails closed (401/503). There is no header, query or body
shortcut and no demo principal.

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/operator/cases` | – | `200 { data: CaseQueueView }` |
| GET | `/operator/cases/:caseId` | – | `200 { data: CaseDetailView }` |
| POST | `/operator/cases/:caseId/claim` | `{ expectedClaimVersion: number }` | `200 { data: CaseOwnershipState }` |
| POST | `/operator/cases/:caseId/release` | `{ expectedClaimVersion: number, note?: string }` | `200 { data: CaseOwnershipState }` |
| POST | `/operator/cases/:caseId/approvals/:approvalId/decision` | `{ decision: "approved" \| "rejected", parametersDigest: string, note?: string }` | `200 { data: ApprovalView }` |
| POST | `/operator/cases/:caseId/operations/:operationId/reconcile` | – | `200 { data: OperationView }` |
| POST | `/operator/cases/:caseId/operations/:operationId/manual-outcome` | `{ outcome: "confirmed" \| "not_applied", externalReference?: string, note: string }` | `200 { data: OperationView }` |
| POST | `/operator/cases/:caseId/transfers` | `{ reason: HandoffReason, nextStep?: string }` | `202 { data: { handoff, reused } }` |

Queue query: `status` (repeatable), `workflow`, `waitReason` (repeatable),
`assignedTo=me|anyone`, `limit`. Unknown enum values are a 400, not silently dropped.

The company is always the authenticated session's company. Body and query fields are read
only for the values above; a `companyId` in a body is ignored, and a case from another
company is answered as `not_found` so ids cannot be probed across tenants.

Errors use one envelope: `{ error: { code, message, detail?, blockedReason? } }`.

| Code | Status | Meaning |
|---|---|---|
| `invalid_request` | 400 | malformed body, query or missing claim version |
| `unauthenticated` | 401 | no operator session |
| `forbidden` | 403 | operator authenticated but not authorised for this case or company |
| `not_found` | 404 | case, approval or operation not in this company |
| `stale_claim` | 409 | claim version moved; reload |
| `blocked` | 409 | action refused; `blockedReason` names why (`uncertain_operation`, `operation_in_flight`, `not_case_owner`, `already_owned_by_operator`, …) |
| `conflict` | 409 | approval superseded, wrong status, or state changed |
| `upstream_unavailable` | 503 | a port failed; reload before retrying |

## Ownership interlocks

- **Take ownership** is one conditional transition: ownership, automation pause and
  handoff acceptance happen together. While an operator owns the case,
  `evaluateDispatchGuard` returns `ownership_handoff`, so E cannot dispatch a new write.
- **Already dispatched work is preserved.** A claim never cancels, retries or rewrites an
  operation; `preservedDispatchIds` reports the operations already in front of a backend.
- **Release is explicit and gated.** It is refused while any operation is in flight or has
  an unknown outcome, so automation cannot resume mid-write. Once every operation is
  terminal, release returns ownership and the shared guard allows a new dispatch again.
- **An approval does not dispatch.** `decideApproval` records D's decision only; the
  operation stays `pending/awaiting_approval` until E releases it.

## Ports J must bind

| Token | Interface | Implemented by |
|---|---|---|
| `OPERATOR_AUTHENTICATOR` | `OperatorAuthenticator.authenticate(token)` | C/D company SSO wiring. Must return a principal whose actor has `kind: 'operator'`, `identityAssurance: 'operator_sso'` and `companyId` matching the actor. |
| `OPERATOR_CASE_STORE` | `listQueue`, `findSnapshot`, `listApprovals`, `listAudit` | B's repositories, projecting into `CaseQueueSource` / `CaseSnapshot` |
| `OPERATOR_OWNERSHIP` | `claim`, `release` | B's `CaseOwnershipRepository` plus handoff acceptance/completion, in one transaction |
| `OPERATOR_HANDOFF_RECORDS` | `create`, `findActive` | B; `create` is used only for `requested` handoffs |
| `OPERATOR_APPROVALS` | `listForCase`, `decide` | D's `apps/api/src/approvals`: implement this interface directly |
| `OPERATION_REVIEW` | `requestReconciliation`, `recordManualOutcome` | E's `apps/api/src/operations`, mapping to `reconcileOperation` and manual review |
| `OPERATOR_AUDIT` | `append` | B's `AuditRepository` |
| `OPERATOR_RUNTIME` | `now`, `newId` | optional; defaults to the system clock and `randomUUID` |

`caseStore.findSnapshot(companyId, caseId, at)` must filter on the company in the query and
return `null` for another tenant. `ownership.claim`/`release` must be conditional updates on
`claimVersion` (not read-then-write) and must run their handoff and audit writes in the same
transaction. Both are already expressed by `src/repository.ts` in `@teekirol/shared-types`;
these ports are the operator console's narrower view of them.

## Wiring for J

1. Add `"@teekirol/shared-types": "workspace:*"` to `apps/api/package.json` (the dependency
   is intentionally not added here: J owns manifests and the lockfile). Verification used a
   temporary `apps/api/node_modules/@teekirol/shared-types` symlink and a build of the
   contracts package; both were removed from the tracked tree.
2. In the API composition root:
   ```ts
   OperatorHandoffsModule.register({
     authenticator, caseStore, ownership, handoffRecords,
     approvals, operationReview, audit, runtime,
   })
   ```
3. Expose the session cookie `teekirol_operator_session` for the web app (httpOnly, secure)
   and let `apps/web` know the API origin through `TEEKIROL_API_URL`.
4. Exclude `src/**/test/**` from the production build (or add an `apps/api` test script that
   compiles and runs `node --test dist/handoffs/test/*.test.js`). Tests read the published
   fixtures from `packages/shared-types/fixtures/v1`.
5. If J chooses a different route prefix, pass it at registration; the controller's paths are
   relative to `operator/cases`.

## Verification run for this change

```sh
npx tsc -p packages/shared-types/tsconfig.json          # contract build consumed by the API
npx tsc -p apps/api/tsconfig.json --noEmit               # API typecheck
npx tsc -p apps/api/tsconfig.json                        # emit tests
node --test "apps/api/dist/handoffs/test/"*.test.js      # 68 tests, 14 suites
npx tsc -p apps/web/tsconfig.json --noEmit               # web typecheck
(cd apps/web && npx remix vite:build)                    # Remix production build
```

Results: API typecheck clean, 68/68 tests pass, web typecheck clean, Remix build succeeds.
The routes were also served with `remix-serve` against a stub API: signed-out, queue,
detail, uncertain-operation and pending-confirmation states rendered; with the API stopped
the routes showed the retry state.

Test coverage worth naming:

- cross-company case read, claim, approval decision and transfer are refused without
  touching the ownership or approval ports; a rogue store returning another company's rows
  is filtered by the service
- customer-requested transfer creates a `requested` handoff, pauses nothing and dispatches
  nothing; the queue labels it `customer_requested_transfer`; a repeated request reuses it
- claim + `evaluateDispatchGuard`: allowed before the claim, `ownership_handoff` after it,
  allowed again after an explicit release
- an in-flight operation survives the claim, is reported in `preservedDispatchIds`, and
  release is refused with `operation_in_flight` until it is terminal
- an unknown outcome blocks release (`uncertain_operation`), is surfaced first in the queue
  and drives the next-step text
- approval decisions require the exact reviewed digest; a changed proposal digest, a
  non-pending approval, missing `approve` authority and another company are all refused;
  the pending operation stays `awaiting_approval`
- a confirmation whose parameters changed is reported as no longer authorising the action
- a resolved case is hidden from the default queue, cannot be taken, and reports no action needed

## Caveats

- Fixtures are contract evidence, not provider sandbox evidence. Nothing here proves a real
  booking, refund or card backend.
- Auth, persistence, approval policy and execution are ports; this branch ships no database,
  no SSO and no connector. The D and E interface shapes are proposals to be confirmed when
  those branches land.
- `packages/ui` currently exports nothing, so the operator components are local to
  `apps/web/app/operator`. Promoting `StatusBadge`, `Panel`, `Alert` and `DataList` is a
  follow-up for the shared UI owner.
- The operator console does not write customer replies; the handoff summary is for the
  operator, and customer messaging stays with the channel adapters.
