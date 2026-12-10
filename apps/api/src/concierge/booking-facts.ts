import { slotsEqual, type BookingChangeQuote, type BookingConnector } from '@teekirol/integrations';
import type { AuthoritativeQuote, ConnectorContext } from '@teekirol/shared-types';

/**
 * Map a scoped booking read onto the AI service's `LiveBookingFacts`.
 *
 * Every figure the concierge offers comes from a read taken for this turn: the booking
 * record, the live availability and one quote per slot. A slot that cannot be quoted is not
 * offered, so the concierge never shows a time it could not move the booking to. The caller
 * has already checked the customer's authority for this exact booking before calling.
 *
 * The read returns two different things on purpose:
 *
 * - `facts`, a bounded projection the model may see: slots, fees and flags;
 * - `quotes`, the provider's own quote documents, server-only. They carry the real quote id,
 *   the current slot, both provider revisions, the issue and expiry instants and the exact fee.
 *   None of that is reconstructed anywhere: a quote the provider did not issue cannot be bound
 *   to a proposal, and a revision nobody read cannot be recorded as the one that was checked.
 */

export interface LiveBookingFacts {
  readonly readAt: string;
  readonly sourceRecord: string;
  readonly booking: {
    readonly bookingId: string;
    readonly serviceId: string;
    readonly serviceName: string;
    readonly currentSlot: { readonly date: string; readonly startTime: string };
    readonly reference?: string;
  };
  /**
   * The safe projection of a quoted slot. The provider's quote id is deliberately absent: it
   * is an internal reference the model has no use for, and the authoritative document stays in
   * `BookingFactsRead.quotes`.
   */
  readonly availability: readonly {
    readonly slot: { readonly date: string; readonly startTime: string };
    readonly feeMinor: number;
    readonly priceDifferenceMinor: number;
    readonly currency: string;
    readonly available: boolean;
  }[];
  readonly policyVersion?: string;
}

export type BookingFactsOutcome =
  | {
      readonly kind: 'read';
      /** What the model may see. */
      readonly facts: LiveBookingFacts;
      /** The provider's own quote per offered slot. Server-only; never sent to the model. */
      readonly quotes: readonly BookingChangeQuote[];
    }
  | { readonly kind: 'not_found'; readonly detail: string }
  | { readonly kind: 'unavailable'; readonly code: string; readonly detail: string };

export interface BookingFactsRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly bookingId: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly correlationId: string;
  readonly policyVersion?: string;
}

function addDays(date: string, days: number): string {
  const parsed = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return date;
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10);
}

export async function readBookingFacts(
  connector: BookingConnector,
  request: BookingFactsRequest,
): Promise<BookingFactsOutcome> {
  const context: ConnectorContext = {
    companyId: request.companyId,
    caseId: request.caseId,
    correlationId: request.correlationId,
  };

  const bookingRead = await connector.read({ kind: 'booking', bookingId: request.bookingId }, context);
  if (bookingRead.status !== 'ok') {
    return {
      kind: bookingRead.status === 'failed' ? 'unavailable' : 'not_found',
      code: bookingRead.error.code,
      detail: bookingRead.error.detail,
    } as BookingFactsOutcome;
  }
  if (bookingRead.data.kind !== 'booking') {
    return { kind: 'not_found', detail: 'the connector returned the wrong read' };
  }
  const booking = bookingRead.data.booking;

  const availabilityRead = await connector.read(
    {
      kind: 'availability',
      serviceId: booking.serviceId,
      fromDate: request.fromDate,
      toDate: request.toDate,
    },
    context,
  );
  if (availabilityRead.status !== 'ok') {
    return { kind: 'unavailable', code: availabilityRead.error.code, detail: availabilityRead.error.detail };
  }
  if (availabilityRead.data.kind !== 'availability') {
    return { kind: 'not_found', detail: 'the connector returned the wrong availability read' };
  }

  const offers: LiveBookingFacts['availability'][number][] = [];
  const quotes: BookingChangeQuote[] = [];
  for (const candidate of availabilityRead.data.availability.slots) {
    if (!candidate.available || candidate.remainingCapacity < 1) continue;
    if (slotsEqual(candidate.slot, booking.slot)) continue;
    const quoteRead = await connector.read(
      { kind: 'quote', bookingId: booking.bookingId, toSlot: candidate.slot },
      context,
    );
    if (quoteRead.status !== 'ok' || quoteRead.data.kind !== 'quote') continue;
    const quote = quoteRead.data.quote;
    if (!quote.available || !quote.changeable) continue;
    // A quote for another company, another booking or a different starting slot is not about
    // this booking, so it is not offered and cannot become authoritative.
    if (quote.companyId !== booking.companyId || quote.bookingId !== booking.bookingId) continue;
    if (!slotsEqual(quote.fromSlot, booking.slot)) continue;
    offers.push({
      slot: quote.toSlot,
      feeMinor: quote.fee.amountMinor,
      priceDifferenceMinor: Math.max(
        0,
        quote.fee.amountMinor - booking.changeFee.amountMinor,
      ),
      currency: quote.fee.currency,
      available: true,
    });
    quotes.push(quote);
  }

  return {
    kind: 'read',
    facts: {
      readAt: new Date().toISOString(),
      sourceRecord: `${connector.connectorId}.bookings`,
      booking: {
        bookingId: booking.bookingId,
        serviceId: booking.serviceId,
        serviceName: booking.serviceName,
        currentSlot: booking.slot,
        ...(booking.bookingId
          ? { reference: `BK-${booking.bookingId.slice(-6).toUpperCase()}` }
          : {}),
      },
      availability: offers,
      ...(request.policyVersion === undefined ? {} : { policyVersion: request.policyVersion }),
    },
    quotes,
  };
}

