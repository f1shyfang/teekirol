# Acceptance results

Source: https://github.com/f1shyfang/teekirol/issues/1 (initial assignment Q).

**0 of 6 launch gates verified.** No gate can be verified from local specification tests: each one needs provider, sandbox, or end-to-end evidence from the owning agents.

Generated 2026-12-08T06:34:23.434Z on Node `v26.13.1` from branch `MichaelF/concierge-acceptance`. Regenerate with the command below after any catalogue change.

Local specification suite: 35 passing, 0 failing, 35 discovered, exit 0. That suite exercises measurement and counting semantics on synthetic data only.

## Gate status

| Gate | Criterion | Scenarios | Automated locally | Pending evidence | Status |
| --- | --- | --- | --- | --- | --- |
| LG1 Five-channel response | A customer can start a request and receive a response on each of the five channels, including a call placed to a provisioned Australian local number. | 7 | 1 | 5 integration, 1 provider | pending |
| LG2 Verified continuity | A verified customer can switch channels mid-request and continue from the last confirmed step. A different person using a shared phone or inbox cannot retrieve the case from contact details alone. | 7 | 1 | 6 integration | pending |
| LG3 Workflow end-to-end | Each initial workflow passes an end-to-end test against a backend sandbox, including a successful outcome and a blocked or failed outcome. | 13 | 4 | 9 sandbox | pending |
| LG4 Approval gating | A refund above the configured approval threshold produces an approval request and no payment instruction until an authorized operator approves it. | 5 | 0 | 5 integration | pending |
| LG5 Duplicate and timeout recovery | Duplicate messages, concurrent confirmations on two channels, and a timeout after a successful backend write produce at most one customer-visible change. | 8 | 3 | 5 integration | pending |
| LG6 Operator handoff | After handoff, an operator can see what happened, identify any uncertain transaction, and continue without asking the customer to repeat the request. | 6 | 3 | 3 integration | pending |

## Scenarios by gate

### LG1 · Five-channel response — pending

Criterion: A customer can start a request and receive a response on each of the five channels, including a call placed to a provisioned Australian local number.

Owners: H, J. Blocker: Channel adapters, API channel routes, and the composition root are not implemented.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG1-CHAT-01 Web chat request receives a reply in the chat session | integration | no | H-chat: web chat adapter and customer route; J: composition root; B: case store | customer_transcript: The reply is rendered in the same chat session that sent the request.; execution_trace: An inbound chat event and one outbound chat reply are recorded on the case. |
| LG1-EMAIL-01 Inbound email receives a threaded email reply | integration | no | H-email: email adapter; J: composition root; B: unique inbound delivery | customer_transcript: One reply is produced, threaded to the inbound subject and references.; provider_log: The duplicate delivery is recorded once and does not produce a second reply. |
| LG1-SMS-01 Inbound SMS receives an SMS reply | integration | no | H-sms: SMS adapter; B: duplicate delivery constraint | customer_transcript: One outbound SMS reply to the originating number.; provider_log: Two deliveries of one message id produce a single reply. |
| LG1-WHATSAPP-01 Inbound WhatsApp message receives a WhatsApp reply | integration | no | H-whatsapp: WhatsApp adapter and signature verification; J: composition root | customer_transcript: One reply on WhatsApp for the signed duplicate pair.; provider_log: The unsigned callback is rejected without creating a case. |
| LG1-VOICE-01 Inbound call to a provisioned Australian local number is answered | provider | no | Australian local number not provisioned (pilot-owner decision); H-voice: number answering, speech input/output, disconnect recovery; Telephony provider credentials | provider_log: Call detail record from the telephony provider showing the Australian local number and call duration.; customer_transcript: Caller hears the speech reply and the booking question is answered.; execution_trace: Both calls attach to the same case after verification. |
| LG1-CONSENT-01 Confirmation is only sent elsewhere after the customer agrees | integration | no | H-voice; H-sms; C: consent capture on the case | customer_transcript: The concierge asks permission before offering to send an SMS.; audit_log: No outbound SMS is recorded when consent was declined; one when accepted. |
| M-12 Unknown channel or workflow values are rejected | measurement | yes — records with unknown channel or workflow are rejected | none | measurement_report: Unknown enums fail validation so channel and workflow breakdowns cannot silently drop cases. |

