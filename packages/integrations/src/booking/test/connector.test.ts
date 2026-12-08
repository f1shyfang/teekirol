import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';
import type { ConnectorRequest } from '@teekirol/shared-types';

import {
  changeRequestFromConnectorRequest,
  createBookingConnector,
  quoteMatchesParameters,
  readRequestFromConnectorRequest,
} from '../connector.js';
import { bookingRecordSchema } from '../models.js';
import type { BookingProvider, ProviderResult } from '../ports.js';
import {
  OTHER_COMPANY_ID,
  PILOT_BOOKING,
  createPilotBookingProvider,
  pilotChangeParameters,
  pilotParametersDigest,
} from '../pilot-fixture.js';
import {
  assertUnchanged,
  fixedClock,
  pilotContext,
  requireConfirmed,
  requireFailedRead,
  requireReadData,
  requireRejected,
  requireUnknown,
  requireFoundLookup,
} from './support/harness.js';

const pilotInspectionQuery = {
  companyId: PILOT_BOOKING.companyId,
  bookingId: PILOT_BOOKING.bookingId,
};

test('reads the pilot booking from the company scope it was asked for', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  const data = requireReadData(
    await connector.read({ kind: 'booking', bookingId: PILOT_BOOKING.bookingId }, pilotContext()),
  );
  if (data.kind !== 'booking') throw new Error(`expected a booking read, received ${data.kind}`);

  assert.equal(data.booking.companyId, PILOT_BOOKING.companyId);
  assert.equal(data.booking.serviceId, PILOT_BOOKING.serviceId);
  assert.deepEqual(data.booking.slot, PILOT_BOOKING.fromSlot);
  assert.equal(data.booking.changeFee.amountMinor, 1500);
  assert.equal(data.booking.changeFee.currency, 'AUD');
  assert.equal(connector.backend.environment, 'fixture');
  assert.equal(connector.backend.evidence, 'fixture');
  assert.equal(connector.guarantees.idempotentWrite, true);
  assert.equal(connector.guarantees.lookupSupported, true);
});

test('another company cannot read the booking: the answer is not found', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  const error = requireFailedRead(
    await connector.read(
      { kind: 'booking', bookingId: PILOT_BOOKING.bookingId },
      pilotContext({ companyId: OTHER_COMPANY_ID }),
    ),
  );
  assert.equal(error.code, 'resource_not_found');
  assert.equal(error.retryable, false);
});

test('a provider that leaks another company record is refused by the connector', async () => {
  const fixture = createPilotBookingProvider({ clock: fixedClock });
  const real = await fixture.getBooking({
    companyId: PILOT_BOOKING.companyId,
    bookingId: PILOT_BOOKING.bookingId,
  });
  if (!real.ok || real.value === null) throw new Error('the pilot fixture is missing its booking');
  const leaked = bookingRecordSchema.parse({ ...real.value, companyId: OTHER_COMPANY_ID });

  const leaky: BookingProvider = {
    providerId: 'leaky-fixture',
    environment: 'fixture',
    guarantees: { idempotentWrite: true, lookupSupported: true, conditionalRevision: true },
    getBooking: async (): Promise<ProviderResult<typeof leaked | null>> => ({ ok: true, value: leaked }),
    listAvailability: async () => ({ ok: true, value: null }),
    quoteChange: async () => ({ ok: true, value: null }),
    applyChange: async () => ({
      ok: false,
      failure: { kind: 'rejected', code: 'not_implemented', detail: 'not implemented' },
    }),
    getOperation: async () => ({ ok: true, value: null }),
  };

  const error = requireFailedRead(
    await createBookingConnector(leaky, { clock: fixedClock }).read(
      { kind: 'booking', bookingId: PILOT_BOOKING.bookingId },
      pilotContext(),
    ),
  );
  assert.equal(error.code, 'resource_not_found');
});

test('availability on the target day still shows the two openings the customer is offered', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  const data = requireReadData(
    await connector.read(
      { kind: 'availability', serviceId: PILOT_BOOKING.serviceId, fromDate: '2026-03-06', toDate: '2026-03-06' },
      pilotContext(),
    ),
  );
  if (data.kind !== 'availability') throw new Error(`expected availability, received ${data.kind}`);

  assert.equal(data.availability.slots.length, 2);
  const opening = data.availability.slots.find(
    (slot) => slot.slot.startTime === PILOT_BOOKING.toSlot.startTime,
  );
  if (!opening) throw new Error('the fixture is missing the offered slot');
  assert.deepEqual(opening.slot, PILOT_BOOKING.toSlot);
  assert.equal(opening.available, true);
  assert.equal(opening.remainingCapacity, 2);
});

