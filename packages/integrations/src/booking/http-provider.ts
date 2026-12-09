import { z } from 'zod';

import {
  availabilitySnapshotSchema,
  bookingChangeAppliedSchema,
  bookingChangeQuoteSchema,
  bookingOperationRecordSchema,
  bookingRecordSchema,
} from './models.js';
import type {
  AvailabilitySnapshot,
  BookingChangeApplied,
  BookingChangeQuote,
  BookingOperationRecord,
  BookingRecord,
} from './models.js';
import { providerFailure, providerOk } from './ports.js';
import type {
  AvailabilityQuery,
  BookingChangeCommand,
  BookingProvider,
  BookingProviderGuarantees,
  BookingQuery,
  ChangeQuoteQuery,
  OperationQuery,
  ProviderResult,
} from './ports.js';

/**
 * HTTP adapter for a concrete booking backend sandbox.
 *
 * **No backend has been selected for the pilot.** This module is the mechanism, not a
 * choice: it speaks a small documented request/response contract that a backend sandbox
 * (or a stub server in front of one) has to satisfy, and it makes the failure semantics the
 * connector relies on explicit. Until an adapter like this is pointed at a real sandbox and
 * exercised, results are contract-shaped fixtures, not backend evidence.
 *
 * See `BOOKING_HTTP_ADAPTER_CONTRACT` for the five routes, and the package README for the
 * full mapping. The adapter owns no credentials: the caller supplies headers (auth,
 * tenancy, tracing) through `headers`, so secrets stay in the composition root.
 *
 * ### Failure mapping
 *
 * - 2xx with a body that parses → success.
 * - 400/401/403/404/409/410/422 → `rejected`: the backend refused and nothing was written.
 * - 408/425/429/5xx, a transport error, a timeout, or an unparsable success body → for a
 *   write, `ambiguous`: the change may have been applied and must be resolved by operation
 *   key. The adapter never reports a possibly-applied write as `rejected` or `failed`.
 * - For reads those same cases are `failed`, because a read has no side effect.
 *
 * The adapter never retries. Idempotency is delegated to the backend through the
 * `Idempotency-Key` header, which is always the connector's operation key.
 */

export const BOOKING_HTTP_ADAPTER_CONTRACT = {
  version: 'v1',
  headers: {
    company: 'x-company-id',
    idempotency: 'Idempotency-Key',
  },
  routes: {
    booking: 'GET /v1/bookings/{bookingId}',
    availability: 'GET /v1/services/{serviceId}/availability?from={fromDate}&to={toDate}',
    changeQuote: 'POST /v1/bookings/{bookingId}/change-quotes',
    change: 'POST /v1/bookings/{bookingId}/changes',
    operation: 'GET /v1/operations/{operationKey}',
  },
  bodies: {
    changeQuote: '{"toSlot": {"date": "YYYY-MM-DD", "startTime": "HH:MM"}}',
    change:
      '{"operationKey": string, "caseId": uuid, "parameters": BookingChangeParameters, "parametersDigest": digest, "conditions"?: BookingChangeConditions}',
    error: '{"error": {"code": string, "detail": string}} — optional; the HTTP status is authoritative',
  },
} as const;

export interface HttpRequestInitLike {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpFetchResponseLike {
  readonly status: number;
  text(): Promise<string>;
}

export type HttpFetchLike = (url: string, init: HttpRequestInitLike) => Promise<HttpFetchResponseLike>;

export interface HttpBookingProviderOptions {
  /** Sandbox base URL, without a trailing path; the adapter appends the documented paths. */
  readonly baseUrl: string;
  /** Identifier reported in results and audit records; defaults to `booking-http-sandbox`. */
  readonly providerId?: string;
  /** Defaults to the runtime `fetch`, when the runtime has one. */
  readonly fetch?: HttpFetchLike;
  /** Auth and tracing headers, supplied by the caller; may be async for short-lived tokens. */
  readonly headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Deadline applied by the adapter; defaults to 10 seconds. */
  readonly timeoutMs?: number;
}

type HttpExchange =
  | { readonly kind: 'response'; readonly status: number; readonly text: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'transport'; readonly error: string };

type TimerHost = {
  setTimeout?: (handler: () => void, milliseconds: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  fetch?: HttpFetchLike;
};

function runtimeHost(): TimerHost {
  return globalThis as unknown as TimerHost;
}

const REJECTION_STATUSES = new Set([400, 401, 403, 404, 409, 410, 422]);

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function trim(text: string): string {
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

/** Read the optional `{error: {code, detail}}` body; the HTTP status stays authoritative. */
function extractProviderError(text: string, status: number): { code: string; detail: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === 'object' && error !== null) {
        const candidate = error as { code?: unknown; detail?: unknown };
        if (typeof candidate.code === 'string' && candidate.code.length > 0) {
          return {
            code: candidate.code,
            detail: trim(typeof candidate.detail === 'string' ? candidate.detail : `HTTP ${status}`),
          };
        }
      }
    }
  } catch {
    // fall through: the status is enough
  }
  return { code: `http_${status}`, detail: trim(text.length > 0 ? text : `HTTP ${status}`) };
}

