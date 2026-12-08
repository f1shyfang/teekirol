# Approvals API (assignment D)

Operator-facing approval and policy-configuration endpoints. The rules, decisions and
approval binding live in `@teekirol/workflow-engine/dist/policy` (see
`packages/workflow-engine/src/policy/README.md`); this layer owns the use cases, the
storage ports and the routes.

Nothing here registers itself. `ApprovalsModule.forRoot(...)` is called by the API
composition root (J), which supplies company-scoped operator authentication and the
storage adapters. Without `forRoot` the module contributes no providers and no routes,
so a partially wired app cannot expose an unguarded approval endpoint.

## Service

`ApprovalService` is usable without Nest (constructor injection of `ApprovalsDependencies`):

| Method | Semantics |
| --- | --- |
| `evaluateProposal({companyId, caseId, now, region?})` | Evaluates the case's confirmed proposal against current policy and appends a `policy_evaluated` audit event. `null` when the case is not available to the company. |
| `requestApproval({companyId, caseId, now, requestedBy?, region?})` | `approval_required` (with the decision, the pending approval and the escalation destination), `already_decided`, `no_approval_needed`, or `blocked` with reason `case_not_found`, `policy_review`, `policy_denied` or `stale_decision`. Moves the case to `awaiting_approval` and records the audit event. Idempotent: the approval id is derived from the decision and parameter digest. |
| `decide({companyId, approvalId, session, outcome, note?, now})` | Validates and applies an operator decision. `approved`, `rejected`, `refused` (pending, reasons returned, attempt audited), `expired`, `not_found` or `blocked`. A refusal is never persisted as a decision. A rejection moves the case to `awaiting_operator` so a person decides what the customer is told. |
| `checkConsumption({companyId, approvalId, now, proposal?, decision?})` | Consumption-time validation for the execution layer: `authorised` or `blocked` with refusal codes. Re-reads the approval, re-evaluates policy when the case store has no recorded decision, and enforces the validity window. |
| `listPending(companyId, now)` | Operator queue view: approval, expiry, role, threshold, policy version, request summary and escalation destination. |
| `getApproval(companyId, approvalId)` | Company-scoped lookup. |

Company scope always comes from the operator session, never from a request body.

## Ports (`ports.ts`)

| Port | Implementer | Notes |
| --- | --- | --- |
| `ApprovalStore` | B (persistence) | `findById`, `listPending`, `save`. Company-scoped; the approval id is stable so `save` can be an upsert. |
| `ApprovalCaseStore` | B + C | `readApprovalContext` returns the confirmed proposal, the recorded policy decision (when the case keeps one) and a request summary; `setStatus` moves the case to `awaiting_approval` / `awaiting_operator`. |
| `ApprovalAuditPort` | B | `append(AuditEvent)`; the shared `AuditRepository` satisfies it. |
| `OperatorSessionResolver` | J/C | Returns `{actor, role}` for the request, or `null`. The default resolver never authenticates, so every route answers `401` until a real one is supplied. |

`in-memory.ts` provides non-durable adapters for local development and these tests.
They must not be used in a deployed environment.

## Routes

Registered by `ApprovalsModule.forRoot`:

| Route | Behaviour |
| --- | --- |
| `GET /approvals/pending` | Pending approvals for the operator's role (`policy_admin` sees all). |
| `POST /approvals/requests` | `{caseId}` → request approval for the case's confirmed proposal (`202`, `409` when blocked). |
| `GET /approvals/:approvalId` | The approval record, or `404`. |
| `POST /approvals/:approvalId/approve` | `{note?}` → `200`, `403` when refused, `409` when expired or blocked. |
| `POST /approvals/:approvalId/reject` | `{note}` → `200`, `403`/`409` as above. A note is required. |
| `POST /approvals/:approvalId/consumption-check` | Diagnostic form of `checkConsumption` for acceptance runs. |
| `GET /policies`, `GET /policies/:policyId` | Company policy documents. |
| `PUT /policies/:policyId/versions` | Publish a complete version; requires the `policy_admin` role. |
| `PUT /policies/:policyId/actions/:action` | `{enabled, effectiveFrom, region?, notes?}`; requires `policy_admin`. |
| `PUT /policies/:policyId/escalations` | `{destination, effectiveFrom, notes?}`; requires `policy_admin`. |

