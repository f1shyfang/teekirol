import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';

import { createBookingConnector } from '../connector.js';
import { createMemoryFixtureStore } from '../fake-provider.js';
import type { BookingChangeRequest } from '../models.js';
import {
  PILOT_BOOKING,
  createPilotBookingProvider,
  pilotChangeParameters,
} from '../pilot-fixture.js';
import {
  fixedClock,
  pilotContext,
  requireConfirmed,
  requireFoundLookup,
  requireRejected,
  requireUnknown,
} from './support/harness.js';

const inspectionQuery = { companyId: PILOT_BOOKING.companyId, bookingId: PILOT_BOOKING.bookingId };

function changeRequest(overrides: Partial<BookingChangeRequest['parameters']> = {}): BookingChangeRequest {
  const parameters = { ...pilotChangeParameters(), ...overrides };
  return { parameters, parametersDigest: parametersDigest(parameters) };
}

test('two confirmations on two channels produce one change and one fee', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });
  const request = changeRequest();

  const [first, second] = await Promise.all([
    connector.execute(request, pilotContext({ correlationId: 'channel-voice' })),
    connector.execute(request, pilotContext({ correlationId: 'channel-web-chat' })),
  ]);

  const firstApplied = requireConfirmed(first);
  const secondApplied = requireConfirmed(second);
  assert.equal(firstApplied.externalReference, secondApplied.externalReference);
  assert.equal(firstApplied.bookingRevision, secondApplied.bookingRevision);

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.deepEqual(inspection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(inspection.booking.revision, 2);
  assert.equal(inspection.charges.length, 1);
  assert.equal(inspection.operations.length, 1);
});

test('two different operation keys racing for the same change apply once', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });
  const request = changeRequest();

  const results = await Promise.all([
    connector.execute(request, pilotContext({ operationKey: 'booking.change-race-a' })),
    connector.execute(request, pilotContext({ operationKey: 'booking.change-race-b' })),
  ]);

  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, ['confirmed', 'rejected']);
  const rejected = results.find((result) => result.status === 'rejected');
  if (!rejected || rejected.status !== 'rejected') throw new Error('expected one rejection');
  assert.equal(rejected.error.code, 'from_slot_mismatch');

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.equal(inspection.charges.length, 1);
  assert.equal(inspection.booking.revision, 2);
});

test('the released slot becomes available again and the new slot loses one place', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  requireConfirmed(await connector.execute(changeRequest(), pilotContext()));

  const targetDay = await provider.listAvailability({
    companyId: PILOT_BOOKING.companyId,
    serviceId: PILOT_BOOKING.serviceId,
    fromDate: '2026-03-06',
    toDate: '2026-03-06',
  });
  if (!targetDay.ok || targetDay.value === null) throw new Error('availability read failed');
  const target = targetDay.value.slots.find((slot) => slot.slot.startTime === PILOT_BOOKING.toSlot.startTime);
  assert.equal(target?.remainingCapacity, 1);

  const originDay = await provider.listAvailability({
    companyId: PILOT_BOOKING.companyId,
    serviceId: PILOT_BOOKING.serviceId,
    fromDate: '2026-03-05',
    toDate: '2026-03-05',
  });
  if (!originDay.ok || originDay.value === null) throw new Error('availability read failed');
  const origin = originDay.value.slots.find((slot) => slot.slot.startTime === PILOT_BOOKING.fromSlot.startTime);
  assert.equal(origin?.available, true);
  assert.equal(origin?.remainingCapacity, 1);
});

test('a later change is a separate operation with its own fee', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  requireConfirmed(await connector.execute(changeRequest(), pilotContext()));
  const second = requireConfirmed(
    await connector.execute(
      changeRequest({ fromSlot: PILOT_BOOKING.toSlot, toSlot: PILOT_BOOKING.alternateSlot }),
      pilotContext({ operationKey: 'booking.change-6b6a5f4e-20260306-2' }),
    ),
  );

  assert.deepEqual(second.toSlot, PILOT_BOOKING.alternateSlot);
  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.equal(inspection.charges.length, 2);
  assert.equal(inspection.booking.revision, 3);
});

