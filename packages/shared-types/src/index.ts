import { z } from 'zod';

export * from './version.js';
export * from './primitives.js';
export * from './digest.js';
export * from './secrets.js';
export * from './actor.js';
export * from './message.js';
export * from './verification.js';
export * from './action.js';
export * from './policy.js';
export * from './operation.js';
export * from './handoff.js';
export * from './case.js';
export * from './case-snapshot.js';
export * from './audit.js';
export * from './connector.js';
export * from './repository.js';
export * from './commit-guard.js';
export * from './guardrail.js';
export * from './fixtures.js';

export const healthResponseSchema = z.object({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof healthResponseSchema>;
