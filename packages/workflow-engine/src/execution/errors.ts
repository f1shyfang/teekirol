/** A caller asked for a transition the recorded state does not allow. */
export class ExecutionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionStateError';
  }
}

/** Two different logical writes tried to share one operation key. */
export class ExecutionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionConflictError';
  }
}

/**
 * A dependency the decision had to be recorded against is unavailable.
 *
 * Nothing was claimed, nothing was written and nothing was acknowledged: the attempt is
 * retryable, which is the only safe answer when the evidence for a refusal cannot be stored.
 * Reporting a terminal refusal instead would tell the caller that a decision exists when it
 * does not.
 */
export class ExecutionUnavailableError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = 'ExecutionUnavailableError';
  }
}