/**
 * What a quote must agree with before it can be called authoritative.
 *
 * Every field is taken from something already read or confirmed: the booking as the provider
 * currently reports it and the parameters the customer confirmed. Nothing here is defaulted, so
 * a quote that does not match exactly is refused rather than rounded into place.
 */
export interface QuoteExpectation {
  readonly companyId: string;
  readonly bookingId: string;
  readonly serviceId: string | undefined;
  readonly currentSlot: { readonly date: string; readonly startTime: string };
  readonly fromSlot: { readonly date: string; readonly startTime: string };
  readonly toSlot: { readonly date: string; readonly startTime: string };
  readonly feeMinor: number;
  readonly currency: string;
  readonly now: string;
}

/**
 * The provider's quote as the platform gate expects it, or `null` when it does not match.
 *
 * All but the quote's own fields come from the caller, so an unchanged quote id is not required
 * and a fabricated one is impossible: the id, both revisions, the issue instant and the expiry
 * are the provider's.
 */
export function authoritativeQuoteFrom(
  quote: BookingChangeQuote,
  expectation: QuoteExpectation,
): AuthoritativeQuote | null {
  if (quote.companyId !== expectation.companyId) return null;
  if (quote.bookingId !== expectation.bookingId) return null;
  if (expectation.serviceId !== undefined && quote.serviceId !== expectation.serviceId) return null;
  if (!slotsEqual(quote.fromSlot, expectation.fromSlot)) return null;
  if (!slotsEqual(quote.fromSlot, expectation.currentSlot)) return null;
  if (!slotsEqual(quote.toSlot, expectation.toSlot)) return null;
  if (!quote.available || !quote.changeable) return null;
  if (quote.fee.amountMinor !== expectation.feeMinor) return null;
  if (quote.fee.currency !== expectation.currency) return null;
  const nowInstant = Date.parse(expectation.now);
  const expiryInstant = Date.parse(quote.expiresAt);
  if (!Number.isFinite(nowInstant) || !Number.isFinite(expiryInstant)) return null;
  if (nowInstant >= expiryInstant) return null;
  return {
    companyId: quote.companyId,
    bookingId: quote.bookingId,
    quoteId: quote.quoteId,
    serviceId: quote.serviceId,
    fromSlot: { date: quote.fromSlot.date, startTime: quote.fromSlot.startTime },
    toSlot: { date: quote.toSlot.date, startTime: quote.toSlot.startTime },
    fee: { amountMinor: quote.fee.amountMinor, currency: quote.fee.currency },
    available: quote.available,
    changeable: quote.changeable,
    bookingRevision: quote.bookingRevision,
    availabilityRevision: quote.availabilityRevision,
    issuedAt: quote.issuedAt,
    expiresAt: quote.expiresAt,
  };
}

/** The window the pilot searches for a replacement slot. */
export function availabilityWindow(fromDate: string, days = 7): { fromDate: string; toDate: string } {
  return { fromDate, toDate: addDays(fromDate, days) };
}
