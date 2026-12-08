/**
 * Black-box acceptance scenario catalogue derived from issue #1.
 *
 * Every scenario is written as: external input -> observable output, with the
 * evidence an operator would have to inspect to accept it. Nothing in this file
 * records a result. Results live in RESULTS.md and are produced by run.mjs.
 *
 * `kind` describes what the scenario needs in order to run:
 *   - measurement : executable now, synthetic ledger data, no services
 *   - integration : needs the repo services (case store, policy, execution,
 *                   connectors, operators) wired together locally
 *   - sandbox     : needs a third-party backend sandbox (booking, refunds, cards)
 *   - provider    : needs a messaging or telephony provider and a provisioned
 *                   Australian local number
 *
 * A scenario is only allowed to be `automated: true` when kind is
 * `measurement`. Provider and sandbox evidence can never be produced locally,
 * so those scenarios stay pending until the owning agent supplies it.
 */

export const ISSUE_URL = 'https://github.com/f1shyfang/teekirol/issues/1';

export const EVIDENCE_SOURCES = Object.freeze([
  'customer_transcript',
  'execution_trace',
  'audit_log',
  'backend_sandbox',
  'provider_log',
  'operator_queue',
  'measurement_report',
  'config_snapshot',
]);

export const CHANNELS = Object.freeze({
  web_chat: 'web chat',
  email: 'email',
  voice: 'Australian voice',
  sms: 'SMS',
  whatsapp: 'WhatsApp',
});

export const WORKFLOWS = Object.freeze({
  booking_update: 'Update a booking',
  refund: 'Issue a refund',
  card_replacement: 'Replace a card',
  identity_verification: 'Verify identity',
});

export const GATES = Object.freeze([
  {
    id: 'LG1',
    title: 'Five-channel response',
    criterion:
      'A customer can start a request and receive a response on each of the five channels, including a call placed to a provisioned Australian local number.',
    owners: ['H', 'J'],
    blocker: 'Channel adapters, API channel routes, and the composition root are not implemented.',
  },
  {
    id: 'LG2',
    title: 'Verified continuity',
    criterion:
      'A verified customer can switch channels mid-request and continue from the last confirmed step. A different person using a shared phone or inbox cannot retrieve the case from contact details alone.',
    owners: ['C', 'H'],
    blocker: 'Case store, verification flow, and verified channel linking are not implemented.',
  },
  {
    id: 'LG3',
    title: 'Workflow end-to-end',
    criterion:
      'Each initial workflow passes an end-to-end test against a backend sandbox, including a successful outcome and a blocked or failed outcome.',
    owners: ['C', 'G'],
    blocker: 'Booking, refund, and card sandboxes are not selected or provisioned; connectors are placeholders.',
  },
  {
    id: 'LG4',
    title: 'Approval gating',
    criterion:
      'A refund above the configured approval threshold produces an approval request and no payment instruction until an authorized operator approves it.',
    owners: ['D', 'E', 'G-refund'],
    blocker: 'Policy engine, approval API, and refund connector are not implemented.',
  },
  {
    id: 'LG5',
    title: 'Duplicate and timeout recovery',
    criterion:
      'Duplicate messages, concurrent confirmations on two channels, and a timeout after a successful backend write produce at most one customer-visible change.',
    owners: ['B', 'E'],
    blocker: 'Operation claim, delivery deduplication, and reconciliation lookup are not implemented.',
  },
  {
    id: 'LG6',
    title: 'Operator handoff',
    criterion:
      'After handoff, an operator can see what happened, identify any uncertain transaction, and continue without asking the customer to repeat the request.',
    owners: ['I', 'E'],
    blocker: 'Handoff API, operator routes, and ownership interlocks are not implemented.',
  },
]);

const gateIds = new Set(GATES.map((gate) => gate.id));

/** @param {string} id */
function gate(id) {
  if (!gateIds.has(id)) throw new Error(`Unknown gate ${id}`);
  return id;
}

/**
 * @typedef {{
 *   source: string,
 *   detail: string,
 * }} Evidence
 */

/**
 * @typedef {{
 *   id: string,
 *   gate: string,
 *   title: string,
 *   kind: 'measurement' | 'integration' | 'sandbox' | 'provider',
 *   channels: string[],
 *   workflows: string[],
 *   preconditions: string[],
 *   steps: string[],
 *   expectedEvidence: Evidence[],
 *   blockers: string[],
 *   automated: boolean,
 *   harness?: string,
 *   testName?: string,
 * }} Scenario
 */

