/** Injected time source, so expiry and the messaging window are testable. */
export interface Clock {
  now(): string;
}

export function systemClock(): Clock {
  return {
    now(): string {
      return new Date().toISOString();
    },
  };
}

/** A clock that returns fixed instants in order, for tests and fixtures. */
export function fixedClock(instants: readonly string[]): Clock {
  let index = 0;
  return {
    now(): string {
      const instant = instants[Math.min(index, instants.length - 1)];
      index += 1;
      return instant;
    },
  };
}
