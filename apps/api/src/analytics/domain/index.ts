/**
 * The deterministic analytics domain.
 *
 * Five reducers, each pure and each scoped to one tenant and one subject:
 *
 * - `evaluateRubric` grades a subject under a pinned rubric version from reply-issuance facts;
 * - `classifyTicketTopic` assigns exactly one primary driver, or an explicit non-answer;
 * - `compareTopicWindows` compares two adjacent complete weeks and ranks only when ready;
 * - `reduceFeeDisclosure` binds the quote, the delivered offer and the follow-up turn;
 * - `draftCoachingProposals` turns a flagged driver and proven triples into draft data.
 *
 * `evaluateShadowEligibility` is separate on purpose: it screens billing eligibility from
 * authoritative outcome facts alone, in the decision table's order, with no QA in scope.
 *
 * A following integration pass reads PostgreSQL and the read-only fixture ledger into the
 * fact types these functions declare; nothing here touches a database, a clock, a network
 * or an outbound message.
 */
export * from './input-digest.js';
export * from './rubric.js';
export * from './topics.js';
export * from './trends.js';
export * from './fee-disclosure.js';
export * from './coaching.js';
export * from './shadow.js';
