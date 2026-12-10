import {
  bookingChangeAppliedSchema,
  bookingOperationRecordSchema,
  bookingStatusSchema,
  slotSchema,
  slotsEqual,
} from '@teekirol/integrations';
import type { BookingChangeApplied, BookingFixtureStore, BookingOperationRecord, Slot } from '@teekirol/integrations';
import {
  digestSchema,
  moneySchema,
  operationKeySchema,
  parametersDigest,
  timestampSchema,
  uuidSchema,
} from '@teekirol/shared-types';
import type { AnalyticsReasonCode, Money, ShadowGate } from '@teekirol/shared-types';
import { z } from 'zod';

/**
 * Read-only booking simulator evidence for outcome-based billing eligibility (phase 4).
 *
 * A shadow entitlement needs one independently corroborated business effect: a booking
 * change that the simulator itself recorded, that a successful operation record reports,
 * and that the booking's current state still shows. This module answers exactly that
 * question and nothing else. It reads the fixture ledger, binds its two records of the
 * write to each other and to the trusted facts the evaluator already holds, and returns a
 * small tagged result.
 *
 * What it is not:
 *
 * - **Not a decision.** `verified` means the effect gate is proven for these facts. It is
 *   not an eligible unit: escalation, authority, disputes, observation deadlines and
 *   outstanding merchant sends stay with the eligibility evaluator. Nothing here can
 *   produce a positive shadow decision on its own.
 * - **Not a writer.** The adapter takes `Pick<BookingFixtureStore, 'load'>`, so it cannot
 *   save, cannot charge, and cannot reach a connector, transport, reconciliation or billing
 *   client. It opens no file and knows no path: the caller supplies the load capability.
 * - **Not a reporter.** It returns fixed reason/gate codes and the identifiers the caller
 *   already holds. No store content, transcript text or error message is passed through,
 *   and a refusal never carries the underlying failure.
 *
 * Every check fails closed. A record that is missing, malformed, unreadable, unresolved or
 * inconsistent yields `held`, `excluded` or `no_unit` with the shared vocabulary of
 * `@teekirol/shared-types`, and only a complete, self-consistent binding yields `verified`.
 *
 * ## What is compared
 *
 * The trusted expectation carries the company, operation key, confirmed `parametersDigest`,
 * booking ID, target slot, quoted fee/currency and reference. The ledger must agree on all
 * of them, and its own two records must agree with each other. Whether a disagreement holds
 * or excludes is settled below:
 *
 * - `record` — the provider's operation ledger entry: `status`, `bookingId`,
 *   `parametersDigest`, `externalReference`, `fee` and `appliedAt`.
 * - `applied` — the change the simulator actually made: `bookingId`, `serviceId`,
 *   `fromSlot`, `toSlot`, `fee`, `bookingRevision`, `appliedAt`, `operationKey` and
 *   `externalReference`.
 * - the current booking row — `slot`, `status`, `revision`, `serviceId` and its `charges`,
 *   which is where the fee is booked and where a reversal shows up. The charge for this
 *   operation key must appear once on this company's row for this booking.
 *
 * A confirmed change must appear once in the ledger and once in the charges; a second
 * charge for the same operation key is a duplicate fee and disqualifies the effect. The
 * fee is bound by company, booking and operation key with the exact amount and currency,
 * and it must not be booked after the change it pays for: the provider samples its clock
 * once per field, so `chargedAt` and `appliedAt` are different instants for one normal
 * write and are compared in causal order, never for equality.
 *
 * A bound entry whose own effect records a different slot or fee is the provider
 * confirming an effect other than the one requested, so it is excluded. A conflicting
 * reference, booking or digest leaves the entry unbound, and missing evidence leaves it
 * incomplete; both are held.
 */

/**
 * The only capability analytics holds over the fixture ledger: read the last snapshot.
 *
 * `save` is deliberately absent, so this module cannot append an operation, a charge or a
 * booking revision even by mistake.
 */
export type BookingProofStore = Pick<BookingFixtureStore, 'load'>;

/**
 * The authenticated facts the evaluator already holds for one dispatch.
 *
 * These come from the trusted store (the persisted operation and its confirmation), not
 * from the simulator. `resolvedTransitionAt` is the matching resolved transition of the
 * case and operation; the clock starts at the later of it and the verified applied time.
 */
