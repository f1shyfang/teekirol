/**
 * Deterministic, versioned company policy and approval decisions.
 *
 * This module is the policy half of the concierge backend: it decides whether a
 * confirmed action may run, binds customer confirmations and operator approvals to the
 * exact action parameters, records the audit trail for both, and resolves where an
 * approval or a review is escalated.
 *
 * Entry points for wiring:
 *
 * - `PolicyRegistry` — read a company's documents, evaluate a proposal, resolve an
 *   escalation destination.
 * - `evaluatePolicyDecision` — the pure evaluator, when the caller already has the
 *   documents.
 * - `createApprovalRequest`, `decideApproval`, `validateApprovalForConsumption` — the
 *   approval lifecycle, validated when approving and again when consuming.
 * - `CompanyPolicyConfigurator` — publish versions, enable or disable actions, set
 *   thresholds and limits, grant or revoke exact-parameter authorizations, and set
 *   escalation destinations.
 * - `policyEvaluatedAuditEvent`, `approvalDecidedAuditEvent` — audit records.
 *
 * See `README.md` in this directory for the semantics each method guarantees.
 */

export * from './types.js';
export * from './deterministic.js';
export * from './parameters.js';
export * from './validation.js';
export * from './ceiling.js';
export * from './evaluator.js';
export * from './escalation.js';
export * from './registry.js';
export * from './approvals.js';
export * from './audit.js';
export * from './config.js';
