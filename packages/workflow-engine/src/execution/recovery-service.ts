import { isTerminalOperationStatus, isUnknownOutcome, planOperationRetry } from '@teekirol/shared-types';
import type { Operation } from '@teekirol/shared-types';

import type { ExecutionService } from './execution-service.js';
import type { ExecutionClock, ExecutionStorePort, LeaseState } from './ports.js';
import type {
  DispatchOutcome,
  RecoverRequest,
  RecoveryOutcome,
  RecoverySweepRequest,
} from './types.js';

export interface RecoveryServiceDependencies {
  readonly store: ExecutionStorePort;
  readonly execution: ExecutionService;
  readonly clock: ExecutionClock;
  /** Default page size for a sweep. */
  readonly limit?: number;
}

const DEFAULT_SWEEP_LIMIT = 50;

/**
 * Recovery for writes whose worker, connection or provider stopped mid-flight.
 *
 * The order of preference is fixed and conservative:
 *
 * 1. A terminal operation is left alone. `rejected` and `failed` mean the backend refused
 *    and nothing was written; repeating them needs a new confirmation, not a recovery.
 * 2. An unknown outcome is reconciled through the connector's lookup. Nothing is retried
 *    before the lookup answers.
 * 3. A dispatch whose lease expired may be repeated only when the provider deduplicates
 *    the operation key, because that is the only case where a repeat cannot apply the
 *    write twice. The repeat reuses the same operation id and key.
 * 4. Without deduplication the operation is reconciled if the provider can report it, and
 *    otherwise left `pending_review` for an operator. A scheduled sweep never guesses.
 * 5. A lease cancelled by a handoff is never redispatched: the operator owns the case.
 *
 * `recoverDue` is what the scheduler J owns calls. It reads the recoverable page for one
 * company and returns one outcome per operation; it does not create or authorise writes
 * on its own, and it needs `actorId` before it will repeat a write.
 */
export class RecoveryService {
  private readonly store: ExecutionStorePort;
  private readonly execution: ExecutionService;
  private readonly clock: ExecutionClock;
  private readonly limit: number;

  constructor(dependencies: RecoveryServiceDependencies) {
    this.store = dependencies.store;
    this.execution = dependencies.execution;
    this.clock = dependencies.clock;
    this.limit = dependencies.limit ?? DEFAULT_SWEEP_LIMIT;
  }

  /** Recover one operation. Safe to call repeatedly. */
  async recover(request: RecoverRequest): Promise<RecoveryOutcome> {
    const read = await this.store.transaction(request.companyId, async (scope) => {
      const operation = await scope.operations.findById(request.companyId, request.operationId);
      if (operation === null) return null;
      const lease = await scope.operations.readLease({
        companyId: request.companyId,
        operationId: request.operationId,
      });
      return { operation, lease };
    });
    if (read === null) return { kind: 'not_found', operationId: request.operationId };

    const { operation, lease } = read;

    if (isTerminalOperationStatus(operation.status) && !operation.requiresReconciliation) {
      const plan = planOperationRetry(operation);
      return {
        kind: 'settled',
        operation,
        note:
          plan.retry === 'allowed'
            ? `the operation is ${operation.status}; a repeat needs a fresh confirmation and a new operation`
            : `the operation is ${operation.status}; ${plan.reason}`,
      };
    }

    if (isUnknownOutcome(operation) || operation.requiresReconciliation) {
      const reconcile = await this.execution.reconcile({
        companyId: request.companyId,
        operationId: request.operationId,
      });
      if (reconcile.kind === 'reconciled') {
        return { kind: 'reconciled', operation: reconcile.operation, reconcile };
      }
      if (reconcile.kind === 'pending_review') {
        return {
          kind: 'pending_review',
          operation: reconcile.operation,
          reason:
            reconcile.reason === 'lookup_unsupported'
              ? 'the provider cannot report the outcome of this operation; an operator must resolve it'
              : 'the provider could not be reached to resolve the outcome; an operator must resolve it',
        };
      }
      if (reconcile.kind === 'not_required') {
        return { kind: 'settled', operation: reconcile.operation, note: 'the operation needed no reconciliation' };
      }
      return { kind: 'not_found', operationId: request.operationId };
    }

    if (operation.status === 'pending') {
      return { kind: 'awaiting_dispatch', operation };
    }

    // `in_flight`, non-terminal, not unknown: a worker claimed it and stopped.
    return this.recoverInterrupted(request, operation, lease);
  }