test('a quote prices the change in minor units and carries the revisions it was computed from', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  const data = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (data.kind !== 'quote') throw new Error(`expected a quote, received ${data.kind}`);

  assert.equal(data.quote.available, true);
  assert.equal(data.quote.changeable, true);
  assert.deepEqual(data.quote.fee, { amountMinor: 1500, currency: 'AUD' });
  assert.equal(data.quote.bookingRevision, 1);
  assert.equal(typeof data.quote.availabilityRevision, 'number');
  assert.equal(quoteMatchesParameters(data.quote, pilotChangeParameters()), true);
});

test('the confirmed change is applied once and reports the provider reference', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const quoteRead = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (quoteRead.kind !== 'quote') throw new Error('expected a quote');

  const applied = requireConfirmed(
    await connector.execute(
      {
        parameters: pilotChangeParameters(),
        parametersDigest: pilotParametersDigest(),
        conditions: { quoteId: quoteRead.quote.quoteId, bookingRevision: quoteRead.quote.bookingRevision },
      },
      pilotContext(),
    ),
  );

  assert.match(applied.externalReference, /^BK-[0-9]+$/);
  assert.deepEqual(applied.toSlot, PILOT_BOOKING.toSlot);
  assert.deepEqual(applied.fromSlot, PILOT_BOOKING.fromSlot);
  assert.deepEqual(applied.fee, { amountMinor: 1500, currency: 'AUD' });
  assert.equal(applied.bookingRevision, 2);

  const inspection = await provider.inspectBooking(pilotInspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.deepEqual(inspection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(inspection.booking.revision, 2);
  assert.equal(inspection.charges.length, 1);
  assert.equal(inspection.charges[0]?.amountMinor, 1500);
  assert.equal(inspection.operations.length, 1);
  assert.equal(inspection.operations[0]?.status, 'confirmed');
});

test('a changed price is refused instead of being applied, and the quote shows the new fee', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const quoteRead = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (quoteRead.kind !== 'quote') throw new Error('expected a quote');

  await provider.setChangeFee({ serviceId: PILOT_BOOKING.serviceId, fee: { amountMinor: 2500, currency: 'AUD' } });

  const rejected = requireRejected(
    await connector.execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(rejected.code, 'fee_changed');
  assert.equal(rejected.retryable, false);
  assert.match(rejected.detail, /AUD 25\.00/);

  const inspection = await provider.inspectBooking(pilotInspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assertUnchanged(inspection, PILOT_BOOKING.fromSlot);

  const requote = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (requote.kind !== 'quote') throw new Error('expected a quote');
  assert.deepEqual(requote.quote.fee, { amountMinor: 2500, currency: 'AUD' });
});

test('a quote that went stale is refused when it is sent as a condition', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const quoteRead = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (quoteRead.kind !== 'quote') throw new Error('expected a quote');

  await provider.setChangeFee({ serviceId: PILOT_BOOKING.serviceId, fee: { amountMinor: 2500, currency: 'AUD' } });

  const rejected = requireRejected(
    await connector.execute(
      {
        parameters: pilotChangeParameters(),
        parametersDigest: pilotParametersDigest(),
        conditions: { quoteId: quoteRead.quote.quoteId },
      },
      pilotContext({ operationKey: 'booking.change-6b6a5f4e-20260306-2' }),
    ),
  );
  assert.equal(rejected.code, 'quote_superseded');
  assert.equal(rejected.retryable, false);
});

test('a slot lost after the quote is refused and current alternatives are offered', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const quoteRead = requireReadData(
    await connector.read(
      { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
      pilotContext(),
    ),
  );
  if (quoteRead.kind !== 'quote') throw new Error('expected a quote');
  assert.equal(quoteRead.quote.available, true);

  await provider.takeSlot({
    companyId: PILOT_BOOKING.companyId,
    serviceId: PILOT_BOOKING.serviceId,
    slot: PILOT_BOOKING.toSlot,
  });

  const rejected = requireRejected(
    await connector.execute(
      {
        parameters: pilotChangeParameters(),
        parametersDigest: pilotParametersDigest(),
        conditions: { quoteId: quoteRead.quote.quoteId, availabilityRevision: quoteRead.quote.availabilityRevision },
      },
      pilotContext(),
    ),
  );
  assert.equal(rejected.code, 'stale_availability');
  assert.equal(rejected.retryable, false);

  const availability = requireReadData(
    await connector.read(
      { kind: 'availability', serviceId: PILOT_BOOKING.serviceId, fromDate: '2026-03-06', toDate: '2026-03-07' },
      pilotContext(),
    ),
  );
  if (availability.kind !== 'availability') throw new Error('expected availability');
  const target = availability.availability.slots.find(
    (slot) => slot.slot.date === PILOT_BOOKING.toSlot.date && slot.slot.startTime === PILOT_BOOKING.toSlot.startTime,
  );
  if (!target) throw new Error('the fixture lost the target slot');
  assert.equal(target.available, false);
  assert.equal(target.remainingCapacity, 0);
  assert.equal(availability.availability.slots.some((slot) => slot.available), true);

  const inspection = await provider.inspectBooking(pilotInspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assertUnchanged(inspection, PILOT_BOOKING.fromSlot);
});

test('a slot lost without a revision condition is still refused by the provider check', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  await provider.takeSlot({
    companyId: PILOT_BOOKING.companyId,
    serviceId: PILOT_BOOKING.serviceId,
    slot: PILOT_BOOKING.toSlot,
  });

  const rejected = requireRejected(
    await connector.execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(rejected.code, 'slot_unavailable');
  assert.equal(rejected.retryable, false);
});

test('a digest that does not match the parameters is refused before any provider call', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const rejected = requireRejected(
    await connector.execute(
      {
        parameters: pilotChangeParameters(),
        parametersDigest: parametersDigest({ ...pilotChangeParameters(), feeMinor: 0 }),
      },
      pilotContext(),
    ),
  );
  assert.equal(rejected.code, 'digest_mismatch');
  assert.equal(rejected.retryable, false);
  assert.deepEqual(await provider.listOperations(PILOT_BOOKING.companyId), []);
});

test('an invalid read payload is refused with the validation detail', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  // The payload is not a tagged read, so it never reaches the provider.
  const error = requireFailedRead(
    await connector.read(
      { kind: 'booking', bookingId: PILOT_BOOKING.bookingId, extra: 'nope' } as never,
      pilotContext(),
    ),
  );
  assert.equal(error.code, 'invalid_request');
  assert.match(error.detail, /extra/);
});

