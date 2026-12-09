/**
 * Deterministic workflow logic: versioned policy evaluation (assignment D) and reliable
 * execution, recovery and handoff interlocks (assignment E).
 *
 * The policy and execution modules are re-exported here so the API composition root
 * (assignment J) imports one package. Each module also has its own subpath export
 * (`@teekirol/workflow-engine/policy`, `@teekirol/workflow-engine/execution`) for callers
 * that want just one half.
 */
export * from './policy/index.js';
export * from './execution/index.js';
export * from './coordination/index.js';
