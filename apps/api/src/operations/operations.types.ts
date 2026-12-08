import { planOperationRetry } from '@teekirol/shared-types';
import type { AuthenticatedActor, Operation, OperationStatus } from '@teekirol/shared-types';

/**
 * Read models for the operations API.
 *
 * These are the fields an operator needs to answer "what happened, and what is uncertain".
 * They deliberately carry no conversation content and no verification secret: the case
 * holds those, behind its own authorization.
 */

export type OperationNextStep = 'reconcile' | 'retry' | 'manual_review' | 'none';

export interface OperationView {
  readonly operationId: string;
  readonly caseId: string;
  readonly action: Operation['action'];
  readonly status: OperationStatus;
  readonly statusDetail: Operation['statusDetail'];
  readonly externalReference?: string;
  readonly requiresReconciliation: boolean;
  readonly attemptCount: number;
  readonly lastAttemptAt?: string;
  readonly lastReconciledAt?: string;
  readonly nextStep: OperationNextStep;
}

export interface AttentionItem {
  readonly operationId: string;
  readonly caseId: string;
  readonly action: Operation['action'];
  readonly status: OperationStatus;
  readonly statusDetail: Operation['statusDetail'];
  readonly requiresReconciliation: boolean;
  readonly attemptCount: number;
}

export interface OperationsSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface OperationsFailure {
  readonly ok: false;
  /** HTTP status the transport should use. */
  readonly status: number;
  readonly reason: string;
}

export type OperationsOutcome<T> = OperationsSuccess<T> | OperationsFailure;

/** The authenticated actor J's transport guard attaches to the request. */
export interface OperationsHttpRequest {
  readonly actor?: AuthenticatedActor;
}

function nextStepFor(operation: Operation): OperationNextStep {
  const plan = planOperationRetry(operation);
  switch (plan.retry) {
    case 'reconcile_first':
      return 'reconcile';
    case 'allowed':
      return 'retry';
    case 'forbidden':
      if (operation.status === 'confirmed' || operation.status === 'rejected') return 'none';
      if (operation.status === 'unknown') return 'manual_review';
      if (operation.status === 'pending' || operation.status === 'in_flight') return 'none';
      return 'manual_review';
  }
}

export function toOperationView(operation: Operation): OperationView {
  const lastAttempt = operation.attempts[operation.attempts.length - 1];
  return {
    operationId: operation.operationId,
    caseId: operation.caseId,
    action: operation.action,
    status: operation.status,
    statusDetail: operation.statusDetail,
    ...(operation.externalReference === undefined ? {} : { externalReference: operation.externalReference }),
    requiresReconciliation: operation.requiresReconciliation,
    attemptCount: operation.attempts.length,
    ...(lastAttempt?.finishedAt === undefined && lastAttempt?.startedAt === undefined
      ? {}
      : { lastAttemptAt: lastAttempt?.finishedAt ?? lastAttempt?.startedAt }),
    ...(operation.lastReconciledAt === undefined ? {} : { lastReconciledAt: operation.lastReconciledAt }),
    nextStep: nextStepFor(operation),
  };
}

export function toAttentionItem(operation: Operation): AttentionItem {
  return {
    operationId: operation.operationId,
    caseId: operation.caseId,
    action: operation.action,
    status: operation.status,
    statusDetail: operation.statusDetail,
    requiresReconciliation: operation.requiresReconciliation,
    attemptCount: operation.attempts.length,
  };
}
