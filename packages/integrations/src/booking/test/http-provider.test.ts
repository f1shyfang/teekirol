import assert from 'node:assert/strict';
import test from 'node:test';

import { BOOKING_BACKEND_SELECTION } from '../ports.js';
import { createBookingConnector } from '../connector.js';
import {
  BOOKING_HTTP_ADAPTER_CONTRACT,
  createHttpBookingProvider,
} from '../http-provider.js';
import type { HttpFetchLike, HttpRequestInitLike } from '../http-provider.js';
import {
  PILOT_BOOKING,
  createPilotBookingProvider,
  pilotChangeParameters,
  pilotParametersDigest,
} from '../pilot-fixture.js';
import {
  FIXED_NOW,
  fixedClock,
  pilotContext,
  requireConfirmed,
  requireFailedRead,
  requireFoundLookup,
  requireReadData,
  requireRejected,
  requireUnknown,
} from './support/harness.js';

const BASE_URL = 'https://booking-sandbox.example.test';

interface RecordedCall {
  readonly url: string;
  readonly init: HttpRequestInitLike;
}

function stubFetch(
  handler: (call: RecordedCall) => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>,
): { fetch: HttpFetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: HttpFetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const response = await handler(call);
    return {
      status: response.status,
      text: async () => (response.body === undefined ? '' : JSON.stringify(response.body)),
    };
  };
  return { fetch, calls };
}

function connectorWith(fetch: HttpFetchLike) {
  return createBookingConnector(
    createHttpBookingProvider({
      baseUrl: BASE_URL,
      fetch,
      headers: () => ({ authorization: 'Bearer test-token', 'x-trace-id': 'trace-1' }),
      timeoutMs: 50,
    }),
    { clock: fixedClock },
  );
}

function bookingPayload() {
  return {
    companyId: PILOT_BOOKING.companyId,
    bookingId: PILOT_BOOKING.bookingId,
    serviceId: PILOT_BOOKING.serviceId,
    serviceName: 'Initial consultation',
    status: 'confirmed',
    slot: { ...PILOT_BOOKING.fromSlot },
    durationMinutes: 30,
    timezone: PILOT_BOOKING.timezone,
    revision: 1,
    changeFee: { amountMinor: 1500, currency: 'AUD' },
  };
}

function appliedPayload() {
  return {
    bookingId: PILOT_BOOKING.bookingId,
    serviceId: PILOT_BOOKING.serviceId,
    fromSlot: { ...PILOT_BOOKING.fromSlot },
    toSlot: { ...PILOT_BOOKING.toSlot },
    fee: { amountMinor: 1500, currency: 'AUD' },
    bookingRevision: 2,
    appliedAt: FIXED_NOW,
    operationKey: PILOT_BOOKING.operationKey,
    externalReference: 'BK-88213',
  };
}

function changeRequestBody(call: RecordedCall): Record<string, unknown> {
  return JSON.parse(call.init.body ?? '{}') as Record<string, unknown>;
}

