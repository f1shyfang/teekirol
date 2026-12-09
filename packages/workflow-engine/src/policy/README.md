# Policy and approvals (assignment D)

Deterministic, versioned company policy, and the approval records that gate writes
above a threshold. Behaviour required by the product spec:

- every decision records `allow`, `deny`, `require_approval` or `review`, with the
  policy version and a reason;
- a customer confirmation and an operator approval are bound to the exact action
  parameters by digest, so changing an amount or a destination invalidates them;
- missing or conflicting rules never fall back to allowing: they produce `review`;
- escalation destinations are part of the versioned policy.

Wire contracts, zod schemas and fixture identifiers come from
`@teekirol/shared-types`; this module never redefines them. Decisions and approvals are
built and validated with `policyDecisionSchema`, `approvalSchema` and `auditEventSchema`.

## Entry points

| Method | Semantics |
| --- | --- |
| `evaluatePolicyDecision({proposal, documents, now, region?})` | Pure, deterministic evaluation. Same inputs ⇒ byte-identical decision, including `decisionId`. Throws `PolicyIntegrityError` if the proposal's digest does not match its parameters, its action does not match its workflow, its parameters carry a verification secret, or a document belongs to another company. |
| `PolicyRegistry#evaluateProposal({proposal, now, region?})` | Reads the company's documents from a `PolicyRepository` and evaluates. |
| `PolicyRegistry#resolveEscalation({companyId, decision, now, region?})` | `{kind:'routed', destination, policyId, version}` or `{kind:'unrouted', detail}`. A decision that needs a person but matches no destination must be handed to a default operator queue and that fallback recorded. |
| `createApprovalRequest({decision, proposal, serviceCase, now, requestedBy?, validityMinutes?})` | Only valid for a `require_approval` decision bound to the proposal. Derives a stable `approvalId`, so re-evaluating and re-requesting yields one request, not two. Sets `authorization.validUntil` (`now` + 60 minutes by default), the instant after which the approval can be neither decided nor consumed. |
| `decideApproval({approval, decision, proposal, serviceCase, operator, operatorRole, outcome, note?, now, validityMinutes?, allowRequesterToApprove?})` | Applies an operator decision. Returns `approved`, `rejected`, `refused` or `expired`. A refusal leaves the record pending and reports every reason as a safe code. |
| `validateApprovalForConsumption({approval, decision, proposal, serviceCase, now})` | The consumption-time check. `{ok:true}` or `{ok:false, refusals}`. Call it immediately before dispatch, inside the claim. |
| `approvalBindingRefusals({decision, proposal, serviceCase, approval?})` | The shared binding rules, for callers that need the individual reasons. |
| `approvalDeadline(approval, fallbackMinutes?)`, `expireApproval(approval)` | Validity helpers; `expireApproval` drops any operator decision so an expired record can never look approved. |
| `validatePolicyDocument(document)` / `assertValidPolicyDocument(document)` | Configuration validation, run when a document is stored and again when it is read. |
| `resolveEffectiveVersion(document, now)` | The version in effect at `now`; reports a conflict when two versions start at the same instant. |
| `CompanyPolicyConfigurator` | `definePolicy`, `publishVersion`, `enableAction`, `disableAction`, `setThreshold`, `setLimit`, `authorizeExactParameters`, `addDenyRule`, `setEscalationDestination`, `removeRule`. Edits copy the newest version, apply one change and bump the patch version; publishing rejects a start time that is not after the newest version, so two versions never apply at once. |
| `policyEvaluatedAuditEvent(decision, {approvalId?})`, `approvalDecidedAuditEvent({approval, occurredAt, actorId?, refusalCodes?, expired?})` | Audit records (`policy_evaluated`, `approval_decided`). Details carry identifiers, the policy version, the parameter digest and reason codes only. Refused approvals are recorded with `refused: true` and the refusal codes. |
| `InMemoryPolicyRepository` | Development/test store; validated on write and read. |

