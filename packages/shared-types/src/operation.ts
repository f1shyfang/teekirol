import { z } from 'zod';

import {
  actionKindSchema,
  digestSchema,
  operationKeySchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

export const operationStatusSchema = z.enum(['pending', 'in_flight', 'confirmed', 'rejected', 'failed', 'unknown']);

export type OperationStatus = z.infer<typeof operationStatusSchema>;

export const operationStatusDetailSchema = z.enum([
  'awaiting_approval',
  'awaiting_dispatch',
  'dispatched',
  'retrying',
  'timeout_after_write',
  'provider_error',
  'policy_denied',
  'validation_failed',
  'reconciled',
]);

export type OperationStatusDetail = z.infer<typeof operationStatusDetailSchema>;

export const operationAttemptSchema = z
  .object({
    attemptNumber: z.number().int().min(1),
    operationKey: operationKeySchema,
    startedAt: timestampSchema,
    finishedAt: timestampSchema.optional(),
    outcome: z.enum(['succeeded', 'rejected', 'failed', 'unknown']),
  })
  .strict();

export type OperationAttempt = z.infer<typeof operationAttemptSchema>;

export const connectorGuaranteesSchema = z
  .object({
    connectorId: shortTextSchema,
    /** True when the provider deduplicates a repeat of the same operation key. */
    idempotentWrite: z.boolean(),
    /** True when the provider can report the outcome of an operation key after a timeout. */
    lookupSupported: z.boolean(),
  })
  .strict();

export type ConnectorGuarantees = z.infer<typeof connectorGuaranteesSchema>;

/**
 * One logical backend write and its attempt history.
 *
 * `rejected` means the backend definitively refused and nothing was written.
 * `unknown` means the request may have been applied: the outcome must be reconciled
 * with the connector's lookup before any retry, and must never be reported to the
 * customer as either success or failure.
 */
export const operationSchema = z
  .object({
    contractVersion: contractVersionSchema,
    operationId: uuidSchema,
    operationKey: operationKeySchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    proposalId: uuidSchema,
    action: actionKindSchema,
    parametersDigest: digestSchema,
    requestedAt: timestampSchema,
    status: operationStatusSchema,
    statusDetail: operationStatusDetailSchema,
    attempts: z.array(operationAttemptSchema).max(20),
    externalReference: z.string().min(1).max(200).optional(),
    requiresReconciliation: z.boolean(),
    connector: connectorGuaranteesSchema,
    lastReconciledAt: timestampSchema.optional(),
  })
  .strict();

export type Operation = z.infer<typeof operationSchema>;

/** Statuses after which no further automated dispatch may happen. */
export function isTerminalOperationStatus(status: OperationStatus): boolean {
  return status === 'confirmed' || status === 'rejected' || status === 'failed';
}

/** True when the write may have been applied and its outcome is not yet known. */
export function isUnknownOutcome(operation: Operation): boolean {
  return operation.status === 'unknown' || operation.statusDetail === 'timeout_after_write';
}

/** True when the backend definitively refused and nothing changed. */
export function isDefinitiveRejection(operation: Operation): boolean {
  return operation.status === 'rejected' || operation.status === 'failed';
}

export type OperationRetryPlan =
  | { readonly retry: 'allowed'; readonly reason: string }
  | { readonly retry: 'forbidden'; readonly reason: string }
  | { readonly retry: 'reconcile_first'; readonly reason: string };

/**
 * Decide whether the operation may be dispatched again.
 *
 * A confirmed write is never repeated, an unknown outcome is resolved through the
 * connector's lookup before anything else, and a provider that offers neither an
 * idempotent write nor a lookup leaves the operation pending for human review.
 */
export function planOperationRetry(operation: Operation): OperationRetryPlan {
  switch (operation.status) {
    case 'confirmed':
      return { retry: 'forbidden', reason: 'the write is already confirmed' };
    case 'rejected':
      return { retry: 'forbidden', reason: 'the backend rejected the write; a new proposal is required' };
    case 'pending':
    case 'in_flight':
      return { retry: 'forbidden', reason: 'the operation is still in progress' };
    case 'unknown':
      return operation.connector.lookupSupported
        ? { retry: 'reconcile_first', reason: 'the outcome is unknown; look up the operation key before any retry' }
        : { retry: 'forbidden', reason: 'the outcome is unknown and the provider cannot report it; leave it for review' };
    case 'failed':
      if (operation.connector.idempotentWrite) {
        return { retry: 'allowed', reason: 'the provider deduplicates the operation key' };
      }
      return operation.connector.lookupSupported
        ? { retry: 'reconcile_first', reason: 'confirm the failed write was not applied before retrying' }
        : { retry: 'forbidden', reason: 'a repeat could apply the write twice; leave it for review' };
  }
}

/** Apply a lookup result to an operation, keeping the same operation key and id. */
export function reconcileOperation(
  operation: Operation,
  lookup: { found: boolean; status: OperationStatus; externalReference?: string; observedAt: string },
): Operation {
  const base = {
    ...operation,
    requiresReconciliation: false,
    lastReconciledAt: lookup.observedAt,
    attempts: operation.attempts.map((attempt, index) =>
      index === operation.attempts.length - 1 && attempt.outcome === 'unknown'
        ? { ...attempt, outcome: lookup.status === 'confirmed' ? ('succeeded' as const) : attempt.outcome }
        : attempt,
    ),
  };

  if (lookup.found && lookup.status === 'confirmed') {
    return operationSchema.parse({
      ...base,
      status: 'confirmed',
      statusDetail: 'reconciled',
      externalReference: lookup.externalReference ?? operation.externalReference,
    });
  }
  if (lookup.found) {
    return operationSchema.parse({ ...base, status: lookup.status, statusDetail: 'reconciled' });
  }
  return operationSchema.parse({ ...base, status: 'failed', statusDetail: 'reconciled' });
}
