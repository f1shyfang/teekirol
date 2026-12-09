import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bookingChangeAppliedSchema,
  bookingOperationRecordSchema,
  createMemoryFixtureStore,
  createPilotBookingProvider,
  PILOT_BOOKING,
  pilotChangeParameters,
} from '@teekirol/integrations';
import type { BookingFixtureSnapshot } from '@teekirol/integrations';
import { parametersDigest, shadowGateSchema, shadowReasonIsValid } from '@teekirol/shared-types';
import type { ShadowDecisionState } from '@teekirol/shared-types';

import {
  bookingProofExpectationSchema,
  readBookingProof,
} from '../booking-proof.js';
import type {
  BookingProofExpectation,
  BookingProofRefused,
  BookingProofResult,
  BookingProofStore,
  BookingProofVerified,
} from '../booking-proof.js';

/**
 * Independent controls for the read-only booking proof adapter.
 *
 * Most cases below are authored synthetic ledger records: no provider, no store file, no
 * database and no network. Each test changes one fact against a verified baseline, so a
 * control that passes cannot be passing because of another check. One case reads a ledger
 * the real fixture provider wrote through its own SDK with a clock that advances between
 * samples, which is the only way to prove that a normal write, where `chargedAt` and
 * `appliedAt` differ, is not refused. The positive tests establish the binding; the rest
 * prove that missing, malformed, unavailable, unresolved, reversed, duplicated or
 * contradictory evidence can only hold or exclude.
 */

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY_ID = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const BOOKING_ID = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const OTHER_BOOKING_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const SERVICE_ID = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const OTHER_SERVICE_ID = '3b4c5d6e-7f80-4b9c-8d1e-2f3a4b5c6d7e';
const OPERATION_KEY = 'booking.change-6b6a5f4e-20260306-1';
const OTHER_OPERATION_KEY = 'booking.change-6b6a5f4e-20260307-1';
const FROM_SLOT = { date: '2026-03-05', startTime: '09:00' } as const;
const TO_SLOT = { date: '2026-03-06', startTime: '10:00' } as const;
const THIRD_SLOT = { date: '2026-03-07', startTime: '09:00' } as const;
const FEE_MINOR = 1500;
const CURRENCY = 'AUD';
const APPLIED_AT = '2026-03-04T02:16:00.000Z';
const RESOLVED_AT = '2026-03-04T02:20:00.000Z';
const EARLIER_AT = '2026-03-04T02:00:00.000Z';
const CHARGE_AT = '2026-03-04T02:15:59.000Z';
const READ_AT = '2026-03-09T00:00:00.000Z';
const AFTER_READ_AT = '2026-03-10T00:00:00.000Z';
const REFERENCE = 'BK-88213';

const DIGEST = parametersDigest({ bookingId: BOOKING_ID, toSlot: TO_SLOT });
const OTHER_DIGEST = parametersDigest({ bookingId: OTHER_BOOKING_ID });

const FIXED_CLOCK = (): Date => new Date(READ_AT);

/** The shared decision state each proof kind maps to, for reason-code validation. */
const STATE_OF: Readonly<Record<BookingProofResult['kind'], ShadowDecisionState>> = {
  verified: 'eligible',
  held: 'hold',
  excluded: 'excluded',
  no_unit: 'no_unit',
};

/* ------------------------------ authored records ----------------------------- */

/** The change the simulator applied, as its own record reports it. */
function applied(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bookingId: BOOKING_ID,
    serviceId: SERVICE_ID,
    fromSlot: { ...FROM_SLOT },
    toSlot: { ...TO_SLOT },
    fee: { amountMinor: FEE_MINOR, currency: CURRENCY },
    bookingRevision: 2,
    appliedAt: APPLIED_AT,
    operationKey: OPERATION_KEY,
    externalReference: REFERENCE,
    ...overrides,
  };
}

/** The provider's operation ledger entry for the same write. */
function operationRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    companyId: COMPANY_ID,
    operationKey: OPERATION_KEY,
    bookingId: BOOKING_ID,
    status: 'confirmed',
    externalReference: REFERENCE,
    fee: { amountMinor: FEE_MINOR, currency: CURRENCY },
    parametersDigest: DIGEST,
    appliedAt: APPLIED_AT,
    ...overrides,
  };
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { record: operationRecord(), applied: applied(), ...overrides };
}

