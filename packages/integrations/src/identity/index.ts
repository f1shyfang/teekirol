/**
 * Verification provider boundary and the fixture-only adapter.
 *
 * `packages/integrations/src/index.ts` does not re-export this directory yet: the
 * workspace owner (assignment J) adds the package export and the `@teekirol/shared-types`
 * dependency to `package.json`. Until then this module is consumed by its own tests and
 * by the composition root once that wiring lands.
 */
export * from './types.js';
export * from './masking.js';
export * from './fixture-adapter.js';
export * from './scenarios.js';
