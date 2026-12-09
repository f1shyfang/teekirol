/**
 * Operations: reading and resolving backend writes from the API process.
 *
 * J wires this directory into the Nest module graph:
 *
 * - provide `OPERATIONS_DEPENDENCIES` with `ExecutionService`, `RecoveryService`, the
 *   `ExecutionStorePort` implementation and a clock;
 * - provide `OPERATIONS_SERVICE` as `new OperationsService(deps)`;
 * - register `OperationsController`;
 * - attach the authenticated `AuthenticatedActor` to `request.actor` in a guard.
 *
 * No module, scheduler or guard is defined here on purpose: those are the composition
 * root's boundary.
 */
export * from './operations.types.js';
export * from './operations.service.js';
export * from './operations.controller.js';
