import { slotsEqual, type BookingConnector, type Slot } from '@teekirol/integrations';
import type { ActionProposal, ConnectorContext } from '@teekirol/shared-types';
import type { EffectFreshnessPort, EffectQuoteFreshness } from '@teekirol/workflow-engine';

import { authoritativeQuoteFrom } from './booking-facts.js';
import type { ConciergeRepositories } from './repositories.js';

/**
 * The authoritative re-read taken immediately before a booking claim or reclaim.
 *
 * The customer confirmed exact parameters, and the platform bound them to one provider quote.
 * Between that confirmation and the write, the booking can move, the slot can fill, the fee can
 * change or the provider can reissue revisions. Only the provider knows which of those happened,
 * so this reader asks it — before the claim transaction opens, so no provider call is made while
 * a transaction is held — and hands the answer to the effect guard.
 *
 * The caller never receives a quote it did not read: `current` carries the provider's own
 * document, `changed` and `unavailable` carry a bounded code and fixed copy. A read that throws
 * or returns something unreadable is `unavailable`, which blocks; it never becomes an allow.
 */

export interface BookingFreshnessOptions {
  readonly repositories: ConciergeRepositories;
  readonly connector: BookingConnector;
}

function readSlot(value: unknown): Slot | null {
  if (value === null || typeof value !== 'object') return null;
  const slot = value as { date?: unknown; startTime?: unknown };
  if (typeof slot.date !== 'string' || typeof slot.startTime !== 'string') return null;
  return { date: slot.date, startTime: slot.startTime };
}

export function createBookingFreshnessReader(options: BookingFreshnessOptions): EffectFreshnessPort {
  return {
    async observe({ companyId, operationId, now }): Promise<EffectQuoteFreshness> {
      const unavailable = (detail: string): EffectQuoteFreshness => ({
        kind: 'unavailable',
        code: 'quote_unavailable',
        detail,
      });

      const operation = await options.repositories.operations.findById(companyId, operationId);
      if (operation === null || operation.companyId !== companyId) {
        return unavailable('the operation is not in this company');
      }
      const proposal: ActionProposal | null = await options.repositories.proposals.findById(
        companyId,
        operation.proposalId,
      );
      if (proposal === null || proposal.companyId !== companyId) {
        return unavailable('the proposal is not in this company');
      }
      // Only a booking change is bound to a quote. Any other action has nothing to re-read, and
      // the guard still checks its recorded binding and the immutable ceiling.
      if (proposal.action !== 'booking.update') return { kind: 'not_read' };

      const parameters = proposal.parameters as {
        bookingId?: unknown;
        fromSlot?: unknown;
        toSlot?: unknown;
        feeMinor?: unknown;
        currency?: unknown;
      };
      if (typeof parameters.bookingId !== 'string') {
        return unavailable('the confirmed parameters do not name a booking');
      }
      const fromSlot = readSlot(parameters.fromSlot);
      const toSlot = readSlot(parameters.toSlot);
      if (fromSlot === null || toSlot === null) {
        return unavailable('the confirmed parameters do not name both slots');
      }
      if (typeof parameters.feeMinor !== 'number' || typeof parameters.currency !== 'string') {
        return unavailable('the confirmed parameters do not name an exact fee');
      }

      const context: ConnectorContext = {
        companyId,
        caseId: operation.caseId,
        correlationId: `claim-${operationId}`,
      };

      const bookingRead = await options.connector.read(
        { kind: 'booking', bookingId: parameters.bookingId },
        context,
      );
      if (bookingRead.status !== 'ok' || bookingRead.data.kind !== 'booking') {
        return unavailable('the booking could not be read');
      }
      const booking = bookingRead.data.booking;
      if (booking.companyId !== companyId) {
        return unavailable('the booking belongs to another company');
      }
      // The booking itself must still be on the slot the customer confirmed from. A booking that
      // has since moved makes the earlier confirmation describe a change nobody agreed to.
      if (!slotsEqual(booking.slot, fromSlot)) {
        return {
          kind: 'changed',
          code: 'quote_slot_mismatch',
          detail: 'the booking is no longer on the confirmed starting slot',
        };
      }

      const availabilityRead = await options.connector.read(
        {
          kind: 'availability',
          serviceId: booking.serviceId,
          fromDate: toSlot.date,
          toDate: toSlot.date,
        },
        context,
      );
      if (availabilityRead.status !== 'ok' || availabilityRead.data.kind !== 'availability') {
        return unavailable('the availability could not be read');
      }
      const slot = availabilityRead.data.availability.slots.find((entry) =>
        slotsEqual(entry.slot, toSlot),
      );
      if (slot === undefined || !slot.available || slot.remainingCapacity < 1) {
        return {
          kind: 'changed',
          code: 'quote_unavailable',
          detail: 'the confirmed destination slot is no longer available',
        };
      }

      const quoteRead = await options.connector.read(
        { kind: 'quote', bookingId: booking.bookingId, toSlot },
        context,
      );
      if (quoteRead.status !== 'ok' || quoteRead.data.kind !== 'quote') {
        return unavailable('the quote could not be read');
      }
      const quote = authoritativeQuoteFrom(quoteRead.data.quote, {
        companyId,
        bookingId: booking.bookingId,
        serviceId: booking.serviceId,
        currentSlot: booking.slot,
        fromSlot,
        toSlot,
        feeMinor: parameters.feeMinor,
        currency: parameters.currency,
        now,
      });
      if (quote === null) {
        // The provider answered, and its answer no longer matches what was confirmed: terms,
        // fee, currency, revisions or availability moved, or the quote has expired.
        return {
          kind: 'changed',
          code: 'quote_not_authoritative',
          detail: 'the current quote no longer matches the confirmed change',
        };
      }
      return { kind: 'current', quote };
    },
  };
}
