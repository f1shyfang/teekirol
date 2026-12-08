/**
 * Typed failures raised by the concierge case store.
 *
 * Callers branch on `code`, never on message text. Every code is a state a caller
 * has to handle explicitly, so a silent fallback cannot turn a lost claim or a
 * cross-company lookup into a successful write.
 */
export type PersistenceErrorCode =
  /** The record does not exist for this company. Cross-company reads look like this. */
  | 'not_found'
  /** A unique key already holds a different record, e.g. a reused operation key. */
  | 'conflict'
  /** The input or the stored row contradicts @teekirol/shared-types. */
  | 'contract_violation'
  /** The dispatch claim token no longer owns the operation. */
  | 'claim_lost'
  /** The caller passed a different company than the transaction scope. */
  | 'company_scope'
  /** A conditional ownership or approval transition lost against a concurrent writer. */
  | 'stale'
  /** The caller is not allowed to perform this transition. */
  | 'forbidden';

export class ConciergePersistenceError extends Error {
  readonly code: PersistenceErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: PersistenceErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ConciergePersistenceError';
    this.code = code;
    this.details = details;
  }
}

export function isConciergePersistenceError(error: unknown): error is ConciergePersistenceError {
  return error instanceof ConciergePersistenceError;
}

export function notFound(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('not_found', message, details);
}

export function conflict(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('conflict', message, details);
}

export function contractViolation(
  message: string,
  details: Record<string, unknown> = {},
): ConciergePersistenceError {
  return new ConciergePersistenceError('contract_violation', message, details);
}

export function claimLost(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('claim_lost', message, details);
}

export function companyScope(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('company_scope', message, details);
}

export function stale(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('stale', message, details);
}

export function forbidden(message: string, details: Record<string, unknown> = {}): ConciergePersistenceError {
  return new ConciergePersistenceError('forbidden', message, details);
}
