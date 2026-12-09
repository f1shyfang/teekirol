import type { CaseOwner } from '@teekirol/shared-types';

/**
 * Result of an operator use case.
 *
 * The service layer never throws for a decision it makes itself, so the HTTP layer maps
 * one enum onto status codes and the operator UI can render every branch. Failures from
 * an injected port are caught and reported as `upstream_unavailable`, so a persistence
 * outage cannot be shown as a successful claim.
 */
export type OperatorErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'invalid_request'
  | 'stale_claim'
  | 'blocked'
  | 'conflict'
  | 'upstream_unavailable';

/** Why an operator action was refused while the case itself exists. */
export type OperatorBlockedReason =
  | 'not_case_owner'
  | 'operation_in_flight'
  | 'uncertain_operation'
  | 'already_owned_by_operator'
  | 'case_not_awaiting_operator'
  | 'company_mismatch'
  | 'coordination_pending';

export interface OperatorFailure {
  readonly code: OperatorErrorCode;
  readonly message: string;
  readonly detail?: string;
  readonly blockedReason?: OperatorBlockedReason;
  readonly currentOwner?: CaseOwner;
}

export type OperatorResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: OperatorFailure };

export function ok<T>(value: T): OperatorResult<T> {
  return { ok: true, value };
}

export function fail<T>(error: OperatorFailure): OperatorResult<T> {
  return { ok: false, error };
}

/** A case outside the operator's company is indistinguishable from a missing one. */
export function notFound<T>(message = 'Case not found.'): OperatorResult<T> {
  return fail({ code: 'not_found', message });
}

export function forbidden<T>(message: string, detail?: string): OperatorResult<T> {
  return fail({ code: 'forbidden', message, detail });
}

export function conflict<T>(message: string, detail?: string, blockedReason?: OperatorBlockedReason): OperatorResult<T> {
  return fail({ code: 'conflict', message, detail, blockedReason });
}

export function blocked<T>(
  reason: OperatorBlockedReason,
  message: string,
  detail: string,
  currentOwner?: CaseOwner,
): OperatorResult<T> {
  return fail({ code: 'blocked', message, detail, blockedReason: reason, currentOwner });
}

/** Error text for a caught value, without assuming it is an `Error`. */
export function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}
