# Identity and case continuity (`apps/api/src/cases`)

Verification start, result, expiry, resource authority and verified channel linking. The
runtime performs no I/O of its own, reads no process environment, and takes every
dependency as a port, so no deployment flag can switch a check off.

The provider boundary and a fixture-only adapter live in
`packages/integrations/src/identity`.

## What J composes

```ts
import { createCaseIdentityService } from './cases/index.js';

const identity = createCaseIdentityService({
  cases,          // @teekirol/shared-types CaseRepository (assignment B)
  verifications,  // VerificationRepository (this directory, below)
  resources,      // ResourceDirectoryPort (this directory, below)
  audit,          // @teekirol/shared-types AuditRepository (assignment B)
  provider,       // VerificationProvider: packages/integrations/src/identity
  clock,          // Clock
  ids,            // IdGenerator
  config: { attemptLimit: 3, ttlSeconds: 3600, level: 'challenge', factor: 'voice_otp' },
});
```

`createCaseIdentityService` validates the configuration once and throws on a non-positive
attempt limit or TTL. The provider is chosen here, explicitly; it is never selected from an
environment variable inside the runtime. A `fixture` adapter is scenario data and belongs in
tests and fixture runs only.

## Methods

| Method | Semantics |
|---|---|
| `startVerification(command)` | Resolves the subject from the resource's owners (or checks a claimed subject), picks the delivery contact from the company record, refuses a shared or unattributed contact, and asks the provider for a challenge. Returns `started` with a secret-free `VerificationView` and a masked `deliveryHint`, or `denied` with a reason and customer-safe `recovery` text. The challenge is **never** delivered to the address that presented the request. |
| `submitVerificationResult(command)` | Accepts the answer for a pending verification **only** on the conversation that started it. Denies at and after `expiresAt`, when locked or exhausted, and when the subject no longer owns exactly that record. A `matched` verdict advances a newly opened case to `identity_verified`, preserves any existing verification or later milestone, mints an `AuthenticatedActor` scoped to the verified resource, links the channel through the verification (withheld for shared contacts), and appends one `identity_verified` audit event. `mismatched` spends one attempt; `unavailable`/`unknown` spend none and return `retry`. |
| `resumeCase(command)` | Cross-channel continuity. Needs a live verification for exactly this case, workflow, resource and action, and a conversation bound to it. A shared contact is refused before anything else. With no usable verification it returns `verification_required` and **no case contents**, so contact details alone disclose nothing. |
| `authorizeResourceAccess(command)` | The pre-read and pre-dispatch gate for F/D/E: company, case, workflow, resource id, action scope, liveness, subject binding, assurance and an explicit grant on the exact resource, then a fresh ownership read. Returns a decision plus `recovery` text. |
| `describeVerification(companyId, verificationId)` | Secret-free view for replies and traces. |
| `expireDueVerifications(companyId, at)` | Idempotent sweeper: pending records at or past expiry become `expired`. |

Outcome shapes are discriminated unions (`kind`), so a caller has to handle a denial
explicitly. `denied`, `incorrect_response` and `retry` all carry `recovery` text that never
reveals whether a record in another company or account exists.

## Rules enforced, independent of the provider

- A verification is bound to one company, one case, one workflow, one resource id and the
  named actions. A sibling booking, another case or another company cannot use it.
- Liveness is `[startedAt, expiresAt)`: the **expiry instant itself is denied**. The shared
  `verificationAuthorizes` helper accepts that instant; the difference is deliberate and
  pinned by a test.
- Authority is a grant on the exact resource. `hasAuthorityForCase` is never used: general
  case permission does not stand in for authority over the booking, payment or card.
- Contact evidence (`identityAssurance: 'contact_evidence'`) authorises nothing. The subject
  is the resource's owner, proven by challenge.
- A shared channel address is never a verification factor and is never linked to a case.
- Attempt limits and expiry are persisted through `VerificationRepository.recordAttempt`,
  which is conditional on `expectedAttemptsUsed`. Two guesses arriving on two channels spend
  one slot; `attempts.used` can never pass `attempts.limit`.
- Responses, one-time codes and challenge values never appear in a return value, an audit
  record, a stored record or a log line. `guardSecretFree` wraps every public result, and
  `redactSecrets` is available for adapter payloads.

## Ports B still has to implement

`VerificationRepository` (in `ports.ts`). Each method must be one conditional statement, not
a read followed by a write:

