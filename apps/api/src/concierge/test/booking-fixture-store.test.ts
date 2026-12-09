import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PILOT_BOOKING,
  pilotChangeParameters,
  pilotParametersDigest,
} from '@teekirol/integrations';
import type { BookingConnector } from '@teekirol/integrations';
import type { ConnectorContext } from '@teekirol/shared-types';

import {
  BOOKING_FIXTURE_FILE_ENV,
  DEFAULT_BOOKING_FIXTURE_FILE,
  createConciergeBooking,
  resolveBookingFixtureFile,
} from '../booking.js';
import {
  createLocalBookingFixtureStore,
  InvalidBookingFixtureSnapshotError,
} from '../booking-fixture-store.js';

/**
 * The local ledger is only worth having if a restarted process can still answer "did that
 * write land?" with no secrets, no database and no network. These tests exercise exactly
 * that: a fresh instance reading the same file must find the confirmed operation, the same
 * provider reference and one charge, and must refuse to start from a damaged snapshot.
 */

const FIXED_NOW = '2026-03-04T02:16:00.000Z';

function fixedClock(): Date {
  return new Date(FIXED_NOW);
}

type PilotContext = ConnectorContext & { readonly operationKey: string };

function pilotContext(): PilotContext {
  return {
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    correlationId: 'case-6b6a5f4e-api-1',
    operationKey: PILOT_BOOKING.operationKey,
  };
}

function temporaryFixtureFile(): { filePath: string; remove: () => void } {
  const directory = mkdtempSync(join(tmpdir(), 'teekirol-booking-fixture-'));
  return {
    filePath: join(directory, 'booking-fixture.json'),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** Quote and then confirm the pilot change, as the conversation and execution layers will. */
async function confirmPilotChange(connector: BookingConnector) {
  const quoteRead = await connector.read(
    { kind: 'quote', bookingId: PILOT_BOOKING.bookingId, toSlot: PILOT_BOOKING.toSlot },
    pilotContext(),
  );
  if (quoteRead.status !== 'ok' || quoteRead.data.kind !== 'quote') {
    throw new Error(`the fixture did not quote the pilot change: ${JSON.stringify(quoteRead)}`);
  }
  const quote = quoteRead.data.quote;

  return connector.execute(
    {
      parameters: pilotChangeParameters(),
      parametersDigest: pilotParametersDigest(),
      conditions: { quoteId: quote.quoteId, bookingRevision: quote.bookingRevision },
    },
    pilotContext(),
  );
}

test('a store with no file is an empty ledger, not an error', () => {
  const fixture = temporaryFixtureFile();
  try {
    const store = createLocalBookingFixtureStore({ filePath: fixture.filePath });
    assert.equal(store.load(), null);
    assert.equal(existsSync(fixture.filePath), false);
  } finally {
    fixture.remove();
  }
});

test('a confirmed change is still confirmed after a restart, with one charge', async () => {
  const fixture = temporaryFixtureFile();
  try {
    const before = createConciergeBooking({ fixtureFile: fixture.filePath, clock: fixedClock });
    const applied = await confirmPilotChange(before.connector);
    if (applied.status !== 'confirmed') {
      throw new Error(`the fixture refused the pilot change: ${JSON.stringify(applied)}`);
    }
    assert.equal(existsSync(fixture.filePath), true);
    assert.equal(existsSync(`${fixture.filePath}.tmp`), false);

    const after = createConciergeBooking({ fixtureFile: fixture.filePath, clock: fixedClock });
    const lookup = await after.connector.lookupByOperationKey(
      PILOT_BOOKING.operationKey,
      pilotContext(),
    );
    if (lookup.status !== 'found') {
      throw new Error(`the operation ledger did not survive the restart: ${JSON.stringify(lookup)}`);
    }
    assert.equal(lookup.lookup.status, 'confirmed');
    assert.equal(lookup.lookup.externalReference, applied.externalReference);

    const replayed = await confirmPilotChange(after.connector);
    if (replayed.status !== 'confirmed') {
      throw new Error(`the replay did not confirm the recorded change: ${JSON.stringify(replayed)}`);
    }
    assert.equal(replayed.externalReference, applied.externalReference);

    const inspection = await after.provider.inspectBooking({
      companyId: PILOT_BOOKING.companyId,
      bookingId: PILOT_BOOKING.bookingId,
    });
    assert.equal(inspection?.charges.length, 1);
  } finally {
    fixture.remove();
  }
});

test('a write lost to a timeout is resolvable after a restart, without a second fee', async () => {
  const fixture = temporaryFixtureFile();
  try {
    const before = createConciergeBooking({ fixtureFile: fixture.filePath, clock: fixedClock });
    before.provider.failNextApply({ kind: 'ambiguous_after_apply', reason: 'timeout' });

    const unknown = await confirmPilotChange(before.connector);
    assert.equal(unknown.status, 'unknown');

    const after = createConciergeBooking({ fixtureFile: fixture.filePath, clock: fixedClock });
    const lookup = await after.connector.lookupByOperationKey(
      PILOT_BOOKING.operationKey,
      pilotContext(),
    );
    if (lookup.status !== 'found') {
      throw new Error(`the ambiguous outcome was lost across the restart: ${JSON.stringify(lookup)}`);
    }
    assert.equal(lookup.lookup.status, 'confirmed');

    const inspection = await after.provider.inspectBooking({
      companyId: PILOT_BOOKING.companyId,
      bookingId: PILOT_BOOKING.bookingId,
    });
    assert.equal(inspection?.charges.length, 1);
    assert.equal(inspection?.operations.length, 1);
  } finally {
    fixture.remove();
  }
});

test('a damaged snapshot fails closed instead of starting from an empty ledger', () => {
  const fixture = temporaryFixtureFile();
  try {
    writeFileSync(fixture.filePath, '{"version":1,"services":[]}\n', 'utf8');
    const store = createLocalBookingFixtureStore({ filePath: fixture.filePath });
    assert.throws(() => store.load(), InvalidBookingFixtureSnapshotError);
    assert.throws(
      () => createConciergeBooking({ fixtureFile: fixture.filePath, clock: fixedClock }),
      InvalidBookingFixtureSnapshotError,
    );

    writeFileSync(fixture.filePath, 'not json at all\n', 'utf8');
    assert.throws(() => store.load(), InvalidBookingFixtureSnapshotError);
  } finally {
    fixture.remove();
  }
});

test('the development fixture path comes from the environment, with a local default', () => {
  assert.equal(resolveBookingFixtureFile({}), DEFAULT_BOOKING_FIXTURE_FILE);
  assert.equal(DEFAULT_BOOKING_FIXTURE_FILE, join('.concierge', 'booking-fixture.json'));
  assert.equal(
    resolveBookingFixtureFile({ [BOOKING_FIXTURE_FILE_ENV]: '   ' }),
    DEFAULT_BOOKING_FIXTURE_FILE,
  );
  assert.equal(
    resolveBookingFixtureFile({ [BOOKING_FIXTURE_FILE_ENV]: '/var/tmp/booking.json' }),
    '/var/tmp/booking.json',
  );
});
