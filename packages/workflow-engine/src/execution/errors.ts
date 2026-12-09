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
