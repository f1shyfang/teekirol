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
