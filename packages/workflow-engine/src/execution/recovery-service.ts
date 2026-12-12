import { isTerminalOperationStatus, isUnknownOutcome, planOperationRetry } from '@teekirol/shared-types';
import type { CaseOriginPurpose, CaseOriginRefusal, Operation } from '@teekirol/shared-types';

import type { ExecutionService } from './execution-service.js';
import type { ExecutionClock, ExecutionScope, ExecutionStorePort, LeaseState } from './ports.js';
import type {
  DispatchOutcome,
  ReconcileOutcome,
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

/** The reason a reconciliation can end in review, taken from the outcome itself. */
type ReconcileReviewReason = Extract<ReconcileOutcome, { readonly kind: 'pending_review' }>['reason'];

/**
 * The case origin's decision for one recovery attempt.
 *
 * `not_found` covers an operation this tenant does not hold and a binding that no longer names the
 * case the operation sits on, so a crossed case cannot be probed through recovery. `refused`
 * carries the bounded copy of the refusal code: the quarantine row written in the same transaction
 * is the evidence, and no stored value reaches the caller as text.
 */
type RecoveryOriginDecision =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly operation: Operation; readonly reason: string }
  | { readonly kind: 'admitted'; readonly operation: Operation };

/** One recovery attempt's locked state: the origin's decision, and the lease only when admitted. */
type RecoveryOpening =
  | Exclude<RecoveryOriginDecision, { readonly kind: 'admitted' }>
  | { readonly kind: 'admitted'; readonly operation: Operation; readonly lease: LeaseState };

/**
 * The bounded sentence recovery reports for an origin refusal, per refusal code.
 *
 * The code is the whole detail: no stored row, no origin kind and no free text reach the copy, and
 * nothing here is described as a provider outage, because a refused attempt asks no provider. The
 * quarantine row committed beside the refusal is what an operator reads.
 */
const ORIGIN_REFUSAL_COPY: Readonly<Record<CaseOriginRefusal, string>> = {
  conversations_v1_origin:
    'the case arrived through the partner API, which may be read, replied to and handed off but never booked; the refusal is quarantined for an operator',
  ambiguous_origin:
    'the case origin is ambiguous, so no booking or reconciliation may act on it; the refusal is quarantined for an operator',
  capability_exceeded:
    'the case origin does not carry booking capability, so recovery will not act on this operation; the refusal is quarantined for an operator',
  missing_origin:
    'the case has no recorded origin, so recovery will not act on this operation; the refusal is quarantined for an operator',
};

/**
 * The bounded sentence for a reconciliation that ended in review.
 *
 * A refused origin is reported as a refusal rather than as an unreachable provider: nothing was
 * observed and no lookup ran, so a provider explanation would be false.
 */
const RECONCILE_REVIEW_COPY: Readonly<Record<ReconcileReviewReason, string>> = {
  origin_refused:
    'the case origin does not admit reconciling this operation, so nothing was observed and no provider was asked; the refusal is quarantined for an operator',
  lookup_unsupported:
    'the provider cannot report the outcome of this operation; an operator must resolve it',
  lookup_unavailable:
    'the provider could not be reached to resolve the outcome; an operator must resolve it',
};

/**
 * The action recovery would take on this operation, which is the action the origin decides.
 *
 * A terminal or unresolved operation can only be reconciled, so that is the purpose the fence
 * names; anything else may be repeated, and a repeat claims the write. Naming the action keeps a
 * repeat's refusal distinct in the ledger from a lookup's, so the recorded evidence says which
 * attempt was refused instead of one vague recovery refusal.
 */
function recoveryPurposeFor(operation: Operation): CaseOriginPurpose {
  const reconcileOnly =
    isTerminalOperationStatus(operation.status) ||
    isUnknownOutcome(operation) ||
    operation.requiresReconciliation;
  return reconcileOnly ? 'reconciliation' : 'effect_claim';
}