Response bodies carry identifiers, safe reason codes and explanations; never action
parameters or verification data. `http-mapping.ts` holds the mapping as data so it is
testable without a Nest application.

## Wiring for the integration owner (J)

```ts
// apps/api/src/main.ts or the app module
import { ApprovalsModule } from './approvals/approvals.module.js';

@Module({
  imports: [
    ApprovalsModule.forRoot({
      policies,        // MutablePolicyRepository (B); InMemoryPolicyRepository in dev
      approvals,       // ApprovalStore (B)
      cases,           // ApprovalCaseStore (B + C)
      audit,           // ApprovalAuditPort (B)
      operatorSessions, // OperatorSessionResolver (company-scoped operator auth)
      // validityMinutes, omitPolicyAdministration
    }),
  ],
})
class AppModule {}
```

1. Add `@teekirol/shared-types` and `@teekirol/workflow-engine` to `apps/api`
   dependencies. Until those manifests are wired, the source resolves them through local
   `node_modules/@teekirol/*` links.
2. The deep import `@teekirol/workflow-engine/dist/policy/index.js` becomes
   `@teekirol/workflow-engine` once the package re-exports `./policy/index.js`.
3. Operator authentication belongs to the composition root: implement
   `OperatorSessionResolver` against the company-scoped operator session and pass it in.
   Until then every route is closed.
4. `POST /approvals/requests` is the call to make after a proposal is confirmed and the
   policy requires approval. Keep the connector write gated on
   `ApprovalService.checkConsumption` returning `authorised`.
5. Hand the `escalation` from `requestApproval` to the handoff owner (I) so the case
   lands in the configured queue. If it returns `{kind:'unrouted'}`, route to the default
   operator queue and record that fallback.

## Tests

```sh
pnpm --filter @teekirol/api exec tsx --test "src/approvals/__tests__/*.test.ts"
```

`__tests__/approval-service.test.ts` runs the full flow against the in-memory adapters:
above-threshold request with no dispatch, idempotent re-request, authorised approval
followed by an authorised consumption, refusals for an operator without approval
authority or a customer session (audited, record stays pending), changed amount and
changed destination blocking the write, rejection with reason, below-threshold
`no_approval_needed`, missing rules going to review, a stale recorded decision,
company scoping, and the queue view.

`__tests__/module-smoke.test.ts` bootstraps `ApprovalsModule.forRoot(...)` with
`NestFactory`, serves it on an ephemeral port and calls the routes: the providers resolve
from the supplied adapters, every route answers `401` while the default resolver
authenticates nobody, a signed-in `refund_approver` sees the queue but gets `403` from
the policy routes, and an unknown or missing `caseId` answers `404`/`400`.

## Caveats

- Every injection uses an explicit token (`@Inject(ApprovalService)`,
  `@Inject(OPERATOR_SESSION_RESOLVER)`, `@Inject(POLICY_REPOSITORY)`,
  `@Inject(POLICY_CONFIGURATOR)`), so the routes run under the sandbox's `tsx`/esbuild
  runner even though it does not emit decorator metadata. Adding a constructor parameter
  without an explicit token would need `emitDecoratorMetadata`.
- J's bootstrap still has to supply a real `OperatorSessionResolver`: `forRoot` defaults
  to `UnresolvedOperatorSession`, which is why the routes are closed.
- `setStatus` transitions (`awaiting_approval`, `awaiting_operator`) are defaults; the
  case lifecycle owner (C/B) can override them by implementing `ApprovalCaseStore`.
