# Operator console routes

Remix routes for the operator handoff (assignment I). They render the API's operator
views; they do not query a database, evaluate policy or dispatch anything themselves.

| File | Path | Purpose |
|---|---|---|
| `app/routes/operator.tsx` | layout | Header, operator navigation and the page frame |
| `app/routes/operator.cases._index.tsx` | `/operator/cases` | Case queue with filters, empty, error and signed-out states |
| `app/routes/operator.cases.$caseId.tsx` | `/operator/cases/:caseId` | Case detail, ownership, uncertain operation, prior confirmation, approvals, merchant inquiry (check, cancel, resume), transfer |
| `app/operator/api.ts` | – | Server-side client for `apps/api/src/handoffs` |
| `app/operator/session.ts` | – | Reads the `teekirol_operator_session` cookie |
| `app/operator/format.ts` | – | Status labels, colour pairs, UTC timestamps, digests |
| `app/operator/components.tsx` | – | Local `StatusBadge`, `Panel`, `Alert`, `DataList`, state panels |
| `app/operator/operator.css` | – | Console styles built from `styles/tokens.css` |

## Coach analytics routes

Coach is a second surface inside the same console, with its own API grants. It reads
`apps/api/src/analytics/http` and never computes a count, a score or a decision itself.

| File | Path | Purpose |
|---|---|---|
| `app/routes/operator.coach._index.tsx` | `/operator/coach` | Coverage, both trend windows, flagged drivers with proof, drafts, shadow ledger, versions |
| `app/routes/operator.coach.cases.$caseId.tsx` | `/operator/coach/cases/:caseId` | One case: QA criteria with evidence, driver, holds, shadow history, and the three review commands |
| `app/routes/operator.coach.provisional.$messageId.tsx` | `/operator/coach/provisional/:messageId` | One unclaimed message, read-only, behind the separate provisional grant |
| `app/routes/operator.coach.proposals.$proposalId.tsx` | `/operator/coach/proposals/:proposalId` | One draft revision, its evidence and the review decision |
| `app/operator/analytics-api.ts` | – | Server-side client for the `/analytics` routes |
| `app/operator/analytics-format.ts` | – | Coach labels, thresholds and the wording the panels render |
| `app/operator/analytics-components.tsx` | – | Coverage, trend, driver, shadow and assessment panels |
| `app/operator/analytics-format.test.ts` | – | The wording rules, tested without a renderer |

### What the Coach surface decides on the server

- **Every form carries its binding.** Each review form posts the exact `revision`, the
  `evidenceGeneration` it was rendered from and a `requestKey` the loader minted for that
  render. The API compares and swaps the revision, refuses a moved generation, and returns
  the recorded decision for a repeated key. A refusal renders as "Nothing was recorded".
- **Roles and company never come from the form.** The API reads the actor and the company
  from the operator session and the grant map; the browser cannot name either.
- **Evidence is not attachable.** A reviewer binds a decision to the citations the API
  already holds for that revision, so no request can add a citation the reviewer never read.
- **Withheld means withheld.** When an example, a ledger row or a whole draft cites a case
  outside this session's case access, the API removes it (or the indivisible text with it)
  and reports the count. The templates render that count and never a case id.
- **The shadow ledger is labelled, not folded in.** It is a separate panel with its own
  vocabulary and a "shadow record" marker; nothing in the console calls it billed or paid.

### Integration still to wire

- The API routes are mounted by the fixture composition, off by default; until that option
  exists the Coach pages answer 403/404 through the shared error states.
- `apps/api/src/analytics/http/ports.ts` names the single port the composition must bind
  (`ANALYTICS_OPERATOR_PORT`) and the grant lookup it must supply. Nothing in the console
  needs to change when it is bound.
- Rubric and taxonomy publication have API routes and separate grants but no page here yet:
  a publication form needs the definition store's current drafts, which arrives with the
  read store. They are not stubbed with a free-text version field.

## Session and environment

- The API issues the session. The routes forward it as `Authorization: Bearer <token>` read
  from the httpOnly cookie `teekirol_operator_session`. Without it the routes render
  "Sign in to the operator console" and never call the API with a fabricated identity.
- `TEEKIROL_API_URL` sets the API origin (default `http://localhost:3001`). Route loaders and
  actions run on the server, so the browser never holds the operator token.
- Every action re-checks the session, then posts to the documented endpoint. A 401 renders
  the signed-out state; the case is never partially updated in the UI.

## States the routes handle

- Signed out, access denied, case not found, load error with a retry link.
- Empty queue (no cases waiting) versus a filtered empty queue (names the constraint and
  offers "Clear filters").
- Pending submission: the submit control stays in place and is disabled while the action
  runs, so a double click cannot send two claims or two approvals.
- A blocked release or a stale approval stays visible with the reason from the API.
- Status labels always carry text; outcome unknown uses the warning pair, confirmed uses
  success, rejected and failed use danger, in flight uses info.

## Design notes

- Tokens come from `app/styles/tokens.css`, imported once by the root route; the operator
  stylesheet is attached at the layout route. The accent gradient is not used on body copy.
- Copy is sentence case and outcome-led: "Take ownership", "Return to automation",
  "Check status again", "Record what the backend shows".
- Approving is treated as a deliberate decision: the amount, destination and material
  effects are shown, and the approve control requires a confirmation checkbox that the
  action also enforces server-side.
- The merchant inquiry offers each control only where the record supports it: "Check the
  send" while a send may still be in flight, and "Resume the inquiry" only for a case the
  signed-in operator owns and may write, once the inquiry is held for review, nothing is in
  flight, the review is one a settled receipt can answer and no result is published. An
  unclaimed case is claimed with the ordinary ownership control first, so the resume never
  stands in for taking the case. The resume is separate from "Return to automation", and a
  settlement notice reports how many sends the transport settled. The separate delivery
  field shows the current inquiry's send state, and unresolved effects still block handback.
- `packages/ui` does not yet export primitives, so these components are local. Moving them
  into the shared package is a follow-up for the UI owner; the class names are namespaced
  `operator-*` to avoid collisions with other routes.

## Follow-on wiring

- J: mount the layout under the authenticated operator area, keep the cookie httpOnly, and
  set `TEEKIROL_API_URL` in the deployment environment.
- C/D: sign-in, sign-out and session expiry routes; the console links to none of them yet.
- H-chat owns the customer-facing route and shares only the design tokens.
