/**
 * The booking-fixture simulator as an independent oracle.
 *
 * Only the supported booking fixture process creates a synthetic booking effect, through the
 * chat form the pilot drives. This module never writes one: it reads the ledger that process
 * left behind and digests it, so the rehearsal can show that the analytics pass changed
 * nothing in the backend — no fee, charge, slot or operation.
 *
 * Point `COACH_SIMULATOR_LEDGER` at a ledger file, or at a `CONCIERGE_FIXTURE_DIR` that holds
 * `booking-fixture.json`, produced by `pnpm test:pilot` (with the fixture directory retained).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function ledgerPath(configured) {
  if (configured === undefined || configured === '') return null;
  if (existsSync(configured) && statSync(configured).isDirectory()) {
    const candidate = join(configured, 'booking-fixture.json');
    return existsSync(candidate) ? candidate : null;
  }
  return existsSync(configured) ? configured : null;
}

/** A stable digest over the parts of the simulator that a support action would change. */
export function simulatorDigest(path) {
  const file = ledgerPath(path);
  if (file === null) return null;
  const ledger = JSON.parse(readFileSync(file, 'utf8'));
  const bookings = ledger.bookings ?? [];
  const slots = ledger.slots ?? [];
  const operations = ledger.operations ?? [];
  const charges = bookings.flatMap((booking) => booking.charges ?? []);
  const material = {
    bookings: bookings.map((booking) => ({
      id: booking.bookingId ?? booking.id ?? null,
      status: booking.status ?? null,
      slot: booking.slot ?? null,
    })),
    slots: slots.map((row) => ({ slot: row.slot ?? null, taken: row.taken ?? null, capacity: row.capacity ?? null })),
    operations: operations.map((entry) => ({
      key: entry.record?.operationKey ?? null,
      status: entry.record?.status ?? null,
      reference: entry.record?.externalReference ?? null,
      digest: entry.record?.parametersDigest ?? null,
    })),
    charges: charges.map((charge) => ({
      operationKey: charge.operationKey ?? null,
      amountMinor: charge.amountMinor ?? null,
      currency: charge.currency ?? null,
    })),
  };
  return {
    file,
    digest: `sha256:${createHash('sha256').update(JSON.stringify(material)).digest('hex')}`,
    counts: {
      bookings: material.bookings.length,
      slots: material.slots.length,
      operations: material.operations.length,
      charges: material.charges.length,
    },
  };
}
