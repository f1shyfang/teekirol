import { z } from 'zod';

import {
  digestSchema,
  explanationSchema,
  moneySchema,
  operationKeySchema,
  operationStatusSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from '@teekirol/shared-types';
import type { Money } from '@teekirol/shared-types';

/**
 * Booking connector models.
 *
 * These schemas describe the provider-neutral booking domain the connector speaks, not
 * any particular vendor's payloads. Every document is strict, like the shared contracts
 * in `@teekirol/shared-types`, so an adapter cannot smuggle an extra field through.
 *
 * The change parameters are deliberately identical to the shared connector fixture
 * `fixtures/v1/valid/connector-request.execute-booking.json`: `parametersDigest` of that
 * fixture payload is `sha256:f31f3137…` and is the digest the customer's confirmation is
 * bound to. Adding a field here would change that digest and invalidate every recorded
 * confirmation, so freshness tokens live in `BookingChangeConditions` instead.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const CURRENCY = /^[A-Z]{3}$/;

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** A calendar day in the provider's local timezone, `YYYY-MM-DD`. */
export const isoDateSchema = z
  .string()
  .regex(ISO_DATE, 'date must be YYYY-MM-DD')
  .refine(isCalendarDate, 'date must be a real calendar day');

/** A 24-hour local start time, `HH:MM`. Durations come from the service record. */
export const localTimeSchema = z.string().regex(LOCAL_TIME, 'startTime must be HH:MM');

export const slotSchema = z.object({ date: isoDateSchema, startTime: localTimeSchema }).strict();

export type Slot = z.infer<typeof slotSchema>;

/** Sortable, timezone-free identity of one slot; used for capacity and equality checks. */
export function slotKey(slot: Slot): string {
  return `${slot.date}T${slot.startTime}`;
}

export function slotsEqual(left: Slot, right: Slot): boolean {
  return slotKey(left) === slotKey(right);
}

/** Human-readable slot used in error details, never as an identifier. */
export function describeSlot(slot: Slot): string {
  return `${slot.date} ${slot.startTime}`;
}

export const bookingStatusSchema = z.enum(['confirmed', 'cancelled', 'completed']);

export type BookingStatus = z.infer<typeof bookingStatusSchema>;

/**
 * The booking record the concierge reads before proposing a change.
 *
 * `revision` is the conditional-write token for this booking: a change is applied only
 * against the revision the caller observed. `changeFee` is the fee that applies to one
 * change *now*, which is why a quote has to be re-checked immediately before the write.
 */
export const bookingRecordSchema = z
  .object({
    companyId: uuidSchema,
    bookingId: uuidSchema,
    serviceId: uuidSchema,
    serviceName: shortTextSchema,
    status: bookingStatusSchema,
    slot: slotSchema,
    durationMinutes: z.number().int().min(5).max(1440),
    timezone: z.string().min(3).max(64),
    revision: z.number().int().min(1),
    changeFee: moneySchema,
  })
  .strict();

export type BookingRecord = z.infer<typeof bookingRecordSchema>;

export const availabilitySlotSchema = z
  .object({
    slot: slotSchema,
    available: z.boolean(),
    remainingCapacity: z.number().int().nonnegative(),
  })
  .strict();

export type AvailabilitySlot = z.infer<typeof availabilitySlotSchema>;

/**
 * Live availability for one service and date range.
 *
 * `revision` changes whenever any capacity in the range moves. A quote records the
 * revision it was computed from, so a caller can detect that the offer is stale.
 */
export const availabilitySnapshotSchema = z
  .object({
    companyId: uuidSchema,
    serviceId: uuidSchema,
    timezone: z.string().min(3).max(64),
    fromDate: isoDateSchema,
    toDate: isoDateSchema,
    revision: z.number().int().nonnegative(),
    slots: z.array(availabilitySlotSchema).max(1000),
  })
  .strict();

export type AvailabilitySnapshot = z.infer<typeof availabilitySnapshotSchema>;

/**
 * An offer to move a booking, priced in minor units of one currency.
 *
 * `available` reports whether the target slot can still be taken, `changeable` whether
 * the booking itself may be changed at all. A quote is not a reservation: the write binds
 * the revision and the fee again, so a quote that went stale is rejected instead of being
 * applied at a price the customer never confirmed.
 */
export const bookingChangeQuoteSchema = z
  .object({
    companyId: uuidSchema,
    bookingId: uuidSchema,
    quoteId: uuidSchema,
    serviceId: uuidSchema,
    fromSlot: slotSchema,
    toSlot: slotSchema,
    available: z.boolean(),
    changeable: z.boolean(),
    fee: moneySchema,
    bookingRevision: z.number().int().min(1),
    availabilityRevision: z.number().int().nonnegative(),
    issuedAt: timestampSchema,
    expiresAt: timestampSchema,
    reason: explanationSchema.optional(),
  })
  .strict()
  .refine((quote) => quote.changeable || quote.reason !== undefined, {
    message: 'an unchangeable quote must explain why',
    path: ['reason'],
  });

export type BookingChangeQuote = z.infer<typeof bookingChangeQuoteSchema>;

/**
 * The parameters a customer confirms, exactly as the shared booking fixture defines them.
 *
 * `feeMinor` plus `currency` are the price the customer agreed to. They are part of the
 * digest, so a changed price invalidates the confirmation rather than silently charging
 * the new amount.
 */
export const bookingChangeParametersSchema = z
  .object({
    bookingId: uuidSchema,
    serviceId: uuidSchema,
    fromSlot: slotSchema,
    toSlot: slotSchema,
    feeMinor: z.number().int().nonnegative(),
    currency: z.string().regex(CURRENCY),
  })
  .strict()
  .refine((parameters) => !slotsEqual(parameters.fromSlot, parameters.toSlot), {
    message: 'toSlot must differ from fromSlot',
    path: ['toSlot'],
  });

export type BookingChangeParameters = z.infer<typeof bookingChangeParametersSchema>;

/** The agreed fee as shared money. */
export function changeFeeOf(parameters: BookingChangeParameters): Money {
  return { amountMinor: parameters.feeMinor, currency: parameters.currency };
}

/**
 * Execution-time freshness guards for a change.
 *
 * These are not part of what the customer confirmed, so they are not hashed: they are the
 * equivalent of an `If-Match` header, sent alongside the confirmed parameters so the
 * provider can refuse a write whose quote went stale. A caller may supply none of them;
 * the provider still re-checks the fee and the slot atomically before writing.
 */
export const bookingChangeConditionsSchema = z
  .object({
    quoteId: uuidSchema.optional(),
    bookingRevision: z.number().int().min(1).optional(),
    availabilityRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

export type BookingChangeConditions = z.infer<typeof bookingChangeConditionsSchema>;

/** What the execution layer hands the connector: digest-bound parameters plus guards. */
export const bookingChangeRequestSchema = z
  .object({
    parameters: bookingChangeParametersSchema,
    parametersDigest: digestSchema,
    conditions: bookingChangeConditionsSchema.optional(),
  })
  .strict();

export type BookingChangeRequest = z.infer<typeof bookingChangeRequestSchema>;

/** The applied change as the backend reports it, with the reference the customer is told. */
export const bookingChangeAppliedSchema = z
  .object({
    bookingId: uuidSchema,
    serviceId: uuidSchema,
    fromSlot: slotSchema,
    toSlot: slotSchema,
    fee: moneySchema,
    bookingRevision: z.number().int().min(1),
    appliedAt: timestampSchema,
    operationKey: operationKeySchema,
    externalReference: z.string().min(1).max(200),
  })
  .strict();

export type BookingChangeApplied = z.infer<typeof bookingChangeAppliedSchema>;

/**
 * The provider's own record of one operation key, which is what makes a lookup possible
 * after a timeout or a process restart.
 */
export const bookingOperationRecordSchema = z
  .object({
    companyId: uuidSchema,
    operationKey: operationKeySchema,
    bookingId: uuidSchema,
    status: operationStatusSchema,
    externalReference: z.string().min(1).max(200).optional(),
    fee: moneySchema.optional(),
    parametersDigest: digestSchema.optional(),
    appliedAt: timestampSchema.optional(),
    failure: z
      .object({ code: shortTextSchema, detail: explanationSchema })
      .strict()
      .optional(),
  })
  .strict();

export type BookingOperationRecord = z.infer<typeof bookingOperationRecordSchema>;

/** Reads are discriminated by `kind`, which is the `payload.kind` of a read request. */
export const bookingReadRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('booking'), bookingId: uuidSchema }).strict(),
  z
    .object({
      kind: z.literal('availability'),
      serviceId: uuidSchema,
      fromDate: isoDateSchema,
      toDate: isoDateSchema,
    })
    .strict(),
  z.object({ kind: z.literal('quote'), bookingId: uuidSchema, toSlot: slotSchema }).strict(),
]);

export type BookingReadRequest = z.infer<typeof bookingReadRequestSchema>;

/** A successful read, tagged so a caller can narrow to the read it asked for. */
export type BookingReadData =
  | { readonly kind: 'booking'; readonly booking: BookingRecord }
  | { readonly kind: 'availability'; readonly availability: AvailabilitySnapshot }
  | { readonly kind: 'quote'; readonly quote: BookingChangeQuote };
