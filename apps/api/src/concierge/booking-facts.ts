import { slotsEqual, type BookingConnector } from '@teekirol/integrations';
import type { ConnectorContext } from '@teekirol/shared-types';

/**
 * Map a scoped booking read onto the AI service's `LiveBookingFacts`.
 *
 * Every figure the concierge offers comes from a read taken for this turn: the booking
 * record, the live availability and one quote per slot. A slot that cannot be quoted is not
 * offered, so the concierge never shows a time it could not move the booking to. The caller
 * has already checked the customer's authority for this exact booking before calling.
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
  readonly availability: readonly {
    readonly slot: { readonly date: string; readonly startTime: string };
    readonly feeMinor: number;
    readonly priceDifferenceMinor: number;
    readonly currency: string;
    readonly available: boolean;
    readonly availabilityId?: string;
  }[];
  readonly policyVersion?: string;
}

export type BookingFactsOutcome =
  | { readonly kind: 'read'; readonly facts: LiveBookingFacts }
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

  const offers: {
    slot: { date: string; startTime: string };
    feeMinor: number;
    priceDifferenceMinor: number;
    currency: string;
    available: boolean;
    availabilityId?: string;
  }[] = [];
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
    offers.push({
      slot: quote.toSlot,
      feeMinor: quote.fee.amountMinor,
      priceDifferenceMinor: Math.max(
        0,
        quote.fee.amountMinor - booking.changeFee.amountMinor,
      ),
      currency: quote.fee.currency,
      available: true,
      availabilityId: quote.quoteId,
    });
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
  };
}

/** The window the pilot searches for a replacement slot. */
export function availabilityWindow(fromDate: string, days = 7): { fromDate: string; toDate: string } {
  return { fromDate, toDate: addDays(fromDate, days) };
}
