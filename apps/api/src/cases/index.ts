/**
 * Identity and case continuity for the concierge.
 *
 * The runtime is framework-free: `apps/api/src/main.ts` and the NestJS composition root
 * (assignment J) import `createCaseIdentityService` and pass in the repositories, the
 * resource directory, the audit sink and a verification provider. See `README.md` in this
 * directory for the method contracts and the wiring order.
 */
export * from './ports.js';
export * from './authorization.js';
export * from './hygiene.js';
export * from './identity-service.js';