/**
 * Recovery for writes whose worker, connection or provider stopped mid-flight.
 *
 * The order of preference is fixed and conservative:
 *
 * 1. The case origin decides first. The operation, its case and the case's durable origin are
 *    resolved and locked under the store's lock order, the operation is reloaded under those
 *    locks and the origin is asked before any terminal, pending, lease-age or no-actor shortcut
 *    is taken. A held binding the origin refuses commits its quarantine row and is reported as
 *    `pending_review` for that operation; an absent operation, or one whose binding no longer
 *    names the case it sits on, is `not_found`. So a repeat, a lookup and a "nothing to do"
 *    answer are all given only where the origin admits the action.
 * 2. A terminal operation is left alone. `rejected` and `failed` mean the backend refused
 *    and nothing was written; repeating them needs a new confirmation, not a recovery.
 * 3. An unknown outcome is reconciled through the connector's lookup. Nothing is retried
 *    before the lookup answers.
 * 4. A dispatch whose lease expired may be repeated only when the provider deduplicates
 *    the operation key, because that is the only case where a repeat cannot apply the
 *    write twice. The repeat reuses the same operation id and key.
 * 5. Without deduplication the operation is reconciled if the provider can report it, and
 *    otherwise left `pending_review` for an operator. A scheduled sweep never guesses.
 * 6. A lease cancelled by a handoff is never redispatched: the operator owns the case.
 *
 * `recoverDue` is what the scheduler J owns calls. It reads the recoverable page for one
 * company and recovers each operation through `recover`, so every page entry — a freshly
 * written operation stuck in an impossible `pending`, a stale lease or one this sweep has
 * never seen — passes the same origin decision before any provider is asked. It does not
 * create or authorise writes on its own, and it needs `actorId` before it will repeat a write.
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
    const detectedAt = this.clock.now();

    const opening = await this.store.transaction<RecoveryOpening>(request.companyId, async (scope) => {
      // The origin locks the case anchor and the operation row first, and the operation is
      // reloaded under those locks, so everything branched on below is the locked row. A refusal
      // returns instead of throwing, which commits the quarantine row it wrote.
      const decision = await this.decideOrigin(scope, request.companyId, request.operationId, detectedAt);
      if (decision.kind !== 'admitted') return decision;

      const lease = await scope.operations.readLease({
        companyId: request.companyId,
        operationId: request.operationId,
      });
      return { kind: 'admitted', operation: decision.operation, lease };
    });

    if (opening.kind === 'not_found') return { kind: 'not_found', operationId: request.operationId };
    if (opening.kind === 'refused') {
      return { kind: 'pending_review', operation: opening.operation, reason: opening.reason };
    }

    const { operation, lease } = opening;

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
          reason: RECONCILE_REVIEW_COPY[reconcile.reason],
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

  /**
   * Resolve, lock and decide the case origin for one recovery attempt, inside the caller's
   * transaction.
   *
   * The binding is held first, in the store's lock order, and the operation is reloaded under
   * those locks: the row recovery branches on afterwards is the locked one, never a value read
   * before the lock. An absent binding, or one that no longer names the case the reloaded
   * operation sits on, is answered as `not_found`, so an operation this tenant does not hold and a
   * crossed case stay indistinguishable from one that never existed.
   *
   * The decision names the action recovery would take, so a repeat and a lookup each record their
   * own refusal instead of sharing one row. A refusal writes its quarantine row here and returns:
   * the caller returns too, which commits the evidence instead of rolling it back. Only the
   * bounded copy of the refusal code travels, and no provider is reached on either path.
   */
  private async decideOrigin(
    scope: ExecutionScope,
    companyId: string,
    operationId: string,
    detectedAt: string,
  ): Promise<RecoveryOriginDecision> {
    const binding = await scope.origin.lockOperation(companyId, operationId);
    if (binding === null) return { kind: 'not_found' };

    const operation = await scope.operations.findById(companyId, operationId);
    if (operation === null || operation.caseId !== binding.caseId) return { kind: 'not_found' };

    const authority = await scope.origin.authorizeBookingMutation({
      companyId,
      caseId: binding.caseId,
      purpose: recoveryPurposeFor(operation),
      operationId,
      // Stable per operation, so a repeated sweep reuses this operation's quarantine row rather
      // than appending a second refusal for the same target.
      targetKey: operationId,
      detectedAt,
    });
    if (authority.allowed) return { kind: 'admitted', operation };

    return { kind: 'refused', operation, reason: ORIGIN_REFUSAL_COPY[authority.refusal] };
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
      if (reconcile.kind === 'pending_review') {
        // A refused reconciliation is the origin's answer about this operation, not the provider's
        // answer about the key, so it keeps its own copy and is never reported as unavailable.
        return {
          kind: 'pending_review',
          operation: reconcile.operation,
          reason:
            reconcile.reason === 'origin_refused'
              ? RECONCILE_REVIEW_COPY.origin_refused
              : lookupSupported
                ? 'the provider has no record of this operation key; a repeat needs a fresh confirmation'
                : 'the provider neither deduplicates nor reports this operation key; an operator must resolve it',
        };
      }
      return {
        kind: 'pending_review',
        operation,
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