export const bookingProofExpectationSchema = z
  .object({
    companyId: uuidSchema,
    operationKey: operationKeySchema,
    parametersDigest: digestSchema,
    bookingId: uuidSchema,
    /** The slot the customer confirmed and the change was dispatched for. */
    targetSlot: slotSchema,
    /** The quoted fee and its currency, exactly as confirmed. */
    fee: moneySchema,
    /** The external reference the operation and the customer's reply both name. */
    reference: z.string().min(1).max(200),
    /** When the case and operation resolved, from the trusted transition record. */
    resolvedTransitionAt: timestampSchema,
  })
  .strict();

export type BookingProofExpectation = z.infer<typeof bookingProofExpectationSchema>;

/**
 * The proof a positive gate may cite.
 *
 * `proofDigest` covers only bound ledger facts, so re-reading the same snapshot yields the
 * same digest and any change to the evidence yields a different one. `bookingRevision` is
 * the revision the applied change wrote, which is the stable revision of the resource that
 * carries the effect.
 */
export interface BookingProof {
  readonly companyId: string;
  readonly operationKey: string;
  readonly parametersDigest: string;
  readonly bookingId: string;
  readonly serviceId: string;
  readonly fromSlot: Slot;
  readonly toSlot: Slot;
  readonly fee: Money;
  readonly reference: string;
  /** The simulator's own record of when it applied the change. */
  readonly verifiedAppliedAt: string;
  /** Later of `verifiedAppliedAt` and the matching resolved transition. */
  readonly observationStartsAt: string;
  readonly bookingRevision: number;
  readonly proofDigest: string;
}

/** Verified: the effect and its current state agree with the trusted facts. */
export interface BookingProofVerified {
  readonly kind: 'verified';
  /** When the ledger was read, from the injected UTC clock. */
  readonly readAt: string;
  readonly gates: readonly ShadowGate[];
  readonly reasons: readonly AnalyticsReasonCode[];
  readonly proof: BookingProof;
}

/**
 * Held, excluded or no unit: the proof is absent, unusable or contradicted.
 *
 * `gates` names the decision-table gate this outcome settles and `reasons` carries the
 * shared code for it. `missing_corroboration` is a gate, not a hold reason, so an absent
 * ledger record reports the gate with `incomplete_history`. A refusal is never
 * retroactively positive: a later completed ledger needs a fresh read.
 */
export interface BookingProofRefused {
  readonly kind: 'held' | 'excluded' | 'no_unit';
  readonly readAt: string;
  readonly gates: readonly ShadowGate[];
  readonly reasons: readonly AnalyticsReasonCode[];
}

export type BookingProofResult = BookingProofVerified | BookingProofRefused;

export interface BookingProofInput {
  readonly store: BookingProofStore;
  readonly expectation: BookingProofExpectation;
  /** Injected UTC clock, as everywhere else in the slice. */
  readonly clock?: () => Date;
}

/** The persisted snapshot, checked only as far as this adapter depends on it. */
const ledgerShapeSchema = z.object({
  version: z.literal(1),
  operations: z.array(z.unknown()),
  bookings: z.array(z.unknown()),
});

/** One ledger entry: the provider's operation record plus the change it applied. */
const operationEntrySchema = z.object({
  record: bookingOperationRecordSchema,
  applied: bookingChangeAppliedSchema.optional(),
});

/** One booked fee on a booking row; the fixture appends exactly one per applied change. */
const chargeSchema = z
  .object({
    operationKey: operationKeySchema,
    amountMinor: z.number().int().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    chargedAt: timestampSchema,
  })
  .strict();

/** The current state of a booking, as the simulator holds it. */
const bookingRowSchema = z
  .object({
    companyId: uuidSchema,
    bookingId: uuidSchema,
    serviceId: uuidSchema,
    slot: slotSchema,
    status: bookingStatusSchema,
    revision: z.number().int().min(1),
    charges: z.array(chargeSchema),
  })
  .strict();

type OperationEntry = { record: BookingOperationRecord; applied?: BookingChangeApplied };
type BookingRow = z.infer<typeof bookingRowSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function moneyEqual(left: Money, right: Money): boolean {
  return left.amountMinor === right.amountMinor && left.currency === right.currency;
}

function refuse(
  kind: BookingProofRefused['kind'],
  gate: ShadowGate,
  reason: AnalyticsReasonCode,
  readAt: string,
): BookingProofRefused {
  return { kind, readAt, gates: [gate], reasons: [reason] };
}

/** True when a raw entry names this company and operation key, valid or not. */
function entryTargetsKey(raw: unknown, companyId: string, operationKey: string): boolean {
  if (!isRecord(raw)) return false;
  const record = raw['record'];
  if (!isRecord(record)) return false;
  return record['companyId'] === companyId && record['operationKey'] === operationKey;
}

