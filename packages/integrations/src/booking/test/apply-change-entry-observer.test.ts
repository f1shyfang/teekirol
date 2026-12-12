import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';

import { InMemoryBookingProvider } from '../fake-provider.js';
import type { BookingApplyChangeEntry } from '../fake-provider.js';
import type { BookingChangeCommand } from '../ports.js';
import {
  PILOT_BOOKING,
  pilotBookingSeed,
  pilotChangeParameters,
  pilotParametersDigest,
} from '../pilot-fixture.js';
import { assertUnchanged, fixedClock } from './support/harness.js';

/**
 * Pins the fixture's pre-dedup entry-recorder contract at the provider unit boundary.
 *
 * An `applyChangeEntryObserver` runs on entry, before locking, validation, faults, dedup
 * and effect, so it sees every attempt — a replay of the same key and a rejection
 * included — while the ledger still deduplicates the write. A rejected observer aborts the
 * call before any provider work. Unrelated reads and operation lookups never enter the
 * hook. The integrated PostgreSQL ledger proof is a separate acceptance phase; nothing
 * here stands in for it.
 */

const inspectionQuery = { companyId: PILOT_BOOKING.companyId, bookingId: PILOT_BOOKING.bookingId };

const pilotOperationQuery = {
  companyId: PILOT_BOOKING.companyId,
  operationKey: PILOT_BOOKING.operationKey,
};

/** The command A's confirmation is bound to: pilot parameters and their published digest. */
function pilotCommand(overrides: { operationKey?: string } = {}): BookingChangeCommand {
  const parameters = pilotChangeParameters();
  return {
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    operationKey: overrides.operationKey ?? PILOT_BOOKING.operationKey,
    parameters,
    parametersDigest: parametersDigest(parameters),
  };
}

test('every applyChange entry is observed before dedup, once per call', async () => {
  const observed: BookingApplyChangeEntry[] = [];
  const provider = new InMemoryBookingProvider({
    ...pilotBookingSeed(),
    clock: fixedClock,
    applyChangeEntryObserver: (entry) => {
      observed.push(entry);
    },
  });

  const command = pilotCommand();
  assert.equal(command.parametersDigest, pilotParametersDigest());

  const initial = await provider.getBooking(inspectionQuery);
  if (!initial.ok || initial.value === null) throw new Error('the pilot fixture is missing its booking');
  assert.equal(initial.value.revision, 1);

  // Two identical calls on the same operation key: the second one is a replay, not a write.
  const first = await provider.applyChange(command);
  const second = await provider.applyChange(command);
  if (!first.ok || !second.ok) throw new Error('the calibrated pilot change was not applied');

  assert.match(first.value.externalReference, /^BK-[0-9]+$/);
  assert.equal(second.value.externalReference, first.value.externalReference);
  assert.equal(second.value.bookingRevision, first.value.bookingRevision);

  // The entry observer saw both attempts, with only the trusted scope and the idempotency key.
  assert.deepEqual(observed, [
    { companyId: PILOT_BOOKING.companyId, operationKey: PILOT_BOOKING.operationKey },
    { companyId: PILOT_BOOKING.companyId, operationKey: PILOT_BOOKING.operationKey },
  ]);

  const applied = await provider.inspectBooking(inspectionQuery);
  if (!applied) throw new Error('the fixture lost the booking');
  assert.deepEqual(applied.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(applied.booking.revision, initial.value.revision + 1);
  assert.equal(applied.charges.length, 1);
  assert.equal(applied.charges[0]?.operationKey, command.operationKey);
  assert.equal(applied.operations.length, 1);
  assert.equal(applied.operations[0]?.status, 'confirmed');
  assert.equal(applied.operations[0]?.externalReference, first.value.externalReference);

  // A distinct key whose rejection is predetermined by the fixture is observed as well, and
  // adds a rejection record but no confirmed effect.
  const rejectedKey = 'booking.change-6b6a5f4e-20260306-declined';
  provider.failNextApply({
    kind: 'rejected',
    code: 'provider_declined',
    detail: 'the fixture declined this change',
  });

  const rejected = await provider.applyChange(pilotCommand({ operationKey: rejectedKey }));
  assert.equal(rejected.ok, false);
  if (rejected.ok) throw new Error('expected the predetermined rejection');
  assert.equal(rejected.failure.kind, 'rejected');
  if (rejected.failure.kind !== 'rejected') throw new Error('expected a definitive rejection');
  assert.equal(rejected.failure.code, 'provider_declined');

  assert.deepEqual(observed, [
    { companyId: PILOT_BOOKING.companyId, operationKey: command.operationKey },
    { companyId: PILOT_BOOKING.companyId, operationKey: command.operationKey },
    { companyId: PILOT_BOOKING.companyId, operationKey: rejectedKey },
  ]);

  const afterRejection = await provider.inspectBooking(inspectionQuery);
  if (!afterRejection) throw new Error('the fixture lost the booking');
  assert.deepEqual(afterRejection.booking.slot, PILOT_BOOKING.toSlot);
  assert.equal(afterRejection.booking.revision, initial.value.revision + 1);
  assert.equal(afterRejection.charges.length, 1);
  assert.equal(afterRejection.charges[0]?.operationKey, command.operationKey);

  const confirmed = afterRejection.operations.filter((operation) => operation.status === 'confirmed');
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0]?.externalReference, first.value.externalReference);

  const refused = afterRejection.operations.filter((operation) => operation.status === 'rejected');
  assert.equal(refused.length, 1);
  assert.equal(refused[0]?.operationKey, rejectedKey);
  assert.equal(refused[0]?.externalReference, undefined);
});

