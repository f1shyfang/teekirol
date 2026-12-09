/**
 * Provider-neutral booking connector (assignment G-booking).
 *
 * Public surface:
 *
 * - `createBookingConnector(provider)` — read, execute and lookup for one booking backend,
 *   implementing the shared `ReadConnector`, `ExecuteConnector` and
 *   `OperationLookupConnector` interfaces.
 * - `BookingProvider` — the port a backend adapter implements: `getBooking`,
 *   `listAvailability`, `quoteChange`, `applyChange`, `getOperation`.
 * - `createBookingFixtureProvider` / `createPilotBookingProvider` — the reusable in-memory
 *   fake, with fault injection, an operation ledger and snapshot/restore for restarts.
 * - `createHttpBookingProvider` — a documented HTTP adapter mechanism for a concrete
 *   backend sandbox. No backend has been selected; nothing here chooses one.
 * - Request/response schemas for the booking domain, and adapters from the shared
 *   `connector-request` documents.
 *
 * See `README.md` in this directory for method semantics, guarantees and wiring steps.
 */

export * from './models.js';
export * from './ports.js';
export * from './connector.js';
export * from './fake-provider.js';
export * from './pilot-fixture.js';
export {
  BOOKING_HTTP_ADAPTER_CONTRACT,
  HttpBookingProvider,
  createHttpBookingProvider,
} from './http-provider.js';
export type {
  HttpBookingProviderOptions,
  HttpFetchLike,
  HttpFetchResponseLike,
  HttpRequestInitLike,
} from './http-provider.js';