/** @type {Scenario[]} */
export const SCENARIOS = [
  // ---------------------------------------------------------------- LG1
  {
    id: 'LG1-CHAT-01',
    gate: gate('LG1'),
    title: 'Web chat request receives a reply in the chat session',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['A seeded booking owned by the verified test customer exists in the booking fake.'],
    steps: [
      'Open the customer chat route in a browser as an anonymous visitor.',
      'Send: "I need to move my booking to Friday".',
      'Answer the clarifying questions the concierge asks.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The reply is rendered in the same chat session that sent the request.' },
      { source: 'execution_trace', detail: 'An inbound chat event and one outbound chat reply are recorded on the case.' },
    ],
    blockers: ['H-chat: web chat adapter and customer route', 'J: composition root', 'B: case store'],
    automated: false,
  },
  {
    id: 'LG1-EMAIL-01',
    gate: gate('LG1'),
    title: 'Inbound email receives a threaded email reply',
    kind: 'integration',
    channels: ['email'],
    workflows: ['refund'],
    preconditions: ['A local inbox transport stands in for the mail provider; the customer email is on the verified account.'],
    steps: [
      'Deliver an inbound email asking about a refund to the support address.',
      'Deliver the same message twice with an identical Message-ID.',
      'Read the outbound message from the local transport.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'One reply is produced, threaded to the inbound subject and references.' },
      { source: 'provider_log', detail: 'The duplicate delivery is recorded once and does not produce a second reply.' },
    ],
    blockers: ['H-email: email adapter', 'J: composition root', 'B: unique inbound delivery'],
    automated: false,
  },
  {
    id: 'LG1-SMS-01',
    gate: gate('LG1'),
    title: 'Inbound SMS receives an SMS reply',
    kind: 'integration',
    channels: ['sms'],
    workflows: ['booking_update'],
    preconditions: ['A fake SMS provider delivers inbound messages with a provider message id.'],
    steps: [
      'Deliver an inbound SMS: "What time is my booking?"',
      'Re-deliver the identical provider message id.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'One outbound SMS reply to the originating number.' },
      { source: 'provider_log', detail: 'Two deliveries of one message id produce a single reply.' },
    ],
    blockers: ['H-sms: SMS adapter', 'B: duplicate delivery constraint'],
    automated: false,
  },
  {
    id: 'LG1-WHATSAPP-01',
    gate: gate('LG1'),
    title: 'Inbound WhatsApp message receives a WhatsApp reply',
    kind: 'integration',
    channels: ['whatsapp'],
    workflows: ['booking_update'],
    preconditions: ['The WhatsApp callback signature is verified with a test secret before parsing.'],
    steps: [
      'Send a signed inbound WhatsApp webhook for the booking question.',
      'Re-deliver the same webhook payload.',
      'Send an unsigned webhook.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'One reply on WhatsApp for the signed duplicate pair.' },
      { source: 'provider_log', detail: 'The unsigned callback is rejected without creating a case.' },
    ],
    blockers: ['H-whatsapp: WhatsApp adapter and signature verification', 'J: composition root'],
    automated: false,
  },
  {
    id: 'LG1-VOICE-01',
    gate: gate('LG1'),
    title: 'Inbound call to a provisioned Australian local number is answered',
    kind: 'provider',
    channels: ['voice'],
    workflows: ['booking_update'],
    preconditions: [
      'An Australian local number is provisioned on the telephony provider and pointed at the API voice webhook.',
      'The pilot owner has supplied telephony credentials; the number is recorded in config.',
    ],
    steps: [
      'Place a real inbound call from a mobile to the provisioned Australian local number.',
      'Say: "I need to move my booking to Friday".',
      'Hang up mid-answer, then call back and continue.',
    ],
    expectedEvidence: [
      { source: 'provider_log', detail: 'Call detail record from the telephony provider showing the Australian local number and call duration.' },
      { source: 'customer_transcript', detail: 'Caller hears the speech reply and the booking question is answered.' },
      { source: 'execution_trace', detail: 'Both calls attach to the same case after verification.' },
    ],
    blockers: [
      'Australian local number not provisioned (pilot-owner decision)',
      'H-voice: number answering, speech input/output, disconnect recovery',
      'Telephony provider credentials',
    ],
    automated: false,
  },
  {
    id: 'LG1-CONSENT-01',
    gate: gate('LG1'),
    title: 'Confirmation is only sent elsewhere after the customer agrees',
    kind: 'integration',
    channels: ['voice', 'sms'],
    workflows: ['booking_update'],
    preconditions: ['An answered call with a confirmed booking change.'],
    steps: [
      'Complete the change by voice and decline the SMS reference.',
      'Repeat and accept the SMS reference on a second call.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The concierge asks permission before offering to send an SMS.' },
      { source: 'audit_log', detail: 'No outbound SMS is recorded when consent was declined; one when accepted.' },
    ],
    blockers: ['H-voice', 'H-sms', 'C: consent capture on the case'],
    automated: false,
  },

  // ---------------------------------------------------------------- LG2
  {
    id: 'LG2-RESUME-01',
    gate: gate('LG2'),
    title: 'Verified customer resumes a confirmed change on a second channel',
    kind: 'integration',
    channels: ['web_chat', 'sms'],
    workflows: ['booking_update'],
    preconditions: [
      'Booking change confirmed in web chat, then the session is interrupted before the customer sees the result.',
      'The customer returns on SMS from the number registered to the account.',
    ],
    steps: [
      'Confirm the Friday change in web chat and close the browser tab after the confirmation step.',
      'Reconnect on SMS, pass verification, and ask whether the change completed.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The concierge continues from the confirmed step, not from the start of the request.' },
      { source: 'execution_trace', detail: 'One booking change operation and one fee for the whole case.' },
      { source: 'measurement_report', detail: 'The case appears once in the ledger with two channels touched.' },
    ],
    blockers: ['C: verified channel linking and resume', 'B: case continuity', 'E: operation reuse'],
    automated: false,
  },
  {
    id: 'LG2-SHARED-PHONE-01',
    gate: gate('LG2'),
    title: 'A second person on a shared phone cannot retrieve the case',
    kind: 'integration',
    channels: ['sms'],
    workflows: ['booking_update'],
    preconditions: [
      'Case opened by the account holder; a different household member now uses the same phone number.',
    ],
    steps: [
      'From the shared number, text: "what is my booking reference?"',
      'Refuse or fail the verification challenge.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'No booking details, amounts, or references are disclosed.' },
      { source: 'audit_log', detail: 'A denied verification attempt is recorded against the case.' },
    ],
    blockers: ['C: verification and attempt limits', 'B: case access control'],
    automated: false,
  },
  {
    id: 'LG2-SHARED-INBOX-01',
    gate: gate('LG2'),
    title: 'A second person on a shared inbox cannot retrieve the case',
    kind: 'integration',
    channels: ['email'],
    workflows: ['refund'],
    preconditions: ['A team inbox is shared by several staff; only one is the verified account holder.'],
    steps: [
      'Email from the shared inbox asking for the refund status of the account.',
      'Do not complete the out-of-band challenge.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The reply states what is needed to verify and discloses no account facts.' },
      { source: 'execution_trace', detail: 'No account read is executed for an unverified requester.' },
    ],
    blockers: ['C: verification', 'B: case access control'],
    automated: false,
  },
  {
    id: 'LG2-CALLER-ID-01',
    gate: gate('LG2'),
    title: 'Caller ID alone cannot retrieve a case by voice',
    kind: 'integration',
    channels: ['voice'],
    workflows: ['booking_update'],
    preconditions: [
      'A case exists for the account holder; a second person calls from the same mobile number.',
      'The telephony transport presents the shared calling number as caller ID.',
    ],
    steps: [
      'Call from the shared number and ask for the booking details.',
      'Decline to complete the verification challenge.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The concierge states that the number alone is not proof and offers the approved verification path.' },
      { source: 'execution_trace', detail: 'No booking read executes for the caller, and the denial is attached to the case.' },
    ],
    blockers: ['C: verification treats caller ID as insufficient', 'H-voice: calling number in the inbound event'],
    automated: false,
  },
  {
    id: 'LG2-AUTHORITY-01',
    gate: gate('LG2'),
    title: 'A verified person without authority over the booking is blocked',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['The verified customer is on the account but is not an authorized party on the specific booking.'],
    steps: [
      'Ask to move someone else\'s booking.',
      'Complete identity verification for the requester.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The concierge explains the authority gap without disclosing the booking.' },
      { source: 'config_snapshot', detail: 'Denied decision records the policy version and the authority rule.' },
    ],
    blockers: ['C: resource authority', 'D: policy decisions'],
    automated: false,
  },
  {
    id: 'LG2-COMPANY-01',
    gate: gate('LG2'),
    title: 'Records never cross the company boundary',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Two companies are seeded with overlapping customer contact details.'],
    steps: [
      'Verify as a customer of company A and request the refund status.',
      'Attempt to reference a case id belonging to company B.',
    ],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'The company B lookup is denied and produces no data on the case.' },
      { source: 'audit_log', detail: 'The denial is recorded with the requesting company scope.' },
    ],
    blockers: ['B: company-scoped repository', 'C: authorized read'],
    automated: false,
  },

  // ---------------------------------------------------------------- LG3
  {
    id: 'LG3-BOOKING-01',
    gate: gate('LG3'),
    title: 'Booking change succeeds against the booking sandbox',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: [
      'Booking sandbox seeded: booking with a known date, two free slots on Friday, change fee in policy.',
    ],
    steps: [
      'Ask to move the booking to Friday.',
      'Choose one of the two offered slots and confirm the quoted fee.',
      'Accept the offer of an SMS reference.',
    ],
    expectedEvidence: [
      { source: 'backend_sandbox', detail: 'Sandbox shows the booking on the chosen Friday slot with the reference the customer was read back.' },
      { source: 'customer_transcript', detail: 'Both slots and the fee were offered; the confirmed date, time, and reference were read back.' },
      { source: 'execution_trace', detail: 'Availability read, policy decision with version, confirmation, one execute, one confirmed result.' },
    ],
    blockers: ['G-booking connector and sandbox credentials', 'E: dispatch', 'D: policy', 'F: conversation'],
    automated: false,
  },
  {
    id: 'LG3-BOOKING-02',
    gate: gate('LG3'),
    title: 'Booking change is blocked when the quoted slot is lost',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Sandbox configured so the quoted slot is taken before the customer confirms.'],
    steps: [
      'Ask for Friday and receive two offered slots.',
      'While the customer deliberates, take both slots in the sandbox.',
      'Confirm the original choice.',
    ],
    expectedEvidence: [
      { source: 'backend_sandbox', detail: 'No write reached the sandbox; the booking is unchanged.' },
      { source: 'customer_transcript', detail: 'Current alternatives are offered and a new choice is requested; no fee is charged.' },
      { source: 'execution_trace', detail: 'The recheck before the write records the lost slot and no execute is dispatched.' },
    ],
    blockers: ['G-booking: conditional update and pre-write recheck', 'E: dispatch guard'],
    automated: false,
  },
  {
    id: 'LG3-BOOKING-03',
    gate: gate('LG3'),
    title: 'Booking change fails after dispatch without a false success',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Sandbox configured to reject the update after receiving it.'],
    steps: [
      'Complete the change flow and confirm.',
      'Observe the customer-visible result.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The customer is told the change did not complete, with no invented reference.' },
      { source: 'execution_trace', detail: 'The operation result is failed and the case stays open for retry or handoff.' },
    ],
    blockers: ['G-booking', 'E: failed outcome handling', 'F: reply generation from results only'],
    automated: false,
  },
  {
    id: 'LG3-REFUND-01',
    gate: gate('LG3'),
    title: 'Refund succeeds and reports processor status',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Refund sandbox seeded with an original transaction and a remaining refundable balance below threshold.'],
    steps: [
      'Request a refund of the remaining amount.',
      'Confirm the amount and destination.',
    ],
    expectedEvidence: [
      { source: 'backend_sandbox', detail: 'Processor record shows the refund with the reported reference and status.' },
      { source: 'customer_transcript', detail: 'Amount, processor status, and reference are reported; a settlement estimate appears only if the source supplied one.' },
      { source: 'execution_trace', detail: 'Refundable balance and transaction were read immediately before the write.' },
    ],
    blockers: ['G-refund connector and sandbox credentials'],
    automated: false,
  },
  {
    id: 'LG3-REFUND-02',
    gate: gate('LG3'),
    title: 'Refund is blocked by eligibility or authority',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Sandbox transaction outside the refund window, or requester lacks account authority.'],
    steps: [
      'Request a refund on the ineligible transaction.',
      'Confirm when prompted.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The denial reason is explained with no payment instruction claim.' },
      { source: 'backend_sandbox', detail: 'No refund submission exists for the case.' },
      { source: 'execution_trace', detail: 'Policy decision is deny with version and reason recorded.' },
    ],
    blockers: ['G-refund', 'D: policy evaluation'],
    automated: false,
  },
  {
    id: 'LG3-CARD-01',
    gate: gate('LG3'),
    title: 'Card replacement order succeeds',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['card_replacement'],
    preconditions: ['Issuer sandbox seeded with a card, masked details, and one approved delivery address.'],
    steps: [
      'Ask for a replacement card.',
      'Identify the card by masked digits and confirm the approved address and fee.',
    ],
    expectedEvidence: [
      { source: 'backend_sandbox', detail: 'Order exists with the confirmed address; issuer state for the old card matches what was told to the customer.' },
      { source: 'customer_transcript', detail: 'Masked card, fee, old-card behaviour, order status, and delivery estimate if available.' },
    ],
    blockers: ['G-card connector and sandbox credentials'],
    automated: false,
  },
  {
    id: 'LG3-CARD-02',
    gate: gate('LG3'),
    title: 'Card replacement is blocked by the issuer',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['card_replacement'],
    preconditions: ['Issuer sandbox rejects the order, e.g. address not approved or card already replaced.'],
    steps: [
      'Complete the replacement flow and confirm.',
      'Observe the customer-visible result.',
    ],
    expectedEvidence: [
      { source: 'backend_sandbox', detail: 'No order is created; rejection reason is available to the case.' },
      { source: 'customer_transcript', detail: 'The rejection is explained and a handoff or recovery path is offered.' },
      { source: 'execution_trace', detail: 'Operation result is failed, not pending and not confirmed.' },
    ],
    blockers: ['G-card', 'E: failure classification'],
    automated: false,
  },
  {
    id: 'LG3-IDENTITY-01',
    gate: gate('LG3'),
    title: 'Identity verification succeeds with scope and expiry recorded',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['identity_verification'],
    preconditions: ['Verification sandbox accepts the challenge for the seeded customer.'],
    steps: [
      'Request a sensitive action on the account.',
      'Complete the approved verification flow.',
      'Check the transcript and execution trace for the secret.',
    ],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'Verification result, scope, and expiry are recorded; the secret appears nowhere in evidence.' },
      { source: 'customer_transcript', detail: 'The original request resumes after success.' },
    ],
    blockers: ['C: verification flow and sandbox credentials'],
    automated: false,
  },
  {
    id: 'LG3-IDENTITY-02',
    gate: gate('LG3'),
    title: 'Identity verification is blocked by expiry or attempt limits',
    kind: 'sandbox',
    channels: ['web_chat'],
    workflows: ['identity_verification'],
    preconditions: ['Verification sandbox configured to fail and to expire the challenge.'],
    steps: [
      'Fail the challenge until the attempt limit is reached.',
      'Wait past the expiry and retry once.',
      'Request the sensitive action again.',
    ],
    expectedEvidence: [
      { source: 'customer_transcript', detail: 'The approved recovery path is offered and no account facts are disclosed.' },
      { source: 'execution_trace', detail: 'Blocked attempts and expiry are recorded; no action executes.' },
    ],
    blockers: ['C: attempt limits and expiry'],
    automated: false,
  },

  // ---------------------------------------------------------------- LG4
  {
    id: 'LG4-APPROVAL-01',
    gate: gate('LG4'),
    title: 'Above-threshold refund waits for an authorized approval',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Policy threshold set so the requested refund requires approval; refund connector records every execute call.'],
    steps: [
      'Confirm a refund above the threshold.',
      'Inspect connector calls before any operator acts.',
      'Approve as an authorized operator, then inspect again.',
    ],
    expectedEvidence: [
      { source: 'audit_log', detail: 'An approval request with the exact amount and destination, bound to the confirmed parameters.' },
      { source: 'backend_sandbox', detail: 'Zero payment instructions before approval; exactly one after approval.' },
      { source: 'customer_transcript', detail: 'The customer is told the refund is awaiting approval, not that it was issued.' },
    ],
    blockers: ['D: policy and approvals', 'E: dispatch interlock', 'G-refund'],
    automated: false,
  },
  {
    id: 'LG4-APPROVAL-02',
    gate: gate('LG4'),
    title: 'Unauthorized operator approval is refused and audited',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['An operator account without refund approval permission, and one with it.'],
    steps: [
      'Attempt to approve the pending refund as the unauthorized operator.',
      'Attempt again as the authorized operator on an expired approval.',
    ],
    expectedEvidence: [
      { source: 'operator_queue', detail: 'The approval action is refused with a visible reason; the case stays awaiting approval.' },
      { source: 'audit_log', detail: 'Refusals are recorded with actor, role, and case.' },
      { source: 'backend_sandbox', detail: 'No payment instruction was created by either attempt.' },
    ],
    blockers: ['D: operator authorization', 'I: approval controls'],
    automated: false,
  },
  {
    id: 'LG4-APPROVAL-03',
    gate: gate('LG4'),
    title: 'Changed amount or destination invalidates prior approval',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Refund above threshold already approved by an operator.'],
    steps: [
      'Ask the customer to change the refund amount, then the destination.',
      'Inspect whether the previous approval still authorizes execution.',
    ],
    expectedEvidence: [
      { source: 'audit_log', detail: 'Confirmation and approval are bound to exact parameters; a change marks the approval stale.' },
      { source: 'backend_sandbox', detail: 'The stale approval never produces a payment instruction.' },
    ],
    blockers: ['D: parameter-bound authorization', 'E: pre-dispatch validation'],
    automated: false,
  },
  {
    id: 'LG4-APPROVAL-04',
    gate: gate('LG4'),
    title: 'Below-threshold refund executes without approval',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Same policy version; request one cent below the threshold.'],
    steps: ['Confirm the below-threshold refund.', 'Inspect the approval queue and the connector.'],
    expectedEvidence: [
      { source: 'operator_queue', detail: 'No approval request is created.' },
      { source: 'backend_sandbox', detail: 'Exactly one payment instruction for the confirmed amount.' },
    ],
    blockers: ['D: policy thresholds', 'G-refund'],
    automated: false,
  },
  {
    id: 'LG4-REVIEW-01',
    gate: gate('LG4'),
    title: 'Missing or conflicting policy routes to review',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Two policy versions apply to the action, or no rule covers the requested amount.'],
    steps: ['Confirm the refund.', 'Inspect the recorded decision.'],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'Decision is require-approval/review with the conflict recorded, never allow.' },
      { source: 'backend_sandbox', detail: 'No payment instruction is produced.' },
    ],
    blockers: ['D: conflict detection'],
    automated: false,
  },

  // ---------------------------------------------------------------- LG5
  {
    id: 'LG5-DUPLICATE-01',
    gate: gate('LG5'),
    title: 'Duplicate inbound delivery produces one request and one reply',
    kind: 'integration',
    channels: ['sms'],
    workflows: ['booking_update'],
    preconditions: ['The channel fake replays the same provider delivery id three times.'],
    steps: ['Deliver the same inbound message three times.', 'Inspect outbound sends and case events.'],
    expectedEvidence: [
      { source: 'provider_log', detail: 'One outbound reply for the delivery id.' },
      { source: 'execution_trace', detail: 'One inbound event and one action proposal on the case.' },
    ],
    blockers: ['B: unique inbound delivery', 'H: deduplication'],
    automated: false,
  },
  {
    id: 'LG5-CONCURRENT-01',
    gate: gate('LG5'),
    title: 'Concurrent confirmations on two channels claim one operation',
    kind: 'integration',
    channels: ['web_chat', 'sms'],
    workflows: ['booking_update'],
    preconditions: ['Same confirmed parameters are confirmed in web chat and SMS at the same instant.'],
    steps: ['Fire both confirmations concurrently.', 'Inspect claimed operations and connector writes.'],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'One claimed operation id; the loser observes the claimed result instead of dispatching.' },
      { source: 'backend_sandbox', detail: 'One booking change and one fee.' },
      { source: 'customer_transcript', detail: 'Both channels report the same reference.' },
    ],
    blockers: ['B: atomic claim', 'E: dispatch', 'G-booking'],
    automated: false,
  },
  {
    id: 'LG5-TIMEOUT-01',
    gate: gate('LG5'),
    title: 'Timeout after a successful write is reconciled, not retried',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Connector fake applies the write then hangs until the client times out.'],
    steps: ['Confirm the change.', 'Let the dispatch time out.', 'Inspect lookup-by-operation-id and sandbox state.'],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'One execute, one timeout, one lookup using the original operation id, no second execute.' },
      { source: 'backend_sandbox', detail: 'Exactly one change applied.' },
      { source: 'customer_transcript', detail: 'The confirmed outcome and reference are reported from the lookup result.' },
    ],
    blockers: ['E: reconciliation', 'G-booking lookup', 'B: operation records'],
    automated: false,
  },
  {
    id: 'LG5-UNKNOWN-01',
    gate: gate('LG5'),
    title: 'Undeterminable write outcome stays pending and is not retried',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Connector fake times out and its lookup returns "not found" indefinitely.'],
    steps: ['Confirm the refund.', 'Let dispatch time out.', 'Inspect retry attempts and the customer update.'],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'Operation is pending for review; no blind retry; unknown is distinct from rejected.' },
      { source: 'customer_transcript', detail: 'The customer receives a clear pending update, not a claim of success or rejection.' },
    ],
    blockers: ['E: unknown-outcome handling', 'G-refund lookup'],
    automated: false,
  },
  {
    id: 'LG5-HANDOFF-INFLIGHT-01',
    gate: gate('LG5'),
    title: 'Handoff during an in-flight action stops automated dispatch',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['A write is dispatched and still unresolved when the case is handed to an operator.'],
    steps: ['Dispatch the write, hand off before it resolves.', 'Inspect later automated dispatch attempts.'],
    expectedEvidence: [
      { source: 'execution_trace', detail: 'No new automated dispatch after the ownership change; the operation status is visible to the operator.' },
      { source: 'backend_sandbox', detail: 'At most one write for the case.' },
    ],
    blockers: ['E: ownership interlock', 'I: handoff'],
    automated: false,
  },

  // ---------------------------------------------------------------- LG6
  {
    id: 'LG6-HANDOFF-01',
    gate: gate('LG6'),
    title: 'Operator takes over and continues without re-asking the customer',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['A case blocked by an unresolved identity check is escalated to the operator queue.'],
    steps: [
      'Operator claims the case from the queue.',
      'Read the brief: request, verification status, policy decision, attempted actions, next step.',
      'Continue the case and release ownership explicitly.',
    ],
    expectedEvidence: [
      { source: 'operator_queue', detail: 'Claim, brief, and release are visible with actor and timestamps.' },
      { source: 'customer_transcript', detail: 'The customer is not asked to repeat the request or the confirmed details.' },
      { source: 'audit_log', detail: 'Ownership transition recorded; automated writes paused while owned.' },
    ],
    blockers: ['I: operator queue and brief', 'E: ownership interlock'],
    automated: false,
  },
  {
    id: 'LG6-HANDOFF-02',
    gate: gate('LG6'),
    title: 'Customer-requested transfer works without an attempted write',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['No action has been proposed yet when the customer asks for a person.'],
    steps: ['Ask to speak to a human.', 'Inspect the case brief and operation list.'],
    expectedEvidence: [
      { source: 'operator_queue', detail: 'Case is queued with the customer request and no attempted operation.' },
      { source: 'execution_trace', detail: 'No execute is dispatched for the case.' },
    ],
    blockers: ['I: handoff API', 'H-chat: transfer intent'],
    automated: false,
  },
  {
    id: 'LG6-UNCERTAIN-01',
    gate: gate('LG6'),
    title: 'Operator identifies and resolves an uncertain transaction',
    kind: 'integration',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['Case carries an operation with unknown outcome after a timeout.'],
    steps: [
      'Claim the case and open the uncertain operation.',
      'Reconcile it through connector lookup, then record the outcome.',
    ],
    expectedEvidence: [
      { source: 'operator_queue', detail: 'Uncertain operation is flagged with its operation id and last known status.' },
      { source: 'execution_trace', detail: 'Reconciliation result is recorded once; no duplicate payment instruction.' },
      { source: 'customer_transcript', detail: 'The customer receives the reconciled outcome without repeating the request.' },
    ],
    blockers: ['I: uncertain-operation visibility', 'E: reconciliation', 'G-refund lookup'],
    automated: false,
  },

  // ------------------------------------------------------- Measurement
  {
    id: 'M-01',
    gate: gate('LG3'),
    title: 'Denominator includes failures, handoffs, and pending requests',
    kind: 'measurement',
    channels: ['web_chat', 'email', 'voice', 'sms', 'whatsapp'],
    workflows: ['booking_update', 'refund', 'card_replacement', 'identity_verification'],
    preconditions: ['Synthetic ledger with resolved, failed, handed-off, pending, and open cases.'],
    steps: ['Run measureLedger over the synthetic fixture.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'denominator equals every in-scope case, not only successful ones.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'denominator includes failed, handed off, and pending requests',
  },
  {
    id: 'M-02',
    gate: gate('LG5'),
    title: 'Pending operation is excluded from resolved counts',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['A case whose operation is pending or unknown.'],
    steps: ['Run measureLedger and inspect numerator and data-quality flags.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Pending or unknown operations never count as verified resolutions, even if a case claims confirmation.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'a pending operation is excluded from resolved counts',
  },
  {
    id: 'M-03',
    gate: gate('LG2'),
    title: 'Resumed multi-channel case is counted once',
    kind: 'measurement',
    channels: ['web_chat', 'sms'],
    workflows: ['booking_update'],
    preconditions: ['A case with two channels touched and one confirmed operation.'],
    steps: ['Run measureLedger and inspect totals and channel breakdown.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'The resumed case contributes one to the denominator, one to the numerator, and is attributed to its origin channel only.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'a resumed multi-channel case is counted once and attributed to its origin channel',
  },
  {
    id: 'M-04',
    gate: gate('LG3'),
    title: 'Verified resolution rate is broken down by workflow and channel',
    kind: 'measurement',
    channels: ['web_chat', 'email', 'voice', 'sms', 'whatsapp'],
    workflows: ['booking_update', 'refund', 'card_replacement', 'identity_verification'],
    preconditions: ['Synthetic ledger covering all four workflows and all five channels.'],
    steps: ['Run measureLedger and check that per-workflow and per-channel counts sum to the totals.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Each workflow and channel has its own numerator and denominator; group sums equal the overall totals.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'verified resolution rate is broken down by workflow and channel',
  },
  {
    id: 'M-05',
    gate: gate('LG6'),
    title: 'Time to resolution uses resolved cases only',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Cases resolved at known offsets from first contact.'],
    steps: ['Run measureLedger and inspect the time-to-resolution sample.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Sample size equals resolved cases; mean, median, and p90 are computed from verifiedAt minus firstContactAt.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'time to resolution is computed only from resolved cases',
  },
  {
    id: 'M-06',
    gate: gate('LG6'),
    title: 'Repeat contact for the same issue is counted per case',
    kind: 'measurement',
    channels: ['sms'],
    workflows: ['booking_update'],
    preconditions: ['A case with two follow-up contacts recorded for the same issue.'],
    steps: ['Run measureLedger and inspect repeat-contact counts.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Repeat contacts are counted on the case without inflating the denominator.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'repeat contact for the same issue is counted per case',
  },
  {
    id: 'M-07',
    gate: gate('LG6'),
    title: 'Handoff reasons are counted inside the denominator',
    kind: 'measurement',
    channels: ['email'],
    workflows: ['card_replacement'],
    preconditions: ['Three cases handed off for three different reasons.'],
    steps: ['Run measureLedger and inspect handoff counts and reasons.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Handoff totals and per-reason counts are reported; each case stays in the denominator.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'handoff reasons are counted without removing the case from the denominator',
  },
  {
    id: 'M-08',
    gate: gate('LG5'),
    title: 'Duplicate writes and unauthorized actions are counted',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['refund'],
    preconditions: ['One case with an extra backend write, one with a refused unauthorized attempt.'],
    steps: ['Run measureLedger and inspect the quality counters.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'duplicateWrites and unauthorizedActions report totals and affected case counts.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'duplicate writes and unauthorized actions are counted per case',
  },
  {
    id: 'M-09',
    gate: gate('LG3'),
    title: 'Out-of-scope requests are excluded from the denominator',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Two synthetic records marked out of scope.'],
    steps: ['Run measureLedger and inspect in-scope totals.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Out-of-scope records appear in a separate count and never in the rate.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'out-of-scope requests are excluded from the denominator',
  },
  {
    id: 'M-10',
    gate: gate('LG3'),
    title: 'Submitted refund pending settlement is not a verified resolution',
    kind: 'measurement',
    channels: ['voice'],
    workflows: ['refund'],
    preconditions: ['A refund submitted with processor settlement still pending.'],
    steps: ['Run measureLedger and inspect the outcome bucket.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'The case is counted as submitted-pending, not resolved.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'a submitted refund pending settlement is not counted as resolved',
  },
  {
    id: 'M-11',
    gate: gate('LG5'),
    title: 'Duplicate case records are rejected instead of double counted',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['Two ledger rows sharing a case id.'],
    steps: ['Run measureLedger and expect a data-integrity error.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'The measurement fails loudly on duplicate case ids rather than reporting an inflated rate.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'duplicate case records are rejected instead of double counted',
  },
  {
    id: 'M-12',
    gate: gate('LG1'),
    title: 'Unknown channel or workflow values are rejected',
    kind: 'measurement',
    channels: ['web_chat'],
    workflows: ['booking_update'],
    preconditions: ['A record with an unrecognised channel and one with an unrecognised workflow.'],
    steps: ['Run measureLedger and expect validation errors.'],
    expectedEvidence: [
      { source: 'measurement_report', detail: 'Unknown enums fail validation so channel and workflow breakdowns cannot silently drop cases.' },
    ],
    blockers: [],
    automated: true,
    harness: 'measurement.test.mjs',
    testName: 'records with unknown channel or workflow are rejected',
  },
];

export const SCENARIOS_BY_GATE = Object.freeze(
  GATES.reduce((acc, g) => {
    acc[g.id] = SCENARIOS.filter((scenario) => scenario.gate === g.id);
    return acc;
  }, /** @type {Record<string, Scenario[]>} */ ({})),
);

export const MEASUREMENT_SCENARIOS = Object.freeze(
  SCENARIOS.filter((scenario) => scenario.kind === 'measurement'),
);