test('reusing an operation key for different parameters is refused', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  requireConfirmed(await connector.execute(changeRequest(), pilotContext()));
  const reused = requireRejected(
    await connector.execute(
      changeRequest({ toSlot: PILOT_BOOKING.alternateSlot }),
      pilotContext(),
    ),
  );

  assert.equal(reused.code, 'operation_key_conflict');
  assert.equal(reused.retryable, false);

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.deepEqual(inspection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(inspection.charges.length, 1);
});

test('a permanently refused change is rejected, retried as a rejection and never charged', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  await provider.setBookingStatus({
    companyId: PILOT_BOOKING.companyId,
    bookingId: PILOT_BOOKING.bookingId,
    status: 'cancelled',
  });

  const first = requireRejected(await connector.execute(changeRequest(), pilotContext()));
  assert.equal(first.code, 'booking_not_changeable');
  assert.equal(first.retryable, false);

  const replay = requireRejected(await connector.execute(changeRequest(), pilotContext()));
  assert.equal(replay.code, 'booking_not_changeable');

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.equal(inspection.charges.length, 0);
  assert.equal(inspection.operations.length, 1);
  assert.equal(inspection.operations[0]?.status, 'rejected');
  assert.equal(inspection.operations[0]?.externalReference, undefined);

  const lookup = requireFoundLookup(
    await connector.lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext()),
  );
  assert.equal(lookup.status, 'rejected');
  assert.equal(lookup.externalReference, undefined);
});

test('a timeout after the write survives a restart and stays a single fee', async () => {
  const store = createMemoryFixtureStore();
  const first = createPilotBookingProvider({ clock: fixedClock, store });
  const firstConnector = createBookingConnector(first, { clock: fixedClock });
  first.failNextApply({ kind: 'ambiguous_after_apply' });

  const unknown = requireUnknown(await firstConnector.execute(changeRequest(), pilotContext()));
  assert.equal(unknown.reason, 'timeout');

  // The process restarts: a fresh provider loads the same persisted state.
  const restarted = createPilotBookingProvider({ clock: fixedClock, store });
  const restartedConnector = createBookingConnector(restarted, { clock: fixedClock });

  const found = requireFoundLookup(
    await restartedConnector.lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext()),
  );
  assert.equal(found.status, 'confirmed');

  const replay = requireConfirmed(await restartedConnector.execute(changeRequest(), pilotContext()));
  assert.match(replay.externalReference, /^BK-[0-9]+$/);

  const inspection = await restarted.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the restarted fixture lost the booking');
  assert.deepEqual(inspection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(inspection.charges.length, 1);
  assert.equal(inspection.booking.revision, 2);
});

test('an ambiguous request lost before the write leaves nothing to reconcile', async () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });
  provider.failNextApply({ kind: 'ambiguous_before_apply' });

  const unknown = requireUnknown(await connector.execute(changeRequest(), pilotContext()));
  assert.equal(unknown.reason, 'transport');

  const lookup = await connector.lookupByOperationKey(PILOT_BOOKING.operationKey, pilotContext());
  assert.equal(lookup.status, 'not_found');

  const retried = requireConfirmed(await connector.execute(changeRequest(), pilotContext()));
  assert.match(retried.externalReference, /^BK-[0-9]+$/);

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the fixture lost the booking');
  assert.equal(inspection.charges.length, 1);
});

test('the fixture reports itself as a fixture, not as a backend sandbox', () => {
  const provider = createPilotBookingProvider({ clock: fixedClock });
  assert.equal(provider.environment, 'fixture');
  assert.equal(provider.guarantees.idempotentWrite, true);
  assert.equal(provider.guarantees.lookupSupported, true);
  assert.equal(provider.guarantees.conditionalRevision, true);
});