## Rule shapes

`action_enablement` (enabled or not), `threshold` (above a money field needs a named
approver role), `limit` (above a money value is refused), `parameter_authorization`
(standing approval for one exact parameter set, optionally with `expiresAt`), `deny`.
Every rule names an action and may narrow itself with `conditions.region` and
`conditions.parameters`.

## Evaluation semantics

1. Documents whose `scope.actions` include the proposal's action are considered, ordered
   by `policyId`.
2. Refusals dominate approvals: a disabled action or a matched `deny`/`limit` denies the
   action even when a threshold rule also matched.
3. `parameter_authorization` overrides a threshold approval requirement, but a refusal
   alongside a standing authorization is a disagreement and goes to `review`.
4. `review` (fail closed) is produced when: no document covers the action; no version is
   in effect; two versions start at the same instant; enablement rules disagree; two
   different approval requirements apply; a denial and an authorization both match; a
   money rule cannot read its field or the currencies differ; no enablement rule exists
   for an otherwise matching rule set; no rule matches the parameters at all.
5. `policy` on the decision cites the governing document and version (with
   `effectiveFrom`). `approvalRequirement` is present only on `require_approval`;
   `conflicts` only on `review`.

## Approval checks

Validated when approving **and** again when consuming:

- policy decision id, company, case and proposal;
- `approval.parametersDigest === decision.parametersDigest === proposal.parametersDigest
  === parametersDigest(proposal.parameters)`;
- the approval's `requirement.approverRole` equals the decision's, and the deciding
  operator acted in that role;
- the operator is an operator actor, authenticated by SSO or a service identity, in the
  same company, holding `approve` authority on the case or the company;
- an operator who requested the approval cannot decide it (`allowRequesterToApprove`
  overrides, default off);
- a rejection must record a reason;
- `now` is within `authorization.validUntil`; an accepted approval without a validity
  window is refused, never treated as open-ended.

## Wiring notes for the integration owner (J)

1. Add `@teekirol/shared-types` as a dependency of `packages/workflow-engine` (this
   package imports it at runtime). While that manifest is owned centrally, the source
   typechecks against a local `node_modules/@teekirol/shared-types` link.
2. Re-export this module from `packages/workflow-engine/src/index.ts`
   (`export * from './policy/index.js';`) once that file is no longer shared. Until
   then `apps/api` imports `@teekirol/workflow-engine/dist/policy/index.js`.
3. Exclude `src/**/__tests__/**` from the package build if compiled tests in `dist` are
   unwanted; they are currently compiled but nothing imports them.
4. Verification commands (manifests are owned centrally, so these add no script):

   ```sh
   # source, through the tsx that apps/api already depends on
   pnpm --filter @teekirol/api exec tsx --test "../../packages/workflow-engine/src/policy/__tests__/*.test.ts"

   # compiled output, after a build; needs no test dependency
   pnpm --filter @teekirol/workflow-engine build
   node --test packages/workflow-engine/dist/policy/__tests__/
   ```

   `pnpm --filter @teekirol/workflow-engine exec tsx …` does not work yet: `tsx` is not a
   dependency of this package, so `pnpm exec` cannot find it. Add it to the manifest when
   that file is wired, and the shorter command works.

5. E's `evaluateDispatchGuard` (shared contracts) uses the weaker `approvalAuthorizes`.
   Call `validateApprovalForConsumption` from the dispatch claim, or feed the
   approved record into the guard after validating it here.

## Tests

`src/policy/__tests__/policy.test.ts` and `approvals.test.ts` cover thresholds,
enabled/disabled actions, limits, standing authorizations (including a changed
destination and amount, and expiry), missing and conflicting rules, version ambiguity,
region scoping, determinism, integrity rejection, escalation routing, unauthorised and
expired approvals, rejections, and the shared dispatch guard blocking a write until the
threshold approval exists.
