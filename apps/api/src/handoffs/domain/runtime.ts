import { randomUUID } from 'node:crypto';

import type { OperatorRuntime } from './ports.js';

/** System clock and id source. Tests inject a fixed runtime instead. */
export const systemRuntime: OperatorRuntime = {
  now: () => new Date().toISOString(),
  newId: () => randomUUID(),
};