  /** Recover every operation the store reports as interrupted for one company. */
  async recoverDue(request: RecoverySweepRequest): Promise<RecoveryOutcome[]> {
    const staleBefore = request.staleBefore ?? this.clock.now();
    const operations = await this.store.listRecoverableOperations({
      companyId: request.companyId,
      staleBefore,
      limit: request.limit ?? this.limit,
    });

    const outcomes: RecoveryOutcome[] = [];
    for (const operation of operations) {
      outcomes.push(
        await this.recover({
          companyId: request.companyId,
          operationId: operation.operationId,
          ...(request.actorId === undefined ? {} : { actorId: request.actorId }),
        }),
      );
    }
    return outcomes;
  }

  private async recoverInterrupted(
    request: RecoverRequest,
    operation: Operation,
    lease: LeaseState,
  ): Promise<RecoveryOutcome> {
    if (lease.kind === 'held' && Date.parse(lease.expiresAt) > Date.parse(this.clock.now())) {
      return { kind: 'in_progress', operation };
    }
    if (lease.kind === 'cancelled') {
      return {
        kind: 'pending_review',
        operation,
        reason: `the dispatch lease was cancelled by ${lease.reason}; the case owner continues manually`,
      };
    }

    const idempotent = operation.connector.idempotentWrite;
    const lookupSupported = operation.connector.lookupSupported;
    const expiredClaimToken = lease.kind === 'expired' ? lease.claimToken : undefined;

    if (expiredClaimToken === undefined) {
      return {
        kind: 'pending_review',
        operation,
        reason: 'the operation is in flight but no expired lease is recorded, so a repeat cannot be proven safe',
      };
    }

    if (!idempotent) {
      // No deduplication: ask the provider rather than re-issue the key.
      const reconcile = await this.execution.reconcile({
        companyId: request.companyId,
        operationId: request.operationId,
        includeInterrupted: true,
      });
      if (reconcile.kind === 'reconciled') {
        return { kind: 'reconciled', operation: reconcile.operation, reconcile };
      }
      return {
        kind: 'pending_review',
        operation: reconcile.kind === 'pending_review' ? reconcile.operation : operation,
        reason: lookupSupported
          ? 'the provider has no record of this operation key; a repeat needs a fresh confirmation'
          : 'the provider neither deduplicates nor reports this operation key; an operator must resolve it',
      };
    }

    if (request.actorId === undefined) {
      return {
        kind: 'pending_review',
        operation,
        reason: 'no verified subject was supplied, so recovery will not authorise a repeat',
      };
    }

    const dispatch: DispatchOutcome = await this.execution.redispatchAfterLease({
      companyId: request.companyId,
      operationId: request.operationId,
      actorId: request.actorId,
      correlationId: request.correlationId ?? `recovery:${request.operationId}`,
      expiredClaimToken,
    });

    if (dispatch.kind === 'confirmed' || dispatch.kind === 'rejected' || dispatch.kind === 'failed' || dispatch.kind === 'unknown') {
      return { kind: 'redispatched', operation: dispatch.operation, dispatch };
    }
    if (dispatch.kind === 'blocked') {
      return {
        kind: 'pending_review',
        operation,
        reason: `the repeat was refused (${dispatch.block.code}): ${dispatch.block.detail}`,
      };
    }
    return {
      kind: 'pending_review',
      operation,
      reason: `the repeat did not start (${dispatch.kind}); an operator must resolve the operation`,
    };
  }
}
