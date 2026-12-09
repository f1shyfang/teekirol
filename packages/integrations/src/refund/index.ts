/**
 * Provider-neutral refund connector and its reusable sandbox fake.
 *
 * Everything the rest of teekirol needs from the refund workflow is exported here. The
 * method names and semantics, for wiring (assignment J) and execution (assignment E):
 *
 * - `RefundConnector.read(request, context)` — implements shared-types `ReadConnector`.
 *   Reads the original transaction, the authoritative destination and the remaining
 *   refundable balance from the provider. Use it to quote, and re-read it before a
 *   commit; never carry a balance from an earlier turn into a reply.
 * - `RefundConnector.execute(request, context)` — implements `ExecuteConnector`. Takes
 *   the confirmed `parameters` plus the `confirmedParametersDigest` the customer agreed
 *   to, and returns `confirmed` (the processor accepted the instruction,
 *   `data.state = 'submitted'`), `rejected` (definitive, nothing written), `failed`
 *   (provider error, nothing written) or `unknown` (may have been applied — reconcile,
 *   never report either way). The operation key arrives in `context.operationKey` and is
 *   used verbatim for deduplication.
 * - `RefundConnector.lookupByOperationKey(operationKey, context)` — implements
 *   `OperationLookupConnector`. Resolves an unknown outcome: `found` with a status,
 *   `not_found` when the provider has no record, `unavailable` when it cannot answer yet.
 * - `RefundConnector.readSettlement(refundReference, context)` — reads the processor's
 *   settlement state. This, not `execute`, is the evidence that a refund completed.
 * - `RefundConnector.guarantees` — `{ connectorId, idempotentWrite, lookupSupported }` as
 *   declared by the provider adapter; `planOperationRetry` consumes it.
 * - `RefundProvider` — the port a real payments adapter implements. The atomicity,
 *   deduplication and lookup guarantees it must provide are documented on
 *   `RefundProvider.submitRefund`.
 * - `createSandboxRefundProvider` — the sandbox fake used by tests, with fault injection
 *   (`control.failNextSubmission`, `control.changeDestination`,
 *   `control.applyExternalRefund`, `control.settle`, `control.fail`).
 * - `handleRefundConnectorRequest` — wire-level dispatch for a shared
 *   `connector-request` document, answering with a `connector-response`.
 * - `refundParametersDigest` / `refundOperationKey` — the digest to bind confirmations and
 *   approvals to, and a deterministic operation key shared across channels and retries.
 *
 * Submission and settlement are different facts. `execute` establishes that the
 * processor accepted a refund instruction and returned a reference; the money has not
 * moved. `readSettlement` establishes that the processor reports the refund settled. A
 * customer reply may say "submitted, settlement pending" after the first and may only
 * say "refunded" after the second.
 */

export {
  REFUND_DESTINATION_KINDS,
  REFUND_PARAMETER_KEYS,
  parseRefundParameters,
  refundDestinationFingerprint,
  refundOperationKey,
  refundParametersDigest,
  sameDestination,
} from './parameters.js';
export type { RefundDestination, RefundDestinationKind, RefundParameters, RefundParametersParseResult } from './parameters.js';

export type {
  OriginalTransaction,
  RefundDestinationSnapshot,
  RefundFailure,
  RefundLookup,
  RefundOperationStatus,
  RefundProvider,
  RefundProviderError,
  RefundProviderRead,
  RefundRecord,
  RefundSettlement,
  RefundSettlementRead,
  RefundState,
  RefundSubmissionAttempt,
  RefundSubmissionOutcome,
  RefundSubmissionRequest,
  SettlementEstimate,
  UnknownOutcomeReason,
} from './provider.js';

export { RefundConnector } from './connector.js';
export type {
  RefundCommitRequest,
  RefundConnectorOptions,
  RefundReadRequest,
  RefundSubmission,
  RefundView,
} from './connector.js';

export { createSandboxRefundProvider } from './sandbox.js';
export type {
  SandboxPaymentSeed,
  SandboxRefundControl,
  SandboxRefundProvider,
  SandboxRefundProviderOptions,
  SandboxSubmissionFailure,
} from './sandbox.js';

export { handleRefundConnectorRequest } from './wire.js';