test('a booking read calls the documented route with company and caller headers', async () => {
  const { fetch, calls } = stubFetch(() => ({ status: 200, body: bookingPayload() }));
  const data = requireReadData(
    await connectorWith(fetch).read({ kind: 'booking', bookingId: PILOT_BOOKING.bookingId }, pilotContext()),
  );
  if (data.kind !== 'booking') throw new Error('expected a booking read');

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${BASE_URL}/v1/bookings/${PILOT_BOOKING.bookingId}`);
  assert.equal(calls[0]?.init.method, 'GET');
  assert.equal(calls[0]?.init.headers['x-company-id'], PILOT_BOOKING.companyId);
  assert.equal(calls[0]?.init.headers['authorization'], 'Bearer test-token');
  assert.equal(calls[0]?.init.headers['x-trace-id'], 'trace-1');
  assert.deepEqual(data.booking.slot, PILOT_BOOKING.fromSlot);
  assert.equal(data.booking.changeFee.amountMinor, 1500);
});

test('a 404 read is reported as not found for this company', async () => {
  const { fetch } = stubFetch(() => ({ status: 404, body: { error: { code: 'booking_unknown' } } }));
  const error = requireFailedRead(
    await connectorWith(fetch).read({ kind: 'booking', bookingId: PILOT_BOOKING.bookingId }, pilotContext()),
  );
  assert.equal(error.code, 'resource_not_found');
});

test('a failing read keeps the provider code and stays retryable', async () => {
  const { fetch } = stubFetch(() => ({
    status: 503,
    body: { error: { code: 'provider_busy', detail: 'try again shortly' } },
  }));
  const error = requireFailedRead(
    await connectorWith(fetch).read({ kind: 'booking', bookingId: PILOT_BOOKING.bookingId }, pilotContext()),
  );
  assert.equal(error.code, 'provider_busy');
  assert.equal(error.retryable, true);
});

test('a change posts the confirmed parameters with the operation key as Idempotency-Key', async () => {
  const { fetch, calls } = stubFetch(() => ({ status: 201, body: appliedPayload() }));
  const applied = requireConfirmed(
    await connectorWith(fetch).execute(
      {
        parameters: pilotChangeParameters(),
        parametersDigest: pilotParametersDigest(),
        conditions: { bookingRevision: 1 },
      },
      pilotContext(),
    ),
  );

  assert.equal(applied.externalReference, 'BK-88213');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.init.method, 'POST');
  assert.equal(calls[0]?.url, `${BASE_URL}/v1/bookings/${PILOT_BOOKING.bookingId}/changes`);
  assert.equal(calls[0]?.init.headers[BOOKING_HTTP_ADAPTER_CONTRACT.headers.idempotency], PILOT_BOOKING.operationKey);
  const body = changeRequestBody(calls[0]);
  assert.deepEqual(body.parameters, pilotChangeParameters());
  assert.equal(body.parametersDigest, pilotParametersDigest());
  assert.deepEqual(body.conditions, { bookingRevision: 1 });
});

test('a provider refusal is a rejection with no reference', async () => {
  const { fetch } = stubFetch(() => ({
    status: 409,
    body: { error: { code: 'slot_unavailable', detail: 'the slot was taken' } },
  }));
  const rejected = requireRejected(
    await connectorWith(fetch).execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(rejected.code, 'slot_unavailable');
  assert.equal(rejected.retryable, false);
});

test('a 5xx on a write is unknown, never a rejection', async () => {
  const { fetch } = stubFetch(() => ({ status: 502, body: { error: { code: 'gateway_error' } } }));
  const unknown = requireUnknown(
    await connectorWith(fetch).execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(unknown.reason, 'timeout');
  assert.equal(unknown.error?.code, 'gateway_error');
  assert.equal(unknown.error?.retryable, false);
});

test('a transport error on a write is unknown', async () => {
  const fetch: HttpFetchLike = async () => {
    throw new Error('socket hang up');
  };
  const unknown = requireUnknown(
    await connectorWith(fetch).execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(unknown.reason, 'transport');
  assert.equal(unknown.error?.code, 'provider_unreachable');
});

test('a write that exceeds the adapter deadline is unknown', async () => {
  const fetch: HttpFetchLike = () => new Promise(() => undefined);
  const unknown = requireUnknown(
    await connectorWith(fetch).execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(unknown.reason, 'timeout');
  assert.equal(unknown.error?.code, 'provider_timeout');
});

test('a success body the adapter cannot read is unknown', async () => {
  const fetch: HttpFetchLike = async () => ({ status: 200, text: async () => 'not json' });
  const unknown = requireUnknown(
    await connectorWith(fetch).execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(unknown.reason, 'unparsable_response');
});

test('a lookup resolves the operation key through the documented route', async () => {
  const { fetch, calls } = stubFetch(() => ({
    status: 200,
    body: {
      companyId: PILOT_BOOKING.companyId,
      operationKey: PILOT_BOOKING.operationKey,
      bookingId: PILOT_BOOKING.bookingId,
      status: 'confirmed',
      externalReference: 'BK-88213',
      fee: { amountMinor: 1500, currency: 'AUD' },
      parametersDigest: pilotParametersDigest(),
      appliedAt: FIXED_NOW,
    },
  }));
  const found = requireFoundLookup(
    await connectorWith(fetch).lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext()),
  );
  assert.equal(found.status, 'confirmed');
  assert.equal(found.externalReference, 'BK-88213');
  assert.equal(calls[0]?.url, `${BASE_URL}/v1/operations/${PILOT_BOOKING.operationKey}`);
});

test('a lookup the provider has never seen is not found', async () => {
  const { fetch } = stubFetch(() => ({ status: 404 }));
  const result = await connectorWith(fetch).lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext());
  assert.equal(result.status, 'not_found');
});

test('an unavailable lookup is reported as unavailable, not as not found', async () => {
  const { fetch } = stubFetch(() => ({ status: 500, body: { error: { code: 'ledger_unavailable' } } }));
  const result = await connectorWith(fetch).lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext());
  assert.equal(result.status, 'unavailable');
  if (result.status !== 'unavailable') throw new Error('expected unavailable');
  assert.equal(result.error.code, 'ledger_unavailable');
});

test('a quote read prices the change from the provider', async () => {
  const { fetch, calls } = stubFetch(() => ({
    status: 201,
    body: {
      companyId: PILOT_BOOKING.companyId,
      bookingId: PILOT_BOOKING.bookingId,
      quoteId: '9f000000-0000-4000-8000-0000000000aa',
      serviceId: PILOT_BOOKING.serviceId,
      fromSlot: { ...PILOT_BOOKING.fromSlot },
      toSlot: { ...PILOT_BOOKING.toSlot },
      available: true,
      changeable: true,
      fee: { amountMinor: 1500, currency: 'AUD' },
      bookingRevision: 1,
      availabilityRevision: 4,
      issuedAt: FIXED_NOW,
      expiresAt: '2026-03-04T02:31:00.000Z',
    },
  }));
  const data = requireReadData(
    await connectorWith(fetch).read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (data.kind !== 'quote') throw new Error('expected a quote');
  assert.equal(data.quote.fee.amountMinor, 1500);
  assert.equal(data.quote.available, true);
  assert.equal(calls[0]?.url, `${BASE_URL}/v1/bookings/${PILOT_BOOKING.bookingId}/change-quotes`);
});

test('the HTTP adapter is reported as sandbox evidence, and no backend is selected', () => {
  const connector = connectorWith(stubFetch(() => ({ status: 200, body: bookingPayload() })).fetch);
  assert.equal(connector.backend.environment, 'http_sandbox');
  assert.equal(connector.backend.external, true);
  assert.equal(connector.backend.evidence, 'sandbox');
  assert.equal(BOOKING_BACKEND_SELECTION.selected, false);

  const fixtureConnector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });
  assert.equal(fixtureConnector.backend.evidence, 'fixture');
});