### LG2 · Verified continuity — pending

Criterion: A verified customer can switch channels mid-request and continue from the last confirmed step. A different person using a shared phone or inbox cannot retrieve the case from contact details alone.

Owners: C, H. Blocker: Case store, verification flow, and verified channel linking are not implemented.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG2-RESUME-01 Verified customer resumes a confirmed change on a second channel | integration | no | C: verified channel linking and resume; B: case continuity; E: operation reuse | customer_transcript: The concierge continues from the confirmed step, not from the start of the request.; execution_trace: One booking change operation and one fee for the whole case.; measurement_report: The case appears once in the ledger with two channels touched. |
| LG2-SHARED-PHONE-01 A second person on a shared phone cannot retrieve the case | integration | no | C: verification and attempt limits; B: case access control | customer_transcript: No booking details, amounts, or references are disclosed.; audit_log: A denied verification attempt is recorded against the case. |
| LG2-SHARED-INBOX-01 A second person on a shared inbox cannot retrieve the case | integration | no | C: verification; B: case access control | customer_transcript: The reply states what is needed to verify and discloses no account facts.; execution_trace: No account read is executed for an unverified requester. |
| LG2-CALLER-ID-01 Caller ID alone cannot retrieve a case by voice | integration | no | C: verification treats caller ID as insufficient; H-voice: calling number in the inbound event | customer_transcript: The concierge states that the number alone is not proof and offers the approved verification path.; execution_trace: No booking read executes for the caller, and the denial is attached to the case. |
| LG2-AUTHORITY-01 A verified person without authority over the booking is blocked | integration | no | C: resource authority; D: policy decisions | customer_transcript: The concierge explains the authority gap without disclosing the booking.; config_snapshot: Denied decision records the policy version and the authority rule. |
| LG2-COMPANY-01 Records never cross the company boundary | integration | no | B: company-scoped repository; C: authorized read | execution_trace: The company B lookup is denied and produces no data on the case.; audit_log: The denial is recorded with the requesting company scope. |
| M-03 Resumed multi-channel case is counted once | measurement | yes — a resumed multi-channel case is counted once and attributed to its origin channel | none | measurement_report: The resumed case contributes one to the denominator, one to the numerator, and is attributed to its origin channel only. |

### LG3 · Workflow end-to-end — pending

Criterion: Each initial workflow passes an end-to-end test against a backend sandbox, including a successful outcome and a blocked or failed outcome.