function charge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationKey: OPERATION_KEY,
    amountMinor: FEE_MINOR,
    currency: CURRENCY,
    chargedAt: APPLIED_AT,
    ...overrides,
  };
}

/** The booking's current state after the change. */
function booking(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    companyId: COMPANY_ID,
    bookingId: BOOKING_ID,
    serviceId: SERVICE_ID,
    slot: { ...TO_SLOT },
    status: 'confirmed',
    revision: 2,
    charges: [charge()],
    ...overrides,
  };
}

function ledger(
  parts: { operations?: unknown[]; bookings?: unknown[]; extra?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return {
    version: 1,
    savedAt: APPLIED_AT,
    availabilityRevision: 4,
    sequence: 9,
    referenceSequence: 88_213,
    services: [],
    quotes: [],
    operations: parts.operations ?? [entry()],
    bookings: parts.bookings ?? [booking()],
    ...(parts.extra ?? {}),
  };
}

function expectation(overrides: Partial<BookingProofExpectation> = {}): BookingProofExpectation {
  return {
    companyId: COMPANY_ID,
    operationKey: OPERATION_KEY,
    parametersDigest: DIGEST,
    bookingId: BOOKING_ID,
    targetSlot: { ...TO_SLOT },
    fee: { amountMinor: FEE_MINOR, currency: CURRENCY },
    reference: REFERENCE,
    resolvedTransitionAt: RESOLVED_AT,
    ...overrides,
  };
}

function storeOf(value: unknown): BookingProofStore {
  return { load: () => value as BookingFixtureSnapshot | null };
}

/** Run the adapter against the default expectation and clock unless a test overrides them. */
function run(
  options: { value?: unknown; store?: BookingProofStore; claim?: BookingProofExpectation } = {},
): BookingProofResult {
  const value = 'value' in options ? options.value : ledger();
  return readBookingProof({
    store: options.store ?? storeOf(value),
    expectation: options.claim ?? expectation(),
    clock: FIXED_CLOCK,
  });
}

function verified(result: BookingProofResult): BookingProofVerified {
  assert.equal(
    result.kind,
    'verified',
    `expected a verified proof, got ${result.kind} (${result.reasons.join(',')})`,
  );
  return result as BookingProofVerified;
}

function refused(result: BookingProofResult): BookingProofRefused {
  assert.notEqual(result.kind, 'verified', 'expected a refusal, got a verified proof');
  return result as BookingProofRefused;
}

/** Every result must speak the shared decision vocabulary and carry its read time. */
function assertVocabulary(result: BookingProofResult): void {
  assert.ok(result.gates.length >= 1, 'a result names the gate it settles');
  for (const gate of result.gates) {
    assert.equal(shadowGateSchema.safeParse(gate).success, true, `unknown gate ${gate}`);
  }
  assert.ok(result.reasons.length >= 1, 'a result names its reason codes');
  for (const reason of result.reasons) {
    assert.equal(
      shadowReasonIsValid(STATE_OF[result.kind], reason),
      true,
      `${result.kind} cannot carry reason ${reason}`,
    );
  }
  assert.equal(result.readAt, READ_AT, 'the read time comes from the injected clock');
}

/* ---------------------------------- verified --------------------------------- */

test('verified: binds the operation record, the applied change and the current booking', () => {
  const result = run();
  assertVocabulary(result);
  const proof = verified(result).proof;

  assert.deepEqual(result.gates, ['matching_effect']);
  assert.deepEqual(result.reasons, ['verified_booking_change']);
  assert.equal(proof.companyId, COMPANY_ID);
  assert.equal(proof.operationKey, OPERATION_KEY);
  assert.equal(proof.parametersDigest, DIGEST);
  assert.equal(proof.bookingId, BOOKING_ID);
  assert.equal(proof.serviceId, SERVICE_ID);
  assert.deepEqual(proof.fromSlot, FROM_SLOT);
  assert.deepEqual(proof.toSlot, TO_SLOT);
  assert.deepEqual(proof.fee, { amountMinor: FEE_MINOR, currency: CURRENCY });
  assert.equal(proof.reference, REFERENCE);
  assert.equal(proof.verifiedAppliedAt, APPLIED_AT);
  assert.equal(proof.bookingRevision, 2);
  assert.match(proof.proofDigest, /^sha256:[a-f0-9]{64}$/);
});

test('verified: the observation clock starts at the later of the applied time and the resolution', () => {
  const later = verified(run()).proof;
  assert.equal(later.observationStartsAt, RESOLVED_AT);

  const earlier = verified(run({ claim: expectation({ resolvedTransitionAt: EARLIER_AT }) })).proof;
  assert.equal(earlier.observationStartsAt, APPLIED_AT);
});

test('verified: the proof digest is stable for identical evidence and changes with it', () => {
  const first = verified(run()).proof.proofDigest;
  const second = verified(run()).proof.proofDigest;
  assert.equal(first, second);

  const reprice = {
    ...expectation({ fee: { amountMinor: 2500, currency: CURRENCY } }),
  };
  const repriced = verified(
    run({
      value: ledger({
        operations: [entry({
          record: operationRecord({ fee: { amountMinor: 2500, currency: CURRENCY } }),
          applied: applied({ fee: { amountMinor: 2500, currency: CURRENCY } }),
        })],
        bookings: [booking({ charges: [charge({ amountMinor: 2500 })] })],
      }),
      claim: reprice,
    }),
  ).proof;
  assert.notEqual(repriced.proofDigest, first);
});

test('read-only: one load, no write, and the ledger it was given is untouched', () => {
  const value = ledger();
  const before = JSON.stringify(value);
  let loads = 0;
  let saves = 0;
  const store = {
    load: () => {
      loads += 1;
      return value as unknown as BookingFixtureSnapshot;
    },
    save: () => {
      saves += 1;
    },
  };

  // The proof store type has no save capability, so analytics cannot append to the ledger.
  const loadOnly: BookingProofStore = { load: () => null };
  // @ts-expect-error a save capability is not part of the proof store
  const withSave: BookingProofStore = { load: () => null, save: () => undefined };
  void withSave;
  assert.deepEqual(Object.keys(loadOnly), ['load']);

  assertVocabulary(verified(run({ store })));
  assert.equal(loads, 1);
  assert.equal(saves, 0);
  assert.equal(JSON.stringify(value), before);
});

test('verified: a fee sampled before the applied change is in causal order', () => {
  // One normal write samples the clock twice, so `chargedAt` is the earlier instant.
  const result = run({ value: ledger({ bookings: [booking({ charges: [charge({ chargedAt: CHARGE_AT })] })] }) });
  assertVocabulary(result);
  const proof = verified(result).proof;
  assert.equal(proof.verifiedAppliedAt, APPLIED_AT);
  assert.equal(proof.observationStartsAt, RESOLVED_AT);
});

/* --------------------------- the provider's own ledger ------------------------- */

/** A clock that moves one step per read, as time does between two SDK calls. */
function advancingClock(startMs: number, stepMs = 1_000): () => Date {
  let current = startMs;
  return () => {
    const at = new Date(current);
    current += stepMs;
    return at;
  };
}

test('verified: the ledger a real provider wrote, with differing charge and apply samples', async () => {
  const ledgerStore = createMemoryFixtureStore();
  const provider = createPilotBookingProvider({
    clock: advancingClock(Date.parse('2026-03-04T02:16:00.000Z')),
    store: ledgerStore,
  });

  const parameters = pilotChangeParameters();
  const command = {
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    operationKey: PILOT_BOOKING.operationKey,
    parameters,
    parametersDigest: parametersDigest(parameters),
  };
  const appliedChange = await provider.applyChange(command);
  if (!appliedChange.ok) throw new Error(`the fixture refused the change: ${appliedChange.failure.code}`);

  const retained = ledgerStore.load();
  if (retained === null) throw new Error('the fixture retained no ledger');
  const operation = retained.operations.find((row) => row.record.operationKey === command.operationKey);
  const bookingRow = retained.bookings.find((row) => row.bookingId === parameters.bookingId);
  if (operation?.applied === undefined || bookingRow === undefined) {
    throw new Error('the fixture recorded no applied change');
  }
  const chargeRow = bookingRow.charges.find((row) => row.operationKey === command.operationKey);
  if (chargeRow === undefined) throw new Error('the fixture recorded no charge');

  // The provider samples its clock once for each field, so the two instants differ: this is
  // the normal write an exact-equality comparison refused.
  assert.equal(operation.applied.appliedAt, appliedChange.value.appliedAt);
  assert.notEqual(chargeRow.chargedAt, operation.applied.appliedAt, 'the two samples differ');

  // Analytics holds only the read capability, and only over the retained snapshot.
  const store: BookingProofStore = { load: ledgerStore.load };
  assert.deepEqual(Object.keys(store), ['load']);
  const expectationFromLedger = expectation({
    parametersDigest: command.parametersDigest,
    reference: appliedChange.value.externalReference,
  });
  const retainedJson = JSON.stringify(retained);

  const result = readBookingProof({ store, expectation: expectationFromLedger, clock: FIXED_CLOCK });
  assertVocabulary(result);
  const proof = verified(result).proof;

  assert.equal(proof.companyId, PILOT_BOOKING.companyId);
  assert.equal(proof.bookingId, PILOT_BOOKING.bookingId);
  assert.equal(proof.operationKey, PILOT_BOOKING.operationKey);
  assert.equal(proof.serviceId, PILOT_BOOKING.serviceId);
  assert.deepEqual(proof.fromSlot, PILOT_BOOKING.fromSlot);
  assert.deepEqual(proof.toSlot, PILOT_BOOKING.toSlot);
  assert.deepEqual(proof.fee, { amountMinor: PILOT_BOOKING.feeMinor, currency: PILOT_BOOKING.currency });
  assert.equal(proof.reference, appliedChange.value.externalReference);
  assert.equal(proof.verifiedAppliedAt, operation.applied.appliedAt);
  assert.equal(proof.bookingRevision, 2);
  assert.equal(proof.observationStartsAt, RESOLVED_AT);

  // Re-reading the retained snapshot gives the same proof and leaves the ledger untouched.
  const again = verified(
    readBookingProof({ store: { load: ledgerStore.load }, expectation: expectationFromLedger, clock: FIXED_CLOCK }),
  ).proof;
  assert.equal(again.proofDigest, proof.proofDigest);
  assert.equal(JSON.stringify(ledgerStore.load()), retainedJson);
});

/* ------------------------------ unavailable ledger ---------------------------- */

test('held: an absent ledger proves nothing', () => {
  const result = run({ value: null });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.gates, ['missing_corroboration']);
  assert.deepEqual(result.reasons, ['incomplete_history']);
});