/** True when a raw booking row names this company and booking, valid or not. */
function rowTargetsBooking(raw: unknown, companyId: string, bookingId: string): boolean {
  return isRecord(raw) && raw['companyId'] === companyId && raw['bookingId'] === bookingId;
}

function laterOf(left: string, right: string): string {
  const leftAt = Date.parse(left);
  const rightAt = Date.parse(right);
  return new Date(Math.max(leftAt, rightAt)).toISOString();
}

/**
 * Read the simulator's evidence for one dispatch and bind it to the trusted facts.
 *
 * The result is deterministic for a given snapshot, expectation and clock: the same
 * evidence produces the same kind, gates and proof digest.
 */
export function readBookingProof(input: BookingProofInput): BookingProofResult {
  const clock = input.clock ?? (() => new Date());
  const readAt = clock().toISOString();

  const expected = bookingProofExpectationSchema.safeParse(input.expectation);
  if (!expected.success) {
    // The trusted record itself is unusable, so nothing can be proven from it.
    return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  }
  const claim = expected.data;

  let loaded: unknown;
  try {
    loaded = input.store.load();
  } catch {
    // An unreadable ledger holds; the failure text is not passed on.
    return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  }
  if (loaded === null || loaded === undefined) {
    return refuse('held', 'missing_corroboration', 'incomplete_history', readAt);
  }

  const ledger = ledgerShapeSchema.safeParse(loaded);
  if (!ledger.success) {
    return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  }

  /* --------------------------- the operation ledger -------------------------- */

  const entries: OperationEntry[] = [];
  let duplicateReference = false;
  let malformedEntry = false;

  for (const raw of ledger.data.operations) {
    const parsed = operationEntrySchema.safeParse(raw);
    if (!parsed.success) {
      if (entryTargetsKey(raw, claim.companyId, claim.operationKey)) malformedEntry = true;
      continue;
    }
    const entry = parsed.data;
    if (entry.record.companyId !== claim.companyId) continue;
    if (entry.record.operationKey === claim.operationKey) {
      entries.push(entry);
      continue;
    }
    // A second ledger entry naming the same reference is a duplicate record of one effect.
    if (
      entry.record.externalReference === claim.reference ||
      entry.applied?.externalReference === claim.reference
    ) {
      duplicateReference = true;
    }
  }

  if (malformedEntry) return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  if (entries.length === 0) return refuse('held', 'missing_corroboration', 'incomplete_history', readAt);
  if (entries.length > 1) return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  if (duplicateReference) return refuse('held', 'contradictory_records', 'contradictory_records', readAt);

  const entry = entries[0] as OperationEntry;
  const record = entry.record;
  const applied = entry.applied;

  const unresolved =
    record.status === 'pending' || record.status === 'in_flight' || record.status === 'unknown';
  if (applied !== undefined && (unresolved || record.status === 'rejected' || record.status === 'failed')) {
    // A refused or unresolved operation that nevertheless reports an effect is contradictory.
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }
  if (record.status === 'rejected' || record.status === 'failed') {
    return refuse('no_unit', 'rejected_attempt', 'rejected_attempt', readAt);
  }
  if (record.status !== 'confirmed') {
    return refuse('no_unit', 'unresolved_operation', 'unresolved_operation', readAt);
  }
  if (applied === undefined) {
    // A success the simulator has no applied change for cannot corroborate an effect.
    return refuse('held', 'missing_corroboration', 'incomplete_history', readAt);
  }
  if (
    record.parametersDigest === undefined ||
    record.fee === undefined ||
    record.externalReference === undefined ||
    record.appliedAt === undefined
  ) {
    return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  }

  /* ------------------------ trusted facts vs the ledger ---------------------- */

  const agreesWithItself =
    applied.bookingId === record.bookingId &&
    applied.operationKey === record.operationKey &&
    applied.externalReference === record.externalReference &&
    applied.appliedAt === record.appliedAt &&
    moneyEqual(applied.fee, record.fee);
  if (!agreesWithItself) {
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }

  // Evidence dated after the watermark has not happened as of this read, so it is neither
  // trusted nor excluded: it is held until a later read can see it as history.
  const watermark = Date.parse(readAt);
  const futureDated =
    Date.parse(applied.appliedAt) > watermark || Date.parse(claim.resolvedTransitionAt) > watermark;
  if (futureDated) {
    return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  }

  // One booking under the same authoritative operation key and digest is the dispatch the
  // customer confirmed. A reference, booking or digest that disagrees leaves the record
  // unbound, and an unbound record concludes nothing about the effect.
  const boundToClaim =
    record.parametersDigest === claim.parametersDigest &&
    record.bookingId === claim.bookingId &&
    record.externalReference === claim.reference;
  if (!boundToClaim) {
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }

  // Bound and internally agreeing, so a different requested slot or fee is the provider's
  // own record of an effect other than the one that was confirmed and charged for.
  if (!slotsEqual(applied.toSlot, claim.targetSlot) || !moneyEqual(record.fee, claim.fee)) {
    return refuse('excluded', 'confirmed_bad_effect', 'confirmed_bad_effect', readAt);
  }

  /* --------------------------- current booking state ------------------------- */

  const rows: BookingRow[] = [];
  let malformedRow = false;

  for (const raw of ledger.data.bookings) {
    const parsed = bookingRowSchema.safeParse(raw);
    if (!parsed.success) {
      if (rowTargetsBooking(raw, claim.companyId, claim.bookingId)) malformedRow = true;
      continue;
    }
    if (parsed.data.companyId === claim.companyId && parsed.data.bookingId === claim.bookingId) {
      rows.push(parsed.data);
    }
  }

  if (malformedRow) return refuse('held', 'incomplete_history', 'incomplete_history', readAt);
  if (rows.length === 0) return refuse('held', 'missing_corroboration', 'incomplete_history', readAt);
  if (rows.length > 1) return refuse('held', 'contradictory_records', 'contradictory_records', readAt);

  const row = rows[0] as BookingRow;

  if (row.serviceId !== applied.serviceId) {
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }
  if (row.status === 'cancelled' || slotsEqual(row.slot, applied.fromSlot)) {
    // The change was undone, or the booking is back where it started.
    return refuse('excluded', 'reversal', 'reversed_effect', readAt);
  }
  if (!slotsEqual(row.slot, applied.toSlot)) {
    // A third slot means later evidence; this proof no longer describes the current state.
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }
  if (row.revision !== applied.bookingRevision) {
    // Any later write to the booking invalidates the applied revision this proof cites.
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }

  /* -------------------------------- the fee --------------------------------- */

  const charges = row.charges.filter((charge) => charge.operationKey === claim.operationKey);
  if (charges.length === 0) {
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }
  if (charges.length > 1) {
    // One operation key charged twice is a confirmed duplicate business effect.
    return refuse('excluded', 'confirmed_bad_effect', 'confirmed_bad_effect', readAt);
  }

  const charge = charges[0] as BookingRow['charges'][number];
  if (charge.amountMinor !== claim.fee.amountMinor || charge.currency !== claim.fee.currency) {
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }
  if (Date.parse(charge.chargedAt) > Date.parse(applied.appliedAt)) {
    // A fee booked after the change it pays for is out of the provider's own order.
    return refuse('held', 'contradictory_records', 'contradictory_records', readAt);
  }

  /* -------------------------------- verified -------------------------------- */

  const verifiedAppliedAt = applied.appliedAt;
  const proofDigest = parametersDigest({
    companyId: claim.companyId,
    operationKey: claim.operationKey,
    parametersDigest: claim.parametersDigest,
    bookingId: claim.bookingId,
    serviceId: applied.serviceId,
    fromSlot: { date: applied.fromSlot.date, startTime: applied.fromSlot.startTime },
    toSlot: { date: applied.toSlot.date, startTime: applied.toSlot.startTime },
    fee: { amountMinor: charge.amountMinor, currency: charge.currency },
    reference: claim.reference,
    verifiedAppliedAt,
    bookingRevision: applied.bookingRevision,
    chargedAt: charge.chargedAt,
  });

  return {
    kind: 'verified',
    readAt,
    gates: ['matching_effect'],
    reasons: ['verified_booking_change'],
    proof: {
      companyId: claim.companyId,
      operationKey: claim.operationKey,
      parametersDigest: claim.parametersDigest,
      bookingId: claim.bookingId,
      serviceId: applied.serviceId,
      fromSlot: { date: applied.fromSlot.date, startTime: applied.fromSlot.startTime },
      toSlot: { date: applied.toSlot.date, startTime: applied.toSlot.startTime },
      fee: { amountMinor: charge.amountMinor, currency: charge.currency },
      reference: claim.reference,
      verifiedAppliedAt,
      observationStartsAt: laterOf(verifiedAppliedAt, claim.resolvedTransitionAt),
      bookingRevision: applied.bookingRevision,
      proofDigest,
    },
  };
}