- `insert(record)` — stores the shared `Verification` document plus the runtime metadata:
  `channelAddress` (the conversation that started the challenge), `challengeHandle` and
  `connectorId`.
- `find(companyId, verificationId)` — company-scoped.
- `recordAttempt({ expectedAttemptsUsed, outcome, nextStatus, failureReason?, completedAt? })`
  — succeeds only while the stored `attempts.used` equals `expectedAttemptsUsed`; returns
  `recorded`, `attempt_conflict` (current record) or `not_found`. Never exceeds the limit.
- `transition({ expectedStatus, status, at, failureReason? })` — conditional status change
  (`pending → expired|failed`); returns `transitioned`, `status_conflict` or `not_found`.
- `listDueForExpiry(companyId, at, limit?)` — pending records at or past expiry, oldest first.

`ResourceDirectoryPort` reads company records, not conversation data:
`describe` returns the record's owning actors and their registered contacts for one exact
resource; `subjectsForContact` returns every subject registered to an address so the runtime
can detect a shared contact.

`CaseRepository.linkChannel` is the only channel-linking write. It should also append the
verified participant for that address, using the same `verificationId`; the fake in
`test/support/fakes.ts` mirrors the expected behaviour.

## Wiring notes for J

1. Re-export `packages/integrations/src/identity` from `packages/integrations/src/index.ts`
   (owned by J) and add `@teekirol/shared-types` to that package's dependencies and
   `@teekirol/integrations` to `apps/api`'s dependencies.
2. Register an expiry sweep through `expireDueVerifications` (for example a scheduled job per
   company); submit-time expiry alone leaves records pending after a disconnect.
3. Order for a channel handler: `startVerification` → deliver `deliveryHint` → collect the
   answer → `submitVerificationResult` → use the returned `actor` for reads →
   `authorizeResourceAccess` before every disclosure or dispatch → `resumeCase` when a
   returning customer names a case.
4. Pass the same `attemptLimit`, `ttlSeconds`, `level` and `factor` as company configuration;
   they are constructor configuration, not request parameters.

## Verification

```sh
# workspace links (ignored by git; J's manifest change replaces them)
ln -s ../../../../packages/shared-types apps/api/node_modules/@teekirol/shared-types
ln -s ../../../shared-types packages/integrations/node_modules/@teekirol/shared-types
node_modules/.bin/tsc -p packages/shared-types/tsconfig.json

node_modules/.bin/tsc -p apps/api/tsconfig.json --noEmit
node_modules/.bin/tsc -p packages/integrations/tsconfig.json --noEmit

cd apps/api && ./node_modules/.bin/tsx --test src/cases/test/*.test.ts
apps/api/node_modules/.bin/tsx --test packages/integrations/src/identity/fixture-adapter.test.ts
```

`packages/integrations/src/identity/fixture-adapter.test.ts` carries `@ts-nocheck` only
because that package has no `@types/node` until J adds the devDependency; the test body is
plain JavaScript and the directive should be removed with that manifest change.

## Known gaps and follow-ons

- **Audit kinds for failures.** `auditEventKindSchema` has no kind for a rejected attempt, a
  lock or an expiry, so only successful verifications are appended. Failed attempts are
  recorded on the verification record (`attempts.used`, `failureReason`). Assignment A needs
  an `identity_attempt_rejected` style kind before operators can reconstruct every denial
  from audit history alone.
- **Expiry boundary in the contract.** `verificationAuthorizes` in `@teekirol/shared-types`
  accepts the expiry instant; this runtime denies it. A should tighten the helper so both
  agree.
- **Provider-error attempt accounting.** A provider outage or timeout consumes no attempt, so
  a customer is not punished for an outage. If the pilot owner wants an upper bound on
  provider-error retries per verification, that belongs in company configuration and a
  persisted counter on the verification record.
- **A correct answer that races a wrong one.** The provider verdict arrives before the
  conditional attempt write, so a correct answer racing a wrong answer returns `retry` and
  the customer is asked once more. If the concurrent wrong answer was the last allowed
  attempt, the record is locked and a new verification is required.
- **Case-to-resource association.** The runtime binds a verification to the resource id the
  caller names and checks it against the record's owners; it does not yet require the case's
  own `request.details` to name the same record, because that shape is workflow-specific and
  assignment B has not fixed it. Add the association check when the case schema carries a
  typed resource reference.
- **Fixture adapter export.** Until `packages/integrations/src/index.ts` re-exports the
  identity directory, only the identity package's own tests exercise the fixture adapter.
  J's export makes it available to the composition root and to Q's scenarios.
