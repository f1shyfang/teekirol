import { isUnknownOutcome, type CaseOwner, type Handoff, type Operation } from '@teekirol/shared-types';

/**
 * Why the owning operator may not hand the case back to automation.
 *
 * Releasing ownership lets automated writes resume, so it is refused while an operation
 * may still change the backend: an in-flight dispatch would otherwise finish after the
 * concierge regained control, and an uncertain outcome must be reconciled first.
 */
export type ReleaseBlockReason =
  | 'not_case_owner'
  | 'operation_in_flight'
  | 'uncertain_operation'
  | 'coordination_pending';

export interface ReleaseInterlock {
  readonly allowed: boolean;
  readonly reason?: ReleaseBlockReason;
  readonly detail?: string;
}

export interface ReleaseInterlockInput {
  readonly owner: CaseOwner;
  readonly handoff: Handoff | null;
  readonly operations: readonly Operation[];
  readonly operatorId: string;
  /**
   * Why an outreach send must be resolved first, from the coordination records.
   *
   * A claim fences future sends but cannot recall a message that may already have left, so
   * release waits until that effect is reconciled.
   */
  readonly coordinationReleaseBlocker?: string | null;
}

/** True for an operation that has already been sent to a backend and may still finish. */
export function isDispatchedOperation(operation: Operation): boolean {
  if (isUnknownOutcome(operation)) return false;
  if (operation.status === 'in_flight') return true;
  if (operation.status === 'pending' && operation.statusDetail === 'dispatched') return true;
  return operation.attempts.length > 0 && operation.status !== 'confirmed' && operation.status !== 'rejected' && operation.status !== 'failed';
}

/** Operations an operator claim must leave untouched: already sent, never cancelled. */
export function dispatchedOperationIds(operations: readonly Operation[]): readonly string[] {
  return operations
    .filter((operation) => isUnknownOutcome(operation) || isDispatchedOperation(operation))
    .map((operation) => operation.operationId);
}

export function evaluateReleaseInterlock(input: ReleaseInterlockInput): ReleaseInterlock {
  const { owner, operations, operatorId } = input;
  if (owner.kind !== 'operator' || owner.ownerId !== operatorId) {
    return {
      allowed: false,
      reason: 'not_case_owner',
      detail: 'Only the operator who owns the case can return it to automation.',
    };
  }
  const uncertain = operations.filter(isUnknownOutcome);
  if (uncertain.length > 0) {
    return {
      allowed: false,
      reason: 'uncertain_operation',
      detail: `Operation ${uncertain[0].operationKey} has an unknown outcome. Reconcile it before returning the case.`,
    };
  }
  const dispatched = operations.filter(isDispatchedOperation);
  if (dispatched.length > 0) {
    return {
      allowed: false,
      reason: 'operation_in_flight',
      detail: `Operation ${dispatched[0].operationKey} is still in progress. Return the case once its outcome is recorded.`,
    };
  }
  const coordination = input.coordinationReleaseBlocker ?? null;
  if (coordination !== null && coordination !== '') {
    return { allowed: false, reason: 'coordination_pending', detail: coordination };
  }
  return { allowed: true };
}