Owners: C, G. Blocker: Booking, refund, and card sandboxes are not selected or provisioned; connectors are placeholders.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG3-BOOKING-01 Booking change succeeds against the booking sandbox | sandbox | no | G-booking connector and sandbox credentials; E: dispatch; D: policy; F: conversation | backend_sandbox: Sandbox shows the booking on the chosen Friday slot with the reference the customer was read back.; customer_transcript: Both slots and the fee were offered; the confirmed date, time, and reference were read back.; execution_trace: Availability read, policy decision with version, confirmation, one execute, one confirmed result. |
| LG3-BOOKING-02 Booking change is blocked when the quoted slot is lost | sandbox | no | G-booking: conditional update and pre-write recheck; E: dispatch guard | backend_sandbox: No write reached the sandbox; the booking is unchanged.; customer_transcript: Current alternatives are offered and a new choice is requested; no fee is charged.; execution_trace: The recheck before the write records the lost slot and no execute is dispatched. |
| LG3-BOOKING-03 Booking change fails after dispatch without a false success | sandbox | no | G-booking; E: failed outcome handling; F: reply generation from results only | customer_transcript: The customer is told the change did not complete, with no invented reference.; execution_trace: The operation result is failed and the case stays open for retry or handoff. |
| LG3-REFUND-01 Refund succeeds and reports processor status | sandbox | no | G-refund connector and sandbox credentials | backend_sandbox: Processor record shows the refund with the reported reference and status.; customer_transcript: Amount, processor status, and reference are reported; a settlement estimate appears only if the source supplied one.; execution_trace: Refundable balance and transaction were read immediately before the write. |
| LG3-REFUND-02 Refund is blocked by eligibility or authority | sandbox | no | G-refund; D: policy evaluation | customer_transcript: The denial reason is explained with no payment instruction claim.; backend_sandbox: No refund submission exists for the case.; execution_trace: Policy decision is deny with version and reason recorded. |
| LG3-CARD-01 Card replacement order succeeds | sandbox | no | G-card connector and sandbox credentials | backend_sandbox: Order exists with the confirmed address; issuer state for the old card matches what was told to the customer.; customer_transcript: Masked card, fee, old-card behaviour, order status, and delivery estimate if available. |
| LG3-CARD-02 Card replacement is blocked by the issuer | sandbox | no | G-card; E: failure classification | backend_sandbox: No order is created; rejection reason is available to the case.; customer_transcript: The rejection is explained and a handoff or recovery path is offered.; execution_trace: Operation result is failed, not pending and not confirmed. |
| LG3-IDENTITY-01 Identity verification succeeds with scope and expiry recorded | sandbox | no | C: verification flow and sandbox credentials | execution_trace: Verification result, scope, and expiry are recorded; the secret appears nowhere in evidence.; customer_transcript: The original request resumes after success. |
| LG3-IDENTITY-02 Identity verification is blocked by expiry or attempt limits | sandbox | no | C: attempt limits and expiry | customer_transcript: The approved recovery path is offered and no account facts are disclosed.; execution_trace: Blocked attempts and expiry are recorded; no action executes. |
| M-01 Denominator includes failures, handoffs, and pending requests | measurement | yes — denominator includes failed, handed off, and pending requests | none | measurement_report: denominator equals every in-scope case, not only successful ones. |
| M-04 Verified resolution rate is broken down by workflow and channel | measurement | yes — verified resolution rate is broken down by workflow and channel | none | measurement_report: Each workflow and channel has its own numerator and denominator; group sums equal the overall totals. |
| M-09 Out-of-scope requests are excluded from the denominator | measurement | yes — out-of-scope requests are excluded from the denominator | none | measurement_report: Out-of-scope records appear in a separate count and never in the rate. |
| M-10 Submitted refund pending settlement is not a verified resolution | measurement | yes — a submitted refund pending settlement is not counted as resolved | none | measurement_report: The case is counted as submitted-pending, not resolved. |

### LG4 · Approval gating — pending

Criterion: A refund above the configured approval threshold produces an approval request and no payment instruction until an authorized operator approves it.

Owners: D, E, G-refund. Blocker: Policy engine, approval API, and refund connector are not implemented.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG4-APPROVAL-01 Above-threshold refund waits for an authorized approval | integration | no | D: policy and approvals; E: dispatch interlock; G-refund | audit_log: An approval request with the exact amount and destination, bound to the confirmed parameters.; backend_sandbox: Zero payment instructions before approval; exactly one after approval.; customer_transcript: The customer is told the refund is awaiting approval, not that it was issued. |
| LG4-APPROVAL-02 Unauthorized operator approval is refused and audited | integration | no | D: operator authorization; I: approval controls | operator_queue: The approval action is refused with a visible reason; the case stays awaiting approval.; audit_log: Refusals are recorded with actor, role, and case.; backend_sandbox: No payment instruction was created by either attempt. |
| LG4-APPROVAL-03 Changed amount or destination invalidates prior approval | integration | no | D: parameter-bound authorization; E: pre-dispatch validation | audit_log: Confirmation and approval are bound to exact parameters; a change marks the approval stale.; backend_sandbox: The stale approval never produces a payment instruction. |
| LG4-APPROVAL-04 Below-threshold refund executes without approval | integration | no | D: policy thresholds; G-refund | operator_queue: No approval request is created.; backend_sandbox: Exactly one payment instruction for the confirmed amount. |
| LG4-REVIEW-01 Missing or conflicting policy routes to review | integration | no | D: conflict detection | execution_trace: Decision is require-approval/review with the conflict recorded, never allow.; backend_sandbox: No payment instruction is produced. |

