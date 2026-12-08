import type {
  AvailabilitySnapshot,
  BookingChangeApplied,
  BookingChangeParameters,
  BookingChangeQuote,
  BookingOperationRecord,
  BookingRecord,
  BookingChangeConditions,
  Slot,
} from './models.js';

/**
 * The provider-neutral booking port.
 *
 * A `BookingProvider` is the only thing the connector knows about a backend. Implement it
 * with the in-memory fixture fake for tests and local development, or with an adapter for
 * a concrete backend. The port is deliberately narrow: five calls, all company-scoped,
 * with no notion of a case, a channel or a conversation.
 *
 * ### Semantics every implementation must honour
 *
 * - **Scoping.** Every call carries `companyId`. A record that belongs to another company
 *   is reported as absent (`null`, or a rejection with code `resource_not_found`), never
 *   as a record the caller may read.
 * - **Conditional write.** `applyChange` re-checks, atomically with the write, that the
 *   target slot is still available, that the current change fee still equals the fee in
 *   the confirmed parameters, and that any supplied `conditions` still hold. A mismatch is
 *   a rejection and nothing is written.
 * - **Idempotency.** `applyChange` deduplicates on `operationKey`. Repeating the same key
 *   with the same parameters returns the first outcome, the same external reference and no
 *   second fee. Reusing the key with different parameters is a rejection
 *   (`operation_key_conflict`), never a second write.
 * - **Ambiguity is not failure.** If a write may have been applied but the outcome is
 *   unknown (timeout, connection dropped after sending, 5xx after the gateway forwarded
 *   the request), the provider returns `{ kind: 'ambiguous' }`. It must not report
 *   `rejected` or `failed` for a write that may have landed.
 * - **Durability.** `getOperation` must report an outcome that `applyChange` returned as
 *   `confirmed` or `ambiguous`, including after a process restart. That is what lets the
 *   execution layer reconcile instead of retrying a write that already happened.
 */

/** Where a provider runs. Fixture results are not sandbox evidence. */
export type BookingBackendEnvironment = 'fixture' | 'http_sandbox';

/** What a provider promises; copied onto the operation so retries are decided per backend. */
export interface BookingProviderGuarantees {
  /** Repeating an operation key returns the first outcome instead of writing again. */
  readonly idempotentWrite: boolean;
  /** An operation key can be resolved to a status after a timeout or a restart. */
  readonly lookupSupported: boolean;
  /** A write is refused when the quote it came from is no longer current. */
  readonly conditionalRevision: boolean;
}

/**
 * Why a provider call did not succeed.
 *
 * `rejected` — definitive refusal, nothing written. `failed` — the call did not complete
 * and the provider asserts nothing was written. `ambiguous` — the write may have been
 * applied and must be resolved through `getOperation` before any retry.
 */
export type ProviderFailure =
  | { readonly kind: 'rejected'; readonly code: string; readonly detail: string }
  | {
      readonly kind: 'failed';
      readonly code: string;
      readonly detail: string;
      readonly retryable: boolean;
    }
  | {
      readonly kind: 'ambiguous';
      readonly code: string;
      readonly detail: string;
      readonly reason: 'timeout' | 'transport' | 'unparsable_response';
    };

export type ProviderResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: ProviderFailure };

export function providerOk<T>(value: T): ProviderResult<T> {
  return { ok: true, value };
}

export function providerFailure<T = never>(failure: ProviderFailure): ProviderResult<T> {
  return { ok: false, failure };
}

/** Read one booking. `null` means the booking is unknown for this company. */
export interface BookingQuery {
  readonly companyId: string;
  readonly bookingId: string;
}

/** Live availability for one service between two calendar days, inclusive. */
export interface AvailabilityQuery {
  readonly companyId: string;
  readonly serviceId: string;
  readonly fromDate: string;
  readonly toDate: string;
}

/** Price and availability of moving one booking to `toSlot`. */
export interface ChangeQuoteQuery {
  readonly companyId: string;
  readonly bookingId: string;
  readonly toSlot: Slot;
}

export interface OperationQuery {
  readonly companyId: string;
  readonly operationKey: string;
}

/**
 * One conditional, idempotent write. `parameters` are exactly the parameters the customer
 * confirmed; `conditions` are the caller's freshness guards.
 */
export interface BookingChangeCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly operationKey: string;
  readonly parameters: BookingChangeParameters;
  readonly parametersDigest: string;
  readonly conditions?: BookingChangeConditions;
}

export interface BookingProvider {
  readonly providerId: string;
  readonly environment: BookingBackendEnvironment;
  readonly guarantees: BookingProviderGuarantees;

  /** `getBooking` — one company-scoped read; `null` when unknown for this company. */
  getBooking(query: BookingQuery): Promise<ProviderResult<BookingRecord | null>>;

  /** `listAvailability` — live capacity for a service and date range. */
  listAvailability(query: AvailabilityQuery): Promise<ProviderResult<AvailabilitySnapshot | null>>;

  /** `quoteChange` — an offer with a numeric fee; `null` when the booking is unknown. */
  quoteChange(query: ChangeQuoteQuery): Promise<ProviderResult<BookingChangeQuote | null>>;

  /** `applyChange` — conditional, idempotent change keyed by `operationKey`. */
  applyChange(command: BookingChangeCommand): Promise<ProviderResult<BookingChangeApplied>>;

  /** `getOperation` — resolve an operation key, including after a restart; `null` if unseen. */
  getOperation(query: OperationQuery): Promise<ProviderResult<BookingOperationRecord | null>>;
}

/** What kind of evidence a result is. Fixture evidence never stands in for a sandbox. */
export interface BookingBackendDescriptor {
  readonly providerId: string;
  readonly environment: BookingBackendEnvironment;
  /** True only for a backend outside this repository. */
  readonly external: boolean;
  readonly evidence: 'fixture' | 'sandbox';
  readonly guarantees: BookingProviderGuarantees;
  readonly note: string;
}

/**
 * No external booking backend has been selected for the pilot. Adapters are wired
 * explicitly by the composition root; nothing in this package picks a backend on its own
 * and no credential is read here.
 */
export const BOOKING_BACKEND_SELECTION = {
  selected: false,
  environment: null,
  note: 'No external booking backend has been selected. Fixture results are not sandbox evidence.',
} as const;

export function describeBookingBackend(provider: BookingProvider): BookingBackendDescriptor {
  const fixture = provider.environment === 'fixture';
  return {
    providerId: provider.providerId,
    environment: provider.environment,
    external: !fixture,
    evidence: fixture ? 'fixture' : 'sandbox',
    guarantees: provider.guarantees,
    note: fixture
      ? 'In-memory fixture provider: deterministic, restartable through a snapshot store, not provider evidence.'
      : 'Adapter for an external sandbox: results are backend evidence only after the adapter contract has been exercised against that backend.',
  };
}