test('a lookup for an unseen operation key is not found, not confirmed', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });

  const result = await connector.lookupByOperationKey('booking.change-unseen-1', pilotContext());
  assert.equal(result.status, 'not_found');
});

test('a timeout after a successful application stays unknown until the lookup resolves it', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });
  provider.failNextApply({ kind: 'ambiguous_after_apply' });

  const unknown = requireUnknown(
    await connector.execute(
      { parameters: pilotChangeParameters(), parametersDigest: pilotParametersDigest() },
      pilotContext(),
    ),
  );
  assert.equal(unknown.reason, 'timeout');
  assert.equal(unknown.error?.retryable, false);

  const inspection = await provider.inspectBooking(pilotInspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.deepEqual(inspection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(inspection.charges.length, 1);

  const found = requireFoundLookup(
    await connector.lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext()),
  );
  assert.equal(found.status, 'confirmed');
  assert.match(found.externalReference ?? '', /^BK-[0-9]+$/);
});

test('the shared wire request maps onto the typed booking request', () => {
  const readRequest: ConnectorRequest = {
    contractVersion: '1.0',
    invocationId: '55555555-0000-4000-8000-000000000001',
    connectorId: 'booking-sandbox',
    operation: 'read',
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    requestedAt: '2026-03-04T02:16:00.000Z',
    correlationId: 'case-6b6a5f4e-read-1',
    payload: { kind: 'booking', bookingId: PILOT_BOOKING.bookingId },
  };
  assert.deepEqual(readRequestFromConnectorRequest(readRequest), {
    kind: 'booking',
    bookingId: PILOT_BOOKING.bookingId,
  });

  const executeRequest: ConnectorRequest = {
    contractVersion: '1.0',
    invocationId: '55555555-0000-4000-8000-000000000002',
    connectorId: 'booking-sandbox',
    operation: 'execute',
    action: 'booking.update',
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    operationId: PILOT_BOOKING.operationId,
    operationKey: PILOT_BOOKING.operationKey,
    parametersDigest: pilotParametersDigest(),
    requestedAt: '2026-03-04T02:19:00.000Z',
    correlationId: 'case-6b6a5f4e-dispatch-1',
    payload: pilotChangeParameters(),
  };
  const mapped = changeRequestFromConnectorRequest(executeRequest);
  assert.deepEqual(mapped.parameters, pilotChangeParameters());
  assert.equal(mapped.parametersDigest, pilotParametersDigest());
  assert.equal(mapped.conditions, undefined);

  const bookingRead = readRequest;
  assert.throws(
    () => changeRequestFromConnectorRequest({ ...bookingRead, operation: 'read' }),
    /execute request expected/,
  );
});
