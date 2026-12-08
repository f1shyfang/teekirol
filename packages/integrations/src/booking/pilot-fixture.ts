import { parametersDigest } from '@teekirol/shared-types';

import { InMemoryBookingProvider } from './fake-provider.js';
import type { BookingFixtureSeed, BookingFixtureStore } from './fake-provider.js';
import type { BookingChangeParameters } from './models.js';

/**
 * The booking pilot fixture.
 *
 * The identifiers are the ones the shared contracts use for the booking pilot
 * (`fixtures/v1/valid/action-proposal.confirmed-booking.json`), so a fixture conversation,
 * a contract test and a connector test all describe the same company, case, booking and
 * change. `parametersDigest(pilotChangeParameters())` is the digest A publishes
 * (`sha256:f31f3137…`), which is what makes the customer's confirmation reusable across
 * assignments without copying it.
 *
 * Availability is seeded with two places on Friday 6 March at 10:00 (the issue's "two
 * openings"), one alternative on Friday afternoon and one on Saturday, and a change fee of
 * AUD 15.00. The booking is on Thursday 5 March at 09:00.
 */
export const PILOT_BOOKING = {
  companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
  caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928',
  bookingId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051',
  serviceId: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  customerActorId: 'aaaaaaaa-0000-4000-8000-000000000001',
  proposalId: 'cccccccc-0000-4000-8000-000000000001',
  operationId: 'ffffffff-0000-4000-8000-000000000001',
  operationKey: 'booking.change-6b6a5f4e-20260306-1',
  fromSlot: { date: '2026-03-05', startTime: '09:00' },
  toSlot: { date: '2026-03-06', startTime: '10:00' },
  alternateSlot: { date: '2026-03-06', startTime: '14:00' },
  laterSlot: { date: '2026-03-07', startTime: '09:00' },
  feeMinor: 1500,
  currency: 'AUD',
  timezone: 'Australia/Sydney',
} as const;

/** Another company, used to prove that reads and lookups stay inside a company boundary. */
export const OTHER_COMPANY_ID = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';

/** The change the pilot customer confirms, matching the shared confirmed-booking fixture. */
export function pilotChangeParameters(): BookingChangeParameters {
  return {
    bookingId: PILOT_BOOKING.bookingId,
    serviceId: PILOT_BOOKING.serviceId,
    fromSlot: { ...PILOT_BOOKING.fromSlot },
    toSlot: { ...PILOT_BOOKING.toSlot },
    feeMinor: PILOT_BOOKING.feeMinor,
    currency: PILOT_BOOKING.currency,
  };
}

/** The digest A publishes for the pilot change; recomputed here, never hard-coded. */
export function pilotParametersDigest(): string {
  return parametersDigest(pilotChangeParameters());
}

/** Seed data for the pilot, without a provider, so a caller can adjust it first. */
export function pilotBookingSeed(): BookingFixtureSeed {
  return {
    providerId: 'booking-sandbox',
    services: [
      {
        companyId: PILOT_BOOKING.companyId,
        serviceId: PILOT_BOOKING.serviceId,
        name: 'Initial consultation',
        durationMinutes: 30,
        timezone: PILOT_BOOKING.timezone,
        changeFee: { amountMinor: PILOT_BOOKING.feeMinor, currency: PILOT_BOOKING.currency },
      },
    ],
    bookings: [
      {
        companyId: PILOT_BOOKING.companyId,
        bookingId: PILOT_BOOKING.bookingId,
        serviceId: PILOT_BOOKING.serviceId,
        slot: { ...PILOT_BOOKING.fromSlot },
      },
    ],
    slots: [
      {
        companyId: PILOT_BOOKING.companyId,
        serviceId: PILOT_BOOKING.serviceId,
        slot: { ...PILOT_BOOKING.toSlot },
        capacity: 2,
      },
      {
        companyId: PILOT_BOOKING.companyId,
        serviceId: PILOT_BOOKING.serviceId,
        slot: { ...PILOT_BOOKING.alternateSlot },
        capacity: 1,
      },
      {
        companyId: PILOT_BOOKING.companyId,
        serviceId: PILOT_BOOKING.serviceId,
        slot: { ...PILOT_BOOKING.laterSlot },
        capacity: 1,
      },
    ],
  };
}

/**
 * The pilot fixture provider. Pass a store to make it survive a restart, a clock to make
 * timestamps deterministic, or neither for a plain in-memory fake.
 */
export function createPilotBookingProvider(
  options: { clock?: () => Date; store?: BookingFixtureStore; quoteTtlMs?: number } = {},
): InMemoryBookingProvider {
  return new InMemoryBookingProvider({
    ...pilotBookingSeed(),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.store === undefined ? {} : { store: options.store }),
    ...(options.quoteTtlMs === undefined ? {} : { quoteTtlMs: options.quoteTtlMs }),
  });
}
