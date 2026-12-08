import {
  operationKeySchema,
  parametersDigest,
  uuidSchema,
} from '@teekirol/shared-types';
import type {
  ConnectorContext,
  ConnectorError,
  ConnectorExecutionResult,
  ConnectorLookupResult,
  ConnectorReadResult,
  ConnectorRequest,
  ExecuteConnector,
  OperationLookup,
  OperationLookupConnector,
  ReadConnector,
} from '@teekirol/shared-types';
import { z } from 'zod';

import {
  availabilitySnapshotSchema,
  bookingChangeAppliedSchema,
  bookingChangeParametersSchema,
  bookingChangeQuoteSchema,
  bookingChangeRequestSchema,
  bookingOperationRecordSchema,
  bookingReadRequestSchema,
  bookingRecordSchema,
  slotsEqual,
} from './models.js';
import type {
  BookingChangeConditions,
  BookingChangeParameters,
  BookingChangeQuote,
  BookingChangeRequest,
  BookingChangeApplied,
  BookingReadData,
  BookingReadRequest,
} from './models.js';
import { describeBookingBackend } from './ports.js';
import type {
  BookingBackendDescriptor,
  BookingProvider,
  BookingProviderGuarantees,
  ProviderFailure,
} from './ports.js';

/**
 * The booking connector: the boundary the workflow engine and the composition root use.
 *
 * It implements the three shared connector interfaces — `ReadConnector`,
 * `ExecuteConnector` and `OperationLookupConnector` — over a `BookingProvider` port, so a
 * workflow never talks to a provider directly and never sees a provider-specific shape.
 *
 * ### Guarantees
 *
 * - Company scope comes from the `ConnectorContext`, never from the request payload, and is
 *   re-checked on every returned record. A record for another company is reported as
 *   `resource_not_found`, the same answer as an unknown one, so a read cannot be used to
 *   discover that a booking exists elsewhere.
 * - A write is only dispatched when `parametersDigest` equals `digest(parameters)`, so the
 *   confirmed parameters cannot be swapped between proposal and execution.
 * - `unknown` is never reported as `rejected` or `confirmed`. A timeout, a transport drop
 *   or an inconsistent success body leaves the operation unknown and resolvable by
 *   `lookupByOperationKey`.
 * - The connector never retries. Retry decisions belong to the execution layer, which uses
 *   the operation guarantees and `planOperationRetry` from the shared contracts.
 */

export interface BookingConnectorOptions {
  /** Used for `observedAt` on every result; injected so tests are deterministic. */
  readonly clock?: () => Date;
}

type RequestOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ConnectorError };

function connectorError(code: string, detail: string, retryable: boolean): ConnectorError {
  return { code, detail: detail.slice(0, 500), retryable };
}

