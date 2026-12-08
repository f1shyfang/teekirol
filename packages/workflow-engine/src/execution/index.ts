/**
 * Reliable execution.
 *
 * The services here own the dispatch boundary: they revalidate the records a write
 * depends on, claim one operation atomically, call the provider, record a durable
 * outcome, and recover what a crash or timeout left undecided.
 *
 * Exported for the composition root (J):
 *
 * - `ExecutionService` — `prepare`, `dispatch`, `redispatchAfterLease`, `reconcile`, `find`.
 * - `RecoveryService` — `recover`, `recoverDue`.
 * - `HandoffService` — `open`, `close`.
 * - `evaluateExecutionGuard` — the exact-identity checks that complement the shared
 *   `evaluateDispatchGuard`.
 * - `bindWorkflowResource` — the exact resource a typed workflow request names.
 * - the port types in `ports.ts` that B implements over Prisma and J injects.
 *
 * No Nest registration, no scheduler and no HTTP route lives in this package.
 */
export * from './types.js';
export * from './ports.js';
export * from './errors.js';
export * from './binding.js';
export * from './guard.js';
export * from './execution-service.js';
export * from './recovery-service.js';
export * from './handoff-service.js';
export { appendAudit, addMillis, describeError } from './audit.js';
