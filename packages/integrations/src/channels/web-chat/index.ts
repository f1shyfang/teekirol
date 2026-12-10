/**
 * The web chat channel adapter.
 *
 * Owns one channel end to end: normalising an authenticated browser submission into the
 * shared inbound-message contract, deduplicating deliveries, building customer replies
 * that cannot claim more than the operation record supports, deriving the customer chat
 * view from the case snapshot, and the HTTP payloads the Remix route and the API share.
 *
 * `fakes.ts` carries the in-memory adapters: they are the defaults for a local run and the
 * doubles the tests use, and they implement the same ports as the durable implementations.
 */
export * from './ids.js';
export * from './session.js';
export * from './inbound.js';
export * from './outbound.js';
export * from './view.js';
export * from './coordination.js';
export * from './http.js';
export * from './fakes.js';

/**
 * The contract vocabulary this channel hands on to its consumers.
 *
 * Re-exported so the API and the route need one dependency for the documents they render,
 * without copying or narrowing any shared type.
 */
export type {
  ActionKind,
  CaseSnapshot,
  Channel,
  InboundMessage,
  Money,
  Operation,
  OutboundMessage,
  ResolutionClaim,
  Verification,
  Workflow,
} from '@teekirol/shared-types';
