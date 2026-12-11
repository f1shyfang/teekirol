/**
 * The trusted fixture's read-only appointment port.
 *
 * The Conversations foundation asks one question when a customer asks about their appointment: what is the
 * current appointment of the exact booking this case was proved on? This module answers it from the
 * composition's own configured fixture — the booking connector it already owns and the starter booking,
 * service and time zone its configuration names — and from nothing else:
 *
 *  * **The selector is a proved scope, never input.** The only booking ever read is the configured one, and
 *    it is read only when the caller's proved resource reference *is* that booking. A reference to another
 *    resource is `withheld` before any read is attempted, so a customer, an SDK caller or a model cannot
 *    aim this port at a booking of their choosing — they never supply a selector in the first place.
 *  * **It is read-only.** The one call is `connector.read({kind:'booking'})`: no availability, no quote, no
 *    proposal, no confirmation, no connector write and no execution wiring. The multi-effect
 *    `readBookingFacts` helper is deliberately not used here, because a status answer needs the current
 *    appointment and none of the effects it would price.
 *  * **Only a confirmed booking in the configured zone is an appointment.** The record's own status is
 *    checked before its slot is projected: the connector's closed set also holds `cancelled` and
 *    `completed`, and a slot in either of those is history, not an appointment. The record's own time
 *    zone has to be the configured fixture's zone as well, because a local date and start time only mean
 *    what the zone says they mean; a record either check refuses is `withheld`, never re-described.
 *  * **The projection is the allowlist.** Only the current slot's date and start time and the configured
 *    time zone leave this adapter, and only through `allowlistedAppointment`. The booking identity, the
 *    service identity, the connector id, the provider identity, the reference and any quote or fee stay
 *    here: none of them is a fact a status answer needs, so none can be disclosed by a later projection.
 *  * **A failed read is not a fact.** A connector failure is `unavailable`; a booking the fixture does not
 *    hold, a returned record about another company, another booking or another status, and a fact that is
 *    not allowlisted are all `withheld`. Neither answer is inferred into a schedule.
 */
import type { BookingConnector } from '@teekirol/integrations';
import type { ConnectorContext } from '@teekirol/shared-types';
import { deterministicUuid } from '@teekirol/integrations';

import {
  allowlistedAppointment,
  type BookingFactOutcome,
  type BookingFactPort,
} from '../conversations/booking-appointment.js';

/** The one configured booking this composition serves, and the zone it states times in. */
export interface FixtureBookingFactPortOptions {
  /** The composition's own booking connector: a read of the fixture provider, never a write path. */
  readonly connector: BookingConnector;
  /** The configured company this deployment serves: a read for another company is withheld. */
  readonly companyId: string;
  /** The configured starter booking: the only booking identity this port will ever read. */
  readonly bookingId: string;
  /** The configured fixture's own time zone, stated with every appointment this port reports. */
  readonly timeZone: string;
}

export function createFixtureBookingFactPort(
  options: FixtureBookingFactPortOptions,
): BookingFactPort {
  return {
    async read(input): Promise<BookingFactOutcome> {
      // The proved scope and this composition's own configured booking have to be the same booking. This
      // is the whole selector rule: anything else is answered without reading the fixture at all.
      if (input.companyId !== options.companyId) return { kind: 'withheld' };
      if (input.resourceId !== options.bookingId) return { kind: 'withheld' };

      const context: ConnectorContext = {
        companyId: options.companyId,
        caseId: input.caseId,
        correlationId: deterministicUuid(
          `teekirol.conversations.booking-appointment:${options.companyId}:${input.caseId}`,
        ),
      };

      let read: Awaited<ReturnType<BookingConnector['read']>>;
      try {
        read = await options.connector.read({ kind: 'booking', bookingId: options.bookingId }, context);
      } catch {
        return { kind: 'unavailable' };
      }
      if (read.status !== 'ok') {
        // A booking the fixture positively does not hold is a definite answer about the appointment;
        // every other failure is an outage of the read itself.
        return read.error.code === 'resource_not_found' ? { kind: 'withheld' } : { kind: 'unavailable' };
      }
      if (read.data.kind !== 'booking') return { kind: 'withheld' };

      const booking = read.data.booking;
      // A record about another company or another booking is not the booking this authority was proved
      // for, whatever else it says.
      if (booking.companyId !== options.companyId) return { kind: 'withheld' };
      if (booking.bookingId !== options.bookingId) return { kind: 'withheld' };
      // Only a confirmed booking is an appointment. The provider's own closed status set also holds
      // `cancelled` and `completed`, and a slot in either of those is a past or refused arrangement: it is
      // withheld rather than disclosed as the appointment this conversation has.
      if (booking.status !== 'confirmed') return { kind: 'withheld' };
      // The provider's record and this composition's configuration have to state the same zone. A local date
      // and start time are only one instant together with a zone, so a record in another zone is not the
      // appointment this fixture reports and is withheld instead of being re-described in ours.
      if (booking.timezone !== options.timeZone) return { kind: 'withheld' };

      const appointment = allowlistedAppointment({
        date: booking.slot.date,
        startTime: booking.slot.startTime,
        timeZone: options.timeZone,
      });
      return appointment === null ? { kind: 'withheld' } : { kind: 'available', appointment };
    },
  };
}
