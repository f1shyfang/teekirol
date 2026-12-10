/**
 * Team of Agents coordination: the fixed plan, the deterministic gate, the two
 * least-privilege specialists, the send boundary and the maintenance sweep.
 *
 * Exported for the composition root:
 *
 * - `CoordinationCoordinator` — `propose`, `consent`, `cancel`, `status`, `runDueWork`,
 *   `maintenance`, `ingestReply`, `release`, `resumeBlocker`.
 * - `evaluateOutreachGate` — the exact checks that must pass immediately before a send.
 * - `assertOutreachPlan`, `instantiateOutreachTasks` — the frozen template.
 * - the fixture specialists and the reply-handle helpers.
 * - the port types in `ports.ts` that the API implements and the store backs.
 * - the content guard port in `content-guard.ts` that every durable boundary calls.
 *
 * No Nest registration, no scheduler and no HTTP route lives in this module.
 */
export * from './types.js';
export * from './ports.js';
export * from './deps.js';
export * from './content-guard.js';
export * from './plan.js';
export * from './gate.js';
export * from './specialists.js';
export * from './support.js';
export * from './dispatch.js';
export * from './coordinator.js';