test('a rejected entry observer aborts before any work and leaves the provider untouched', async () => {
  const recorderError = new Error('the invocation ledger is unreachable');
  const observed: BookingApplyChangeEntry[] = [];
  const provider = new InMemoryBookingProvider({
    ...pilotBookingSeed(),
    clock: fixedClock,
    applyChangeEntryObserver: (entry) => {
      observed.push(entry);
      throw recorderError;
    },
  });

  const before = provider.snapshot();
  await assert.rejects(provider.applyChange(pilotCommand()), (error) => error === recorderError);
  assert.deepEqual(provider.snapshot(), before);

  // The entry was observed, then the call aborted: nothing was written for it.
  assert.deepEqual(observed, [
    { companyId: PILOT_BOOKING.companyId, operationKey: PILOT_BOOKING.operationKey },
  ]);

  const operation = await provider.getOperation(pilotOperationQuery);
  if (!operation.ok) throw new Error('the fixture failed the operation lookup');
  assert.equal(operation.value, null);

  const inspection = await provider.inspectBooking(inspectionQuery);
  if (!inspection) throw new Error('the pilot fixture is missing its booking');
  assertUnchanged(inspection, PILOT_BOOKING.fromSlot);
});

test('reads and operation lookups never enter the applyChange entry observer', async () => {
  const observed: BookingApplyChangeEntry[] = [];
  const provider = new InMemoryBookingProvider({
    ...pilotBookingSeed(),
    clock: fixedClock,
    applyChangeEntryObserver: (entry) => {
      observed.push(entry);
    },
  });

  const booking = await provider.getBooking(inspectionQuery);
  assert.equal(booking.ok, true);

  const availability = await provider.listAvailability({
    companyId: PILOT_BOOKING.companyId,
    serviceId: PILOT_BOOKING.serviceId,
    fromDate: PILOT_BOOKING.toSlot.date,
    toDate: PILOT_BOOKING.toSlot.date,
  });
  assert.equal(availability.ok, true);

  const quote = await provider.quoteChange({
    companyId: PILOT_BOOKING.companyId,
    bookingId: PILOT_BOOKING.bookingId,
    toSlot: PILOT_BOOKING.toSlot,
  });
  assert.equal(quote.ok, true);

  const operation = await provider.getOperation(pilotOperationQuery);
  assert.equal(operation.ok, true);
  if (!operation.ok) throw new Error('the fixture failed the operation lookup');
  assert.equal(operation.value, null);

  assert.deepEqual(observed, []);
});