### LG5 · Duplicate and timeout recovery — pending

Criterion: Duplicate messages, concurrent confirmations on two channels, and a timeout after a successful backend write produce at most one customer-visible change.

Owners: B, E. Blocker: Operation claim, delivery deduplication, and reconciliation lookup are not implemented.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG5-DUPLICATE-01 Duplicate inbound delivery produces one request and one reply | integration | no | B: unique inbound delivery; H: deduplication | provider_log: One outbound reply for the delivery id.; execution_trace: One inbound event and one action proposal on the case. |
| LG5-CONCURRENT-01 Concurrent confirmations on two channels claim one operation | integration | no | B: atomic claim; E: dispatch; G-booking | execution_trace: One claimed operation id; the loser observes the claimed result instead of dispatching.; backend_sandbox: One booking change and one fee.; customer_transcript: Both channels report the same reference. |
| LG5-TIMEOUT-01 Timeout after a successful write is reconciled, not retried | integration | no | E: reconciliation; G-booking lookup; B: operation records | execution_trace: One execute, one timeout, one lookup using the original operation id, no second execute.; backend_sandbox: Exactly one change applied.; customer_transcript: The confirmed outcome and reference are reported from the lookup result. |
| LG5-UNKNOWN-01 Undeterminable write outcome stays pending and is not retried | integration | no | E: unknown-outcome handling; G-refund lookup | execution_trace: Operation is pending for review; no blind retry; unknown is distinct from rejected.; customer_transcript: The customer receives a clear pending update, not a claim of success or rejection. |
| LG5-HANDOFF-INFLIGHT-01 Handoff during an in-flight action stops automated dispatch | integration | no | E: ownership interlock; I: handoff | execution_trace: No new automated dispatch after the ownership change; the operation status is visible to the operator.; backend_sandbox: At most one write for the case. |
| M-02 Pending operation is excluded from resolved counts | measurement | yes — a pending operation is excluded from resolved counts | none | measurement_report: Pending or unknown operations never count as verified resolutions, even if a case claims confirmation. |
| M-08 Duplicate writes and unauthorized actions are counted | measurement | yes — duplicate writes and unauthorized actions are counted per case | none | measurement_report: duplicateWrites and unauthorizedActions report totals and affected case counts. |
| M-11 Duplicate case records are rejected instead of double counted | measurement | yes — duplicate case records are rejected instead of double counted | none | measurement_report: The measurement fails loudly on duplicate case ids rather than reporting an inflated rate. |

### LG6 · Operator handoff — pending

Criterion: After handoff, an operator can see what happened, identify any uncertain transaction, and continue without asking the customer to repeat the request.

Owners: I, E. Blocker: Handoff API, operator routes, and ownership interlocks are not implemented.

| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |
| --- | --- | --- | --- | --- |
| LG6-HANDOFF-01 Operator takes over and continues without re-asking the customer | integration | no | I: operator queue and brief; E: ownership interlock | operator_queue: Claim, brief, and release are visible with actor and timestamps.; customer_transcript: The customer is not asked to repeat the request or the confirmed details.; audit_log: Ownership transition recorded; automated writes paused while owned. |
| LG6-HANDOFF-02 Customer-requested transfer works without an attempted write | integration | no | I: handoff API; H-chat: transfer intent | operator_queue: Case is queued with the customer request and no attempted operation.; execution_trace: No execute is dispatched for the case. |
| LG6-UNCERTAIN-01 Operator identifies and resolves an uncertain transaction | integration | no | I: uncertain-operation visibility; E: reconciliation; G-refund lookup | operator_queue: Uncertain operation is flagged with its operation id and last known status.; execution_trace: Reconciliation result is recorded once; no duplicate payment instruction.; customer_transcript: The customer receives the reconciled outcome without repeating the request. |
| M-05 Time to resolution uses resolved cases only | measurement | yes — time to resolution is computed only from resolved cases | none | measurement_report: Sample size equals resolved cases; mean, median, and p90 are computed from verifiedAt minus firstContactAt. |
| M-06 Repeat contact for the same issue is counted per case | measurement | yes — repeat contact for the same issue is counted per case | none | measurement_report: Repeat contacts are counted on the case without inflating the denominator. |
| M-07 Handoff reasons are counted inside the denominator | measurement | yes — handoff reasons are counted without removing the case from the denominator | none | measurement_report: Handoff totals and per-reason counts are reported; each case stays in the denominator. |

## Measurement semantics

These run locally with no dependencies and no services. They define the counting rules the eventual PostgreSQL query must satisfy.

| Scenario | Rule under test | Test | Gate |
| --- | --- | --- | --- |
| M-01 | Denominator includes failures, handoffs, and pending requests | `denominator includes failed, handed off, and pending requests` | LG3 |
| M-02 | Pending operation is excluded from resolved counts | `a pending operation is excluded from resolved counts` | LG5 |
| M-03 | Resumed multi-channel case is counted once | `a resumed multi-channel case is counted once and attributed to its origin channel` | LG2 |
| M-04 | Verified resolution rate is broken down by workflow and channel | `verified resolution rate is broken down by workflow and channel` | LG3 |
| M-05 | Time to resolution uses resolved cases only | `time to resolution is computed only from resolved cases` | LG6 |
| M-06 | Repeat contact for the same issue is counted per case | `repeat contact for the same issue is counted per case` | LG6 |
| M-07 | Handoff reasons are counted inside the denominator | `handoff reasons are counted without removing the case from the denominator` | LG6 |
| M-08 | Duplicate writes and unauthorized actions are counted | `duplicate writes and unauthorized actions are counted per case` | LG5 |
| M-09 | Out-of-scope requests are excluded from the denominator | `out-of-scope requests are excluded from the denominator` | LG3 |
| M-10 | Submitted refund pending settlement is not a verified resolution | `a submitted refund pending settlement is not counted as resolved` | LG3 |
| M-11 | Duplicate case records are rejected instead of double counted | `duplicate case records are rejected instead of double counted` | LG5 |
| M-12 | Unknown channel or workflow values are rejected | `records with unknown channel or workflow are rejected` | LG1 |

## Reproducing locally

- `node tests/acceptance/run.mjs`
- `node --test tests/acceptance`
- `node tests/acceptance/run.mjs --markdown > tests/acceptance/RESULTS.md`
- `node tests/acceptance/run.mjs --markdown --generated-at 2026-12-08T06:34:23.434Z | diff - tests/acceptance/RESULTS.md`

Requirements: Node 22 or newer and a checkout of this branch. No install step, no database, no credentials, no network.

## What this report does not show

- No provider transport was exercised: no call to an Australian local number, no SMS, WhatsApp, or email delivery.
- No backend sandbox was called: no booking, refund, or card issuer evidence exists.
- No end-to-end request ran through the API, AI service, case store, policy engine, or operator queue.
- `fixtures/ledger-synthetic.json` is synthetic. It proves counting rules, not customer outcomes.

Channels in scope: web chat, email, Australian voice, SMS, WhatsApp. Workflows in scope: Update a booking, Issue a refund, Replace a card, Verify identity.