function issuesDetail(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

/** Map a provider failure onto a connector error. Ambiguity is never mapped to a refusal. */
function errorFromFailure(failure: ProviderFailure): ConnectorError {
  switch (failure.kind) {
    case 'rejected':
      return connectorError(failure.code, failure.detail, false);
    case 'failed':
      return connectorError(failure.code, failure.detail, failure.retryable);
    case 'ambiguous':
      return connectorError(failure.code, failure.detail, false);
  }
}

export class BookingConnector
  implements
    ReadConnector<BookingReadRequest, BookingReadData>,
    ExecuteConnector<BookingChangeRequest, BookingChangeApplied>,
    OperationLookupConnector
{
  readonly connectorId: string;
  readonly guarantees: { readonly idempotentWrite: boolean; readonly lookupSupported: boolean };
  readonly backend: BookingBackendDescriptor;
  readonly providerGuarantees: BookingProviderGuarantees;

  private readonly provider: BookingProvider;
  private readonly clock: () => Date;

  constructor(provider: BookingProvider, options: BookingConnectorOptions = {}) {
    this.provider = provider;
    this.clock = options.clock ?? (() => new Date());
    this.connectorId = provider.providerId;
    this.guarantees = {
      idempotentWrite: provider.guarantees.idempotentWrite,
      lookupSupported: provider.guarantees.lookupSupported,
    };
    this.providerGuarantees = provider.guarantees;
    this.backend = describeBookingBackend(provider);
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private companyScope(context: ConnectorContext): RequestOutcome<string> {
    const company = uuidSchema.safeParse(context.companyId);
    if (!company.success) {
      return { ok: false, error: connectorError('invalid_context', 'context.companyId must be a uuid', false) };
    }
    return { ok: true, value: company.data };
  }

  /**
   * `read` — one company-scoped read: `{kind:'booking'}`, `{kind:'availability'}` or
   * `{kind:'quote'}`. Fails with `resource_not_found` for unknown resources of this
   * company and for every resource of another company.
   */
  async read(
    request: BookingReadRequest,
    context: ConnectorContext,
  ): Promise<ConnectorReadResult<BookingReadData>> {
    const observedAt = this.now();
    const scope = this.companyScope(context);
    if (!scope.ok) return { status: 'failed', observedAt, error: scope.error };

    const parsed = bookingReadRequestSchema.safeParse(request);
    if (!parsed.success) {
      return { status: 'failed', observedAt, error: connectorError('invalid_request', issuesDetail(parsed.error), false) };
    }

    const data = parsed.data;
    switch (data.kind) {
      case 'booking': {
        const result = await this.provider.getBooking({ companyId: scope.value, bookingId: data.bookingId });
        if (!result.ok) return { status: 'failed', observedAt, error: errorFromFailure(result.failure) };
        if (result.value === null) return this.notFound(observedAt);
        const booking = bookingRecordSchema.safeParse(result.value);
        if (!booking.success) {
          return { status: 'failed', observedAt, error: connectorError('unparsable_response', issuesDetail(booking.error), false) };
        }
        if (booking.data.companyId !== scope.value || booking.data.bookingId !== data.bookingId) {
          return this.notFound(observedAt);
        }
        return { status: 'ok', observedAt, data: { kind: 'booking', booking: booking.data } };
      }
      case 'availability': {
        if (data.toDate < data.fromDate) {
          return { status: 'failed', observedAt, error: connectorError('invalid_request', 'toDate must not precede fromDate', false) };
        }
        const result = await this.provider.listAvailability({
          companyId: scope.value,
          serviceId: data.serviceId,
          fromDate: data.fromDate,
          toDate: data.toDate,
        });
        if (!result.ok) return { status: 'failed', observedAt, error: errorFromFailure(result.failure) };
        if (result.value === null) return this.notFound(observedAt);
        const availability = availabilitySnapshotSchema.safeParse(result.value);
        if (!availability.success) {
          return { status: 'failed', observedAt, error: connectorError('unparsable_response', issuesDetail(availability.error), false) };
        }
        if (availability.data.companyId !== scope.value || availability.data.serviceId !== data.serviceId) {
          return this.notFound(observedAt);
        }
        return { status: 'ok', observedAt, data: { kind: 'availability', availability: availability.data } };
      }
      case 'quote': {
        const result = await this.provider.quoteChange({
          companyId: scope.value,
          bookingId: data.bookingId,
          toSlot: data.toSlot,
        });
        if (!result.ok) return { status: 'failed', observedAt, error: errorFromFailure(result.failure) };
        if (result.value === null) return this.notFound(observedAt);
        const quote = bookingChangeQuoteSchema.safeParse(result.value);
        if (!quote.success) {
          return { status: 'failed', observedAt, error: connectorError('unparsable_response', issuesDetail(quote.error), false) };
        }
        if (
          quote.data.companyId !== scope.value ||
          quote.data.bookingId !== data.bookingId ||
          !slotsEqual(quote.data.toSlot, data.toSlot)
        ) {
          return this.notFound(observedAt);
        }
        return { status: 'ok', observedAt, data: { kind: 'quote', quote: quote.data } };
      }
    }
  }

  private notFound(observedAt: string): ConnectorReadResult<never> {
    return {
      status: 'failed',
      observedAt,
      error: connectorError(
        'resource_not_found',
        'the booking provider has no such record for this company',
        false,
      ),
    };
  }

  /**
   * `execute` — apply the confirmed change. The request must carry the confirmed
   * `parameters` and their digest; `conditions` are optional freshness guards that are not
   * part of the customer's confirmation.
   *
   * Outcomes:
   * - `confirmed` with the backend `externalReference` and the applied booking revision;
   * - `rejected` when nothing was written (`invalid_request`, `digest_mismatch`,
   *   `resource_not_found`, `slot_unavailable`, `fee_changed`, `quote_superseded`,
   *   `booking_changed`, `booking_not_changeable`, `operation_key_conflict`, …);
   * - `failed` when the provider failed without writing;
   * - `unknown` when the write may have been applied and must be looked up.
   */
  async execute(
    request: BookingChangeRequest,
    context: ConnectorContext & { readonly operationKey: string },
  ): Promise<ConnectorExecutionResult<BookingChangeApplied>> {
    const observedAt = this.now();
    const scope = this.companyScope(context);
    if (!scope.ok) return { status: 'rejected', observedAt, error: scope.error };

    const operationKey = operationKeySchema.safeParse(context.operationKey);
    if (!operationKey.success) {
      return {
        status: 'rejected',
        observedAt,
        error: connectorError('invalid_context', 'context.operationKey must be a re-usable operation key', false),
      };
    }

    const parsed = bookingChangeRequestSchema.safeParse(request);
    if (!parsed.success) {
      return { status: 'rejected', observedAt, error: connectorError('invalid_request', issuesDetail(parsed.error), false) };
    }

    const computed = parametersDigest(parsed.data.parameters);
    if (computed !== parsed.data.parametersDigest) {
      return {
        status: 'rejected',
        observedAt,
        error: connectorError(
          'digest_mismatch',
          'the confirmed digest does not match the parameters; the confirmation no longer authorises this change',
          false,
        ),
      };
    }

    const result = await this.provider.applyChange({
      companyId: scope.value,
      caseId: context.caseId,
      operationKey: operationKey.data,
      parameters: parsed.data.parameters,
      parametersDigest: computed,
      conditions: parsed.data.conditions,
    });

    if (!result.ok) {
      switch (result.failure.kind) {
        case 'rejected':
          return { status: 'rejected', observedAt, error: errorFromFailure(result.failure) };
        case 'failed':
          return { status: 'failed', observedAt, error: errorFromFailure(result.failure) };
        case 'ambiguous':
          return {
            status: 'unknown',
            observedAt,
            reason: result.failure.reason,
            error: connectorError(result.failure.code, result.failure.detail, false),
          };
      }
    }

    const applied = bookingChangeAppliedSchema.safeParse(result.value);
    if (!applied.success) {
      return {
        status: 'unknown',
        observedAt,
        reason: 'unparsable_response',
        error: connectorError('unparsable_response', issuesDetail(applied.error), false),
      };
    }
    if (!this.appliedMatchesCommand(applied.data, parsed.data, operationKey.data)) {
      return {
        status: 'unknown',
        observedAt,
        reason: 'unparsable_response',
        error: connectorError(
          'applied_parameters_mismatch',
          'the provider confirmed a change that does not match the confirmed parameters; reconcile before telling the customer',
          false,
        ),
      };
    }

    return {
      status: 'confirmed',
      externalReference: applied.data.externalReference,
      data: applied.data,
      observedAt,
    };
  }

  private appliedMatchesCommand(
    applied: BookingChangeApplied,
    request: BookingChangeRequest,
    operationKey: string,
  ): boolean {
    const parameters = request.parameters;
    return (
      applied.operationKey === operationKey &&
      applied.bookingId === parameters.bookingId &&
      applied.serviceId === parameters.serviceId &&
      applied.fee.amountMinor === parameters.feeMinor &&
      applied.fee.currency === parameters.currency &&
      slotsEqual(applied.fromSlot, parameters.fromSlot) &&
      slotsEqual(applied.toSlot, parameters.toSlot)
    );
  }

  /**
   * `lookupByOperationKey` — resolve a timed-out, crashed or ambiguous write. `found`
   * carries the provider's status and reference; `not_found` means the provider has no
   * record of the key, which is the only answer that makes a repeat dispatch safe.
   */
  async lookupByOperationKey(
    operationKey: string,
    context: ConnectorContext,
  ): Promise<ConnectorLookupResult> {
    const observedAt = this.now();
    const scope = this.companyScope(context);
    if (!scope.ok) {
      return { status: 'unavailable', observedAt, error: scope.error };
    }
    const key = operationKeySchema.safeParse(operationKey);
    if (!key.success) {
      return {
        status: 'unavailable',
        observedAt,
        error: connectorError('invalid_operation_key', 'the operation key is not a valid idempotency key', false),
      };
    }

    const result = await this.provider.getOperation({ companyId: scope.value, operationKey: key.data });
    if (!result.ok) {
      return { status: 'unavailable', observedAt, error: errorFromFailure(result.failure) };
    }
    if (result.value === null) return { status: 'not_found', observedAt };

    const record = bookingOperationRecordSchema.safeParse(result.value);
    if (!record.success) {
      return { status: 'unavailable', observedAt, error: connectorError('unparsable_response', issuesDetail(record.error), false) };
    }
    if (record.data.companyId !== scope.value || record.data.operationKey !== key.data) {
      return {
        status: 'unavailable',
        observedAt,
        error: connectorError('resource_not_found', 'the operation key is not reconcilable for this company', false),
      };
    }

    const lookup: OperationLookup = {
      found: true,
      operationKey: record.data.operationKey,
      status: record.data.status,
      externalReference: record.data.externalReference,
    };
    return { status: 'found', observedAt, lookup };
  }
}

export function createBookingConnector(
  provider: BookingProvider,
  options?: BookingConnectorOptions,
): BookingConnector {
  return new BookingConnector(provider, options);
}

/* -------------------------------------------------------------------------- */
/* Adapters from the shared wire request                                      */
/* -------------------------------------------------------------------------- */

/**
 * Map a shared `connector-request` (operation `read`) onto a typed booking read.
 *
 * The shared read example carries `{bookingId, includeAvailability}`. Availability is its
 * own company-scoped read here, because a change needs a date range and a revision the
 * booking read does not carry, so the flag is refused with guidance rather than silently
 * ignored: send `{kind:'availability', serviceId, fromDate, toDate}` as a second read.
 */
export function readRequestFromConnectorRequest(request: ConnectorRequest): BookingReadRequest {
  if (request.operation !== 'read') {
    throw new TypeError(`booking connector: read request expected, received ${request.operation}`);
  }
  const payload = request.payload as Record<string, unknown>;
  if (payload.kind !== undefined) {
    return bookingReadRequestSchema.parse(payload);
  }
  if (payload.includeAvailability !== undefined && payload.includeAvailability !== false) {
    throw new TypeError(
      'booking connector: availability is a separate read; send {kind:"availability", serviceId, fromDate, toDate}',
    );
  }
  return bookingReadRequestSchema.parse({ kind: 'booking', bookingId: payload.bookingId });
}

/**
 * Map a shared `connector-request` (operation `execute`, action `booking.update`) onto a
 * typed change request.
 *
 * The digest is taken from the envelope and the parameters from the payload; the connector
 * re-computes the digest before dispatch. `conditions` are execution-time guards and are
 * supplied here rather than carried in the wire request, because the wire request has no
 * field for them and they are not part of the confirmation.
 */
export function changeRequestFromConnectorRequest(
  request: ConnectorRequest,
  conditions?: BookingChangeConditions,
): BookingChangeRequest {
  if (request.operation !== 'execute') {
    throw new TypeError(`booking connector: execute request expected, received ${request.operation}`);
  }
  if (request.action !== 'booking.update') {
    throw new TypeError(`booking connector: booking.update expected, received ${String(request.action)}`);
  }
  if (request.operationKey === undefined) {
    throw new TypeError('booking connector: an execute request must carry an operation key');
  }
  if (request.parametersDigest === undefined) {
    throw new TypeError('booking connector: an execute request must carry a parameters digest');
  }
  return {
    parameters: bookingChangeParametersSchema.parse(request.payload),
    parametersDigest: request.parametersDigest,
    conditions,
  };
}

/** Map a shared `connector-request` (operation `lookup`) onto its operation key. */
export function lookupOperationKeyFromConnectorRequest(request: ConnectorRequest): string {
  if (request.operation !== 'lookup' || request.operationKey === undefined) {
    throw new TypeError('booking connector: a lookup request must carry an operation key');
  }
  return request.operationKey;
}

/**
 * Confirm that a quote the customer was shown still matches the parameters they confirmed:
 * same target slot, same numeric fee, same currency. Used before dispatch so a stale quote
 * is caught locally instead of becoming a provider rejection.
 */
export function quoteMatchesParameters(
  quote: BookingChangeQuote,
  parameters: BookingChangeParameters,
): boolean {
  return (
    slotsEqual(quote.toSlot, parameters.toSlot) &&
    quote.fee.amountMinor === parameters.feeMinor &&
    quote.fee.currency === parameters.currency
  );
}
