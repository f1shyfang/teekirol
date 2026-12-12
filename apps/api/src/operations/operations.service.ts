import { hasAuthorityForCase, isIdentityEstablished } from '@teekirol/shared-types';
import type { AuthenticatedActor } from '@teekirol/shared-types';
import {
  describeError,
  RecoveryService,
  ExecutionService,
  type ExecutionClock,
  type ExecutionStorePort,
  type ReconcileOutcome,
} from '@teekirol/workflow-engine';

import {
  toAttentionItem,
  toOperationView,
  type AttentionItem,
  type OperationView,
  type OperationsOutcome,
} from './operations.types.js';

/** Injection token for the dependencies, so J's module can provide them. */
export const OPERATIONS_DEPENDENCIES = Symbol('TEEKIROL_OPERATIONS_DEPENDENCIES');
/** Injection token for the service itself. */
export const OPERATIONS_SERVICE = Symbol('TEEKIROL_OPERATIONS_SERVICE');

export interface OperationsDependencies {
  readonly execution: ExecutionService;
  readonly recovery: RecoveryService;
  readonly store: ExecutionStorePort;
  readonly clock: ExecutionClock;
  /** Page size for the attention list. */
  readonly attentionLimit?: number;
}

const DEFAULT_ATTENTION_LIMIT = 50;

type ReconcileReviewReason = Extract<ReconcileOutcome, { readonly kind: 'pending_review' }>['reason'];

/**
 * The bounded sentence for a reconciliation that ended in review.
 *
 * A refused origin is reported as the case's own refusal rather than as an unreachable provider:
 * nothing was observed and no lookup ran, so naming an outage would be false. The wording is
 * fixed and identical for every origin refusal, so the answer cannot be used to learn how a case
 * was classified.
 */
const RECONCILE_REVIEW_REASON: Readonly<Record<ReconcileReviewReason, string>> = {
  origin_refused: 'this case does not admit reconciling this operation; nothing was observed',
  lookup_unsupported: 'the provider cannot report this operation; resolve it manually',
  lookup_unavailable: 'the provider could not be reached to resolve this operation',
};

/**
 * The operations surface J wires.
 *
 * It never dispatches a write. A write is dispatched by `ExecutionService.dispatch` from
 * the composition root, as the verified subject, after the customer has confirmed: an
 * operator reading a case must not be able to turn a status page into a backend change.
 * What this service does is read operation state, ask the provider to resolve an unknown
 * outcome, and run recovery that cannot re-issue a write (no verified subject is supplied,
 * so recovery only reconciles and reports).
 *
 * Every method is company-scoped from the authenticated actor: the company is a parameter
 * of the store transaction, and the case authority check runs before any record is read.
 */
export class OperationsService {
  private readonly dependencies: OperationsDependencies;

  constructor(dependencies: OperationsDependencies) {
    this.dependencies = dependencies;
  }

  /** One operation, if the actor may read the case it belongs to. */
  async describe(actor: AuthenticatedActor, operationId: string): Promise<OperationsOutcome<OperationView>> {
    const operation = await this.dependencies.execution.find(actor.companyId, operationId);
    if (operation === null) return notFound(operationId);
    const refusal = this.authorize(actor, operation.caseId, 'read');
    if (refusal !== null) return refusal;
    return { ok: true, value: toOperationView(operation) };
  }

  /**
   * Operations that need a human: an unknown outcome, or a non-terminal operation whose
   * dispatch lease expired. The list is company-scoped and empty for an actor without
   * identity assurance.
   */
  async listNeedingAttention(
    actor: AuthenticatedActor,
    limit = this.dependencies.attentionLimit ?? DEFAULT_ATTENTION_LIMIT,
  ): Promise<OperationsOutcome<AttentionItem[]>> {
    if (!isIdentityEstablished(actor)) return unauthorized('the actor identity is not established');
    try {
      const operations = await this.dependencies.store.listRecoverableOperations({
        companyId: actor.companyId,
        staleBefore: this.dependencies.clock.now(),
        limit,
      });
      const visible: AttentionItem[] = [];
      for (const operation of operations) {
        if (this.authorize(actor, operation.caseId, 'read') !== null) continue;
        visible.push(toAttentionItem(operation));
      }
      return { ok: true, value: visible };
    } catch (error) {
      return unavailable(error);
    }
  }

  /**
   * Ask the provider what happened to an operation key. Requires write authority on the
   * case because the recorded outcome changes what the customer is told.
   */
  async reconcile(actor: AuthenticatedActor, operationId: string): Promise<OperationsOutcome<OperationView>> {
    const operation = await this.dependencies.execution.find(actor.companyId, operationId);
    if (operation === null) return notFound(operationId);
    const refusal = this.authorize(actor, operation.caseId, 'write');
    if (refusal !== null) return refusal;

    try {
      const outcome = await this.dependencies.execution.reconcile({
        companyId: actor.companyId,
        operationId,
        includeInterrupted: true,
      });
      if (outcome.kind === 'not_found') return notFound(operationId);
      if (outcome.kind === 'pending_review') {
        return { ok: false, status: 409, reason: RECONCILE_REVIEW_REASON[outcome.reason] };
      }
      return { ok: true, value: toOperationView(outcome.operation) };
    } catch (error) {
      return unavailable(error);
    }
  }

  /**
   * Run recovery for one operation without a verified subject, so a crash or a timeout is
   * reconciled and never re-dispatched from this surface.
   */
  async recover(actor: AuthenticatedActor, operationId: string): Promise<OperationsOutcome<OperationView>> {
    const operation = await this.dependencies.execution.find(actor.companyId, operationId);
    if (operation === null) return notFound(operationId);
    const refusal = this.authorize(actor, operation.caseId, 'write');
    if (refusal !== null) return refusal;

    try {
      const outcome = await this.dependencies.recovery.recover({
        companyId: actor.companyId,
        operationId,
      });
      if (outcome.kind === 'not_found') return notFound(operationId);
      if (outcome.kind === 'pending_review') {
        return { ok: false, status: 409, reason: outcome.reason };
      }
      if (outcome.kind === 'awaiting_dispatch') {
        return { ok: false, status: 409, reason: 'the operation has not been dispatched' };
      }
      return { ok: true, value: toOperationView(outcome.operation) };
    } catch (error) {
      return unavailable(error);
    }
  }

  private authorize(
    actor: AuthenticatedActor,
    caseId: string,
    permission: 'read' | 'write',
  ): OperationsOutcome<never> | null {
    if (!isIdentityEstablished(actor)) return unauthorized('the actor identity is not established');
    if (!hasAuthorityForCase(actor, 'case', caseId, caseId, permission)) {
      return unauthorized('the actor may not read or act on this case');
    }
    return null;
  }
}

function notFound(operationId: string): OperationsOutcome<never> {
  return { ok: false, status: 404, reason: `operation ${operationId} was not found` };
}

function unauthorized(reason: string): OperationsOutcome<never> {
  return { ok: false, status: 403, reason };
}

function unavailable(error: unknown): OperationsOutcome<never> {
  return { ok: false, status: 503, reason: `the operation store is unavailable: ${describeError(error)}` };
}