test('held: an unreadable ledger holds without exposing the failure', () => {
  const store: BookingProofStore = {
    load: () => {
      throw new Error('booking fixture store: the snapshot at /tmp/booking-fixture.json is not valid JSON');
    },
  };
  const result = run({ store });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['incomplete_history']);
  assert.equal(JSON.stringify(result).includes('/tmp'), false);
  assert.equal(JSON.stringify(result).includes('not valid JSON'), false);
});

test('held: a ledger of the wrong shape is unusable', () => {
  for (const value of [
    ledger({ extra: { version: 2 } }),
    { ...ledger(), operations: 'none' },
    { ...ledger(), bookings: {} },
    'a string',
  ]) {
    const result = run({ value });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['incomplete_history']);
  }
});

/* ------------------------------ the ledger entry ------------------------------ */

test('held: no operation record for this company and key', () => {
  for (const operations of [
    [],
    [entry({ record: operationRecord({ companyId: OTHER_COMPANY_ID }) })],
    [entry({ record: operationRecord({ operationKey: OTHER_OPERATION_KEY }) })],
  ]) {
    const result = run({ value: ledger({ operations }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.gates, ['missing_corroboration']);
    assert.deepEqual(result.reasons, ['incomplete_history']);
  }
});

test('held: the matching operation record is malformed', () => {
  for (const record of [
    operationRecord({ status: 'done' }),
    operationRecord({ parametersDigest: 'sha256:short' }),
    operationRecord({ companyId: COMPANY_ID, operationKey: OPERATION_KEY, bookingId: 42 }),
  ]) {
    const result = run({ value: ledger({ operations: [{ record, applied: applied() }] }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['incomplete_history']);
  }
});

test('held: two ledger entries claim the same operation key', () => {
  const result = run({ value: ledger({ operations: [entry(), entry()] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['contradictory_records']);
});

test('held: a second operation carries the same external reference', () => {
  const result = run({
    value: ledger({
      operations: [
        entry(),
        entry({
          record: operationRecord({ operationKey: OTHER_OPERATION_KEY }),
          applied: applied({ operationKey: OTHER_OPERATION_KEY }),
        }),
      ],
    }),
  });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['contradictory_records']);
});

test('no unit: refused and unresolved operations, including one that reports an effect', () => {
  const rejected = run({ value: ledger({ operations: [entry({ record: operationRecord({ status: 'rejected' }), applied: undefined })] }) });
  assertVocabulary(rejected);
  assert.equal(rejected.kind, 'no_unit');
  assert.deepEqual(rejected.gates, ['rejected_attempt']);
  assert.deepEqual(rejected.reasons, ['rejected_attempt']);

  const failed = run({ value: ledger({ operations: [entry({ record: operationRecord({ status: 'failed' }), applied: undefined })] }) });
  assertVocabulary(failed);
  assert.equal(failed.kind, 'no_unit');
  assert.deepEqual(failed.reasons, ['rejected_attempt']);

  for (const status of ['pending', 'in_flight', 'unknown']) {
    const unresolved = run({
      value: ledger({ operations: [entry({ record: operationRecord({ status }), applied: undefined })] }),
    });
    assertVocabulary(unresolved);
    assert.equal(unresolved.kind, 'no_unit');
    assert.deepEqual(unresolved.gates, ['unresolved_operation']);
    assert.deepEqual(unresolved.reasons, ['unresolved_operation']);
  }

  // An unresolved operation that nevertheless reports an applied change contradicts itself.
  const contradictory = run({ value: ledger({ operations: [entry({ record: operationRecord({ status: 'unknown' }) })] }) });
  assertVocabulary(contradictory);
  assert.equal(contradictory.kind, 'held');
  assert.deepEqual(contradictory.reasons, ['contradictory_records']);
});

test('held: a confirmed operation without the change it applied', () => {
  const result = run({ value: ledger({ operations: [entry({ applied: undefined })] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.gates, ['missing_corroboration']);
  assert.deepEqual(result.reasons, ['incomplete_history']);
});

test('held: a confirmed operation missing the fields the binding needs', () => {
  for (const record of [
    operationRecord({ parametersDigest: undefined }),
    operationRecord({ fee: undefined }),
    operationRecord({ externalReference: undefined }),
    operationRecord({ appliedAt: undefined }),
  ]) {
    const result = run({ value: ledger({ operations: [{ record, applied: applied() }] }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['incomplete_history']);
  }
});

test('held: the applied change contradicts its own operation record', () => {
  for (const change of [
    applied({ externalReference: 'BK-99001' }),
    applied({ appliedAt: '2026-03-04T03:00:00.000Z' }),
    applied({ fee: { amountMinor: 1500, currency: 'NZD' } }),
    applied({ bookingId: OTHER_BOOKING_ID }),
    applied({ operationKey: OTHER_OPERATION_KEY }),
  ]) {
    const result = run({ value: ledger({ operations: [{ record: operationRecord(), applied: change }] }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['contradictory_records']);
  }
});

test('held: a conflicting digest, booking or reference cannot bind the entry', () => {
  const controls: readonly { readonly name: string; readonly claim: Partial<BookingProofExpectation> }[] = [
    { name: 'parametersDigest', claim: { parametersDigest: OTHER_DIGEST } },
    { name: 'booking ID', claim: { bookingId: OTHER_BOOKING_ID } },
    { name: 'reference', claim: { reference: 'BK-99001' } },
  ];

  for (const control of controls) {
    const result = run({ claim: expectation(control.claim) });
    assertVocabulary(result);
    assert.equal(result.kind === 'verified', false, `${control.name} must not verify`);
    assert.equal(result.kind, 'held', control.name);
    assert.deepEqual(result.reasons, ['contradictory_records'], control.name);
  }
});

test('excluded: a bound entry whose effect is a different slot or fee than requested', () => {
  const controls: readonly { readonly name: string; readonly claim: Partial<BookingProofExpectation> }[] = [
    { name: 'target slot', claim: { targetSlot: { ...THIRD_SLOT } } },
    { name: 'fee', claim: { fee: { amountMinor: 2500, currency: CURRENCY } } },
    { name: 'currency', claim: { fee: { amountMinor: FEE_MINOR, currency: 'NZD' } } },
  ];

  for (const control of controls) {
    const result = run({ claim: expectation(control.claim) });
    assertVocabulary(result);
    assert.equal(result.kind, 'excluded', control.name);
    assert.deepEqual(result.gates, ['confirmed_bad_effect'], control.name);
    assert.deepEqual(result.reasons, ['confirmed_bad_effect'], control.name);
  }
});

test('held: a different slot or fee under an unbound entry stays a conflict', () => {
  // Without the same operation key, digest and booking the entry names another dispatch, so
  // even a differing slot or fee is no more than a conflict.
  for (const claim of [
    expectation({ targetSlot: { ...THIRD_SLOT }, parametersDigest: OTHER_DIGEST }),
    expectation({ targetSlot: { ...THIRD_SLOT }, reference: 'BK-99001' }),
    expectation({ fee: { amountMinor: 2500, currency: CURRENCY }, parametersDigest: OTHER_DIGEST }),
    expectation({ targetSlot: { ...THIRD_SLOT }, bookingId: OTHER_BOOKING_ID }),
  ]) {
    const result = run({ claim });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['contradictory_records']);
  }
});

test('held: effect or transition evidence dated after the read watermark', () => {
  const lateEffect = run({
    value: ledger({
      operations: [
        entry({
          record: operationRecord({ appliedAt: AFTER_READ_AT }),
          applied: applied({ appliedAt: AFTER_READ_AT }),
        }),
      ],
      bookings: [booking({ charges: [charge({ chargedAt: AFTER_READ_AT })] })],
    }),
  });
  assertVocabulary(lateEffect);
  assert.equal(lateEffect.kind, 'held');
  assert.deepEqual(lateEffect.gates, ['incomplete_history']);
  assert.deepEqual(lateEffect.reasons, ['incomplete_history']);

  const lateTransition = run({ claim: expectation({ resolvedTransitionAt: AFTER_READ_AT }) });
  assertVocabulary(lateTransition);
  assert.equal(lateTransition.kind, 'held');
  assert.deepEqual(lateTransition.gates, ['incomplete_history']);
  assert.deepEqual(lateTransition.reasons, ['incomplete_history']);

  // A sample exactly at the watermark is history, not the future.
  const atWatermark = run({
    value: ledger({
      operations: [
        entry({ record: operationRecord({ appliedAt: READ_AT }), applied: applied({ appliedAt: READ_AT }) }),
      ],
      bookings: [booking({ charges: [charge({ chargedAt: READ_AT })] })],
    }),
  });
  assertVocabulary(atWatermark);
  const proof = verified(atWatermark).proof;
  assert.equal(proof.verifiedAppliedAt, READ_AT);
  assert.equal(proof.observationStartsAt, READ_AT);
});

/* ---------------------------- current booking state --------------------------- */

test('held: no current booking row to corroborate the effect', () => {
  const result = run({ value: ledger({ bookings: [] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.gates, ['missing_corroboration']);
  assert.deepEqual(result.reasons, ['incomplete_history']);
});

test('held: two current rows for one booking', () => {
  const result = run({ value: ledger({ bookings: [booking(), booking()] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['contradictory_records']);
});

test('held: the current row for this booking is malformed', () => {
  const result = run({ value: ledger({ bookings: [booking({ status: 'archived' })] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['incomplete_history']);
});

test('excluded: a cancelled booking or a booking back on the original slot is a reversal', () => {
  const cancelled = run({ value: ledger({ bookings: [booking({ status: 'cancelled' })] }) });
  assertVocabulary(cancelled);
  assert.equal(cancelled.kind, 'excluded');
  assert.deepEqual(cancelled.gates, ['reversal']);
  assert.deepEqual(cancelled.reasons, ['reversed_effect']);

  const reverted = run({ value: ledger({ bookings: [booking({ slot: { ...FROM_SLOT } })] }) });
  assertVocabulary(reverted);
  assert.equal(reverted.kind, 'excluded');
  assert.deepEqual(reverted.reasons, ['reversed_effect']);
});

test('held: a later move to a third slot, a stale revision or a later revision', () => {
  for (const row of [
    booking({ slot: { ...THIRD_SLOT }, revision: 3 }),
    booking({ revision: 1 }),
    booking({ revision: 3 }),
  ]) {
    const result = run({ value: ledger({ bookings: [row] }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['contradictory_records']);
  }
});

test('held: the booking row names a different service', () => {
  const result = run({ value: ledger({ bookings: [booking({ serviceId: OTHER_SERVICE_ID })] }) });
  assertVocabulary(result);
  assert.equal(result.kind, 'held');
  assert.deepEqual(result.reasons, ['contradictory_records']);
});

/* ----------------------------------- the fee ---------------------------------- */

test('excluded: the operation key was charged twice', () => {
  const result = run({
    value: ledger({ bookings: [booking({ charges: [charge(), charge({ chargedAt: '2026-03-04T02:17:00.000Z' })] })] }),
  });
  assertVocabulary(result);
  assert.equal(result.kind, 'excluded');
  assert.deepEqual(result.gates, ['confirmed_bad_effect']);
  assert.deepEqual(result.reasons, ['confirmed_bad_effect']);
});

test('held: the charge for this operation key is missing or disagrees', () => {
  for (const charges of [
    [],
    [charge({ operationKey: OTHER_OPERATION_KEY })],
    [charge({ amountMinor: 2500 })],
    [charge({ currency: 'NZD' })],
    [charge({ chargedAt: '2026-03-04T09:00:00.000Z' })],
  ]) {
    const result = run({ value: ledger({ bookings: [booking({ charges })] }) });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['contradictory_records']);
  }
});

/* ------------------------------ unusable trusted ------------------------------ */

test('held: an unusable trusted expectation cannot ground a proof', () => {
  for (const claim of [
    { ...expectation(), parametersDigest: 'sha256:short' },
    { ...expectation(), reference: '' },
    { ...expectation(), targetSlot: { date: '2026-02-30', startTime: '10:00' } },
    { ...expectation(), resolvedTransitionAt: 'yesterday' },
  ]) {
    assert.equal(bookingProofExpectationSchema.safeParse(claim).success, false);
    const result = run({ claim: claim as BookingProofExpectation });
    assertVocabulary(result);
    assert.equal(result.kind, 'held');
    assert.deepEqual(result.reasons, ['incomplete_history']);
  }
});

/* --------------------------------- containment -------------------------------- */

test('containment: unrelated ledger content and paths stay out of the result', () => {
  const marker = 'leak-marker';
  const value = ledger({
    operations: [
      entry(),
      {
        record: operationRecord({
          companyId: OTHER_COMPANY_ID,
          operationKey: OTHER_OPERATION_KEY,
          externalReference: marker,
        }),
        applied: applied({ externalReference: marker }),
      },
    ],
    bookings: [
      booking(),
      {
        ...booking(),
        companyId: OTHER_COMPANY_ID,
        bookingId: OTHER_BOOKING_ID,
        charges: [charge({ chargedAt: marker })],
      },
    ],
    extra: { services: [{ name: marker }], quotes: [{ reason: marker }] },
  });

  // Another company's records and a malformed row elsewhere cannot disturb this proof.
  const positive = run({ value });
  assertVocabulary(positive);
  assert.equal(positive.kind, 'verified');
  assert.deepEqual(Object.keys(positive).sort(), ['gates', 'kind', 'proof', 'readAt', 'reasons']);

  const positiveJson = JSON.stringify(positive);
  for (const absent of [marker, 'services', 'quotes', 'record', 'charges', OTHER_COMPANY_ID]) {
    assert.equal(positiveJson.includes(absent), false, `the result must not carry ${absent}`);
  }

  const refusal = run({ value: null });
  assert.deepEqual(Object.keys(refusal).sort(), ['gates', 'kind', 'readAt', 'reasons']);
});

test('containment: only ledger records the adapter validates can make a proof', () => {
  // The authored records themselves are the provider's contract shapes.
  assert.equal(
    bookingOperationRecordSchema.safeParse(operationRecord()).success,
    true,
    'the authored operation record is a valid provider record',
  );
  assert.equal(
    bookingChangeAppliedSchema.safeParse(applied()).success,
    true,
    'the authored applied change is a valid provider record',
  );
  assert.equal(
    bookingOperationRecordSchema.safeParse(operationRecord({ status: 'done' })).success,
    false,
  );
  assert.equal(bookingChangeAppliedSchema.safeParse(applied({ bookingId: 'not-a-uuid' })).success, false);
});