function decodeBody<T>(
  schema: z.ZodType<T>,
  text: string,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, detail: 'the response body is not JSON' };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      detail: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    };
  }
  return { ok: true, value: parsed.data };
}

export class HttpBookingProvider implements BookingProvider {
  readonly providerId: string;
  readonly environment = 'http_sandbox' as const;
  readonly guarantees: BookingProviderGuarantees = {
    // Adapter assumptions, to be confirmed against the chosen backend before launch:
    // it deduplicates the Idempotency-Key and exposes the operation route.
    idempotentWrite: true,
    lookupSupported: true,
    conditionalRevision: true,
  };

  private readonly baseUrl: string;
  private readonly fetchImpl?: HttpFetchLike;
  private readonly headerSource?: () => Record<string, string> | Promise<Record<string, string>>;
  private readonly timeoutMs: number;

  constructor(options: HttpBookingProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.providerId = options.providerId ?? 'booking-http-sandbox';
    this.fetchImpl = options.fetch;
    this.headerSource = options.headers;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async getBooking(query: BookingQuery): Promise<ProviderResult<BookingRecord | null>> {
    const exchange = await this.send({
      method: 'GET',
      path: `/v1/bookings/${encodeURIComponent(query.bookingId)}`,
      companyId: query.companyId,
    });
    return this.readResult(exchange, bookingRecordSchema);
  }

  async listAvailability(
    query: AvailabilityQuery,
  ): Promise<ProviderResult<AvailabilitySnapshot | null>> {
    const exchange = await this.send({
      method: 'GET',
      path:
        `/v1/services/${encodeURIComponent(query.serviceId)}/availability` +
        `?from=${encodeURIComponent(query.fromDate)}&to=${encodeURIComponent(query.toDate)}`,
      companyId: query.companyId,
    });
    return this.readResult(exchange, availabilitySnapshotSchema);
  }

  async quoteChange(query: ChangeQuoteQuery): Promise<ProviderResult<BookingChangeQuote | null>> {
    const exchange = await this.send({
      method: 'POST',
      path: `/v1/bookings/${encodeURIComponent(query.bookingId)}/change-quotes`,
      companyId: query.companyId,
      body: { toSlot: query.toSlot },
    });
    return this.readResult(exchange, bookingChangeQuoteSchema);
  }

  async applyChange(command: BookingChangeCommand): Promise<ProviderResult<BookingChangeApplied>> {
    const exchange = await this.send({
      method: 'POST',
      path: `/v1/bookings/${encodeURIComponent(command.parameters.bookingId)}/changes`,
      companyId: command.companyId,
      idempotencyKey: command.operationKey,
      body: {
        operationKey: command.operationKey,
        caseId: command.caseId,
        parameters: command.parameters,
        parametersDigest: command.parametersDigest,
        ...(command.conditions === undefined ? {} : { conditions: command.conditions }),
      },
    });
    return this.writeResult(exchange, bookingChangeAppliedSchema);
  }

  async getOperation(
    query: OperationQuery,
  ): Promise<ProviderResult<BookingOperationRecord | null>> {
    const exchange = await this.send({
      method: 'GET',
      path: `/v1/operations/${encodeURIComponent(query.operationKey)}`,
      companyId: query.companyId,
    });
    return this.lookupResult(exchange, bookingOperationRecordSchema);
  }

  private async send(spec: {
    method: string;
    path: string;
    companyId: string;
    body?: unknown;
    idempotencyKey?: string;
  }): Promise<HttpExchange> {
    const host = runtimeHost();
    const fetchImpl = this.fetchImpl ?? host.fetch;
    if (fetchImpl === undefined) {
      return { kind: 'transport', error: 'no fetch implementation is available for the booking adapter' };
    }

    const headers: Record<string, string> = { ...(await this.headerSource?.()) };
    headers[BOOKING_HTTP_ADAPTER_CONTRACT.headers.company] = spec.companyId;
    if (spec.body !== undefined) headers['content-type'] = 'application/json';
    if (spec.idempotencyKey !== undefined) {
      headers[BOOKING_HTTP_ADAPTER_CONTRACT.headers.idempotency] = spec.idempotencyKey;
    }

    const url = `${this.baseUrl}${spec.path}`;
    const call = (async (): Promise<HttpExchange> => {
      try {
        const response = await fetchImpl(url, {
          method: spec.method,
          headers,
          ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
        });
        return { kind: 'response', status: response.status, text: await response.text() };
      } catch (error) {
        return { kind: 'transport', error: error instanceof Error ? error.message : String(error) };
      }
    })();

    if (host.setTimeout === undefined) return call;

    let handle: unknown;
    const expired = new Promise<HttpExchange>((resolve) => {
      handle = host.setTimeout?.(() => resolve({ kind: 'timeout' }), this.timeoutMs);
    });
    try {
      return await Promise.race([call, expired]);
    } finally {
      host.clearTimeout?.(handle);
    }
  }

  private async readResult<T>(
    exchange: HttpExchange,
    schema: z.ZodType<T>,
  ): Promise<ProviderResult<T | null>> {
    switch (exchange.kind) {
      case 'timeout':
        return providerFailure({
          kind: 'failed',
          code: 'provider_timeout',
          detail: 'the booking provider did not answer the read before the deadline',
          retryable: true,
        });
      case 'transport':
        return providerFailure({
          kind: 'failed',
          code: 'provider_unreachable',
          detail: trim(exchange.error),
          retryable: true,
        });
      case 'response': {
        if (exchange.status === 404) return providerOk(null);
        if (isSuccessStatus(exchange.status)) {
          const decoded = decodeBody(schema, exchange.text);
          if (!decoded.ok) {
            return providerFailure({
              kind: 'failed',
              code: 'unparsable_response',
              detail: trim(decoded.detail),
              retryable: false,
            });
          }
          return providerOk(decoded.value);
        }
        const error = extractProviderError(exchange.text, exchange.status);
        return providerFailure(
          REJECTION_STATUSES.has(exchange.status)
            ? { kind: 'rejected', code: error.code, detail: error.detail }
            : { kind: 'failed', code: error.code, detail: error.detail, retryable: true },
        );
      }
    }
  }

  private async writeResult<T>(exchange: HttpExchange, schema: z.ZodType<T>): Promise<ProviderResult<T>> {
    switch (exchange.kind) {
      case 'timeout':
        return providerFailure({
          kind: 'ambiguous',
          code: 'provider_timeout',
          detail: 'the change may have been applied; resolve it by operation key before retrying',
          reason: 'timeout',
        });
      case 'transport':
        return providerFailure({
          kind: 'ambiguous',
          code: 'provider_unreachable',
          detail: 'the request may have reached the provider; resolve it by operation key before retrying',
          reason: 'transport',
        });
      case 'response': {
        if (isSuccessStatus(exchange.status)) {
          const decoded = decodeBody(schema, exchange.text);
          if (!decoded.ok) {
            return providerFailure({
              kind: 'ambiguous',
              code: 'unparsable_response',
              detail: 'the provider reported success with a body the adapter cannot read; resolve it by operation key',
              reason: 'unparsable_response',
            });
          }
          return providerOk(decoded.value);
        }
        const error = extractProviderError(exchange.text, exchange.status);
        if (REJECTION_STATUSES.has(exchange.status)) {
          return providerFailure({ kind: 'rejected', code: error.code, detail: error.detail });
        }
        return providerFailure({
          kind: 'ambiguous',
          code: error.code,
          detail: 'the provider did not report an outcome; the change may have been applied',
          reason: 'timeout',
        });
      }
    }
  }

  private async lookupResult<T>(
    exchange: HttpExchange,
    schema: z.ZodType<T>,
  ): Promise<ProviderResult<T | null>> {
    switch (exchange.kind) {
      case 'timeout':
        return providerFailure({
          kind: 'failed',
          code: 'provider_timeout',
          detail: 'the booking provider did not answer the operation lookup before the deadline',
          retryable: true,
        });
      case 'transport':
        return providerFailure({
          kind: 'failed',
          code: 'provider_unreachable',
          detail: trim(exchange.error),
          retryable: true,
        });
      case 'response': {
        if (exchange.status === 404) return providerOk(null);
        if (isSuccessStatus(exchange.status)) {
          const decoded = decodeBody(schema, exchange.text);
          if (!decoded.ok) {
            return providerFailure({
              kind: 'failed',
              code: 'unparsable_response',
              detail: trim(decoded.detail),
              retryable: false,
            });
          }
          return providerOk(decoded.value);
        }
        const error = extractProviderError(exchange.text, exchange.status);
        return providerFailure({
          kind: 'failed',
          code: error.code,
          detail: error.detail,
          retryable: !REJECTION_STATUSES.has(exchange.status),
        });
      }
    }
  }
}

export function createHttpBookingProvider(options: HttpBookingProviderOptions): HttpBookingProvider {
  return new HttpBookingProvider(options);
}
