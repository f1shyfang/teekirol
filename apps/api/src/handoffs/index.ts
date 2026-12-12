/**
 * Operator handoff for teekirol (assignment I).
 *
 * Public surface:
 * - `OperatorHandoffsModule.register(ports)` — Nest module with the operator routes.
 * - `OperatorCaseService` — queue, detail, claim, release, approval decision, operation
 *   review. Framework-free; every dependency is an injected port.
 * - `HandoffIntakeService` — records a customer- or operator-requested transfer before
 *   any operator owns the case.
 * - View types (`CaseQueueView`, `CaseDetailView`, `CaseOwnershipState`, …) that the
 *   Remix operator routes mirror.
 *
 * See README.md for endpoint documentation and the wiring B, D, E and J need.
 */
export * from './domain/detail.js';
export * from './domain/operator.js';
export * from './domain/ports.js';
export * from './domain/queue.js';
export * from './domain/release.js';
export * from './domain/results.js';
export * from './domain/runtime.js';
export {
  ConversationHandoffError,
  HandoffIntakeService,
  conversationHandoffId,
  conversationHandoffRequestEventId,
} from './handoff-intake.service.js';
export type {
  ConversationHandoffClosed,
  ConversationHandoffFailure,
  ConversationHandoffOutcome,
  ConversationHandoffQueued,
  ConversationHandoffRequest,
  HandoffIntakePorts,
  HandoffRequestOutcome,
  RequestHandoffInput,
} from './handoff-intake.service.js';
export { OperatorCaseService } from './operator-case.service.js';
export type {
  CaseOwnershipState,
  ClaimCaseCommand,
  DecideApprovalCommand,
  ManualOutcomeCommand,
  OperatorCaseServicePorts,
  ReleaseCaseCommand,
} from './operator-case.service.js';
export { OperatorHandoffsModule } from './handoffs.module.js';
export type { OperatorHandoffsPorts } from './handoffs.module.js';
export { OperatorCasesController } from './http/operator.controller.js';
export {
  Operator,
  OperatorSessionGuard,
  bearerToken,
} from './http/operator-session.js';
export type { OperatorRequest } from './http/operator-session.js';
export {
  badRequest,
  parseQueueQuery,
  unwrap,
} from './http/wire.js';
export type { ApiEnvelope, ApiErrorBody } from './http/wire.js';
