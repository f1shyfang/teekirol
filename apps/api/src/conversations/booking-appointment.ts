/**
 * The read-only appointment-fact port of a Conversations turn, and the app's own copy for it.
 *
 * A held turn or an ordinary verified follow-up may be a question about the booking the case was proved
 * on. This channel may not write to the booking system, but it may *read* the one booking the verified
 * authority names, and answer from that read. This module is the whole surface of that answer:
 *
 *  * **The port is a function of one proved scope.** `BookingFactPort.read` is handed the company, the
 *    case and the exact internal resource reference the proof's own scope named — never a selector from
 *    customer text, the SDK or a model. There is no method that takes a booking id, a reference, a date or
 *    any other value a caller could choose, so no request and no model output can point this port at
 *    another booking.
 *  * **The outcome is a closed list of three.** `available` carries the *minimum* allowlisted facts — the
 *    current appointment's date, its start time and the configured time zone — and nothing else: no
 *    booking, service, provider or customer identity, no reference, no payment figure and no quote.
 *    `withheld` is a definite answer that the authority does not name the booking this composition is
 *    configured for, or that a fact is not one this module may repeat. `unavailable` is the read that
 *    could not be made at that instant. Neither of the last two is inferred from the other.
 *  * **The copy is deterministic and bounded.** `bookingStatusCopy` renders the one sentence a customer
 *    reads from the outcome, so a model never phrases a schedule and never invents one. An unavailable or
 *    withheld fact is answered truthfully in its own sentence, with no inferred date, time or change. The
 *    fixed decline of a change or a confirmation is `BOOKING_CHANGE_DECLINED_TEXT`: it refuses the change
 *    in the open and offers an adviser, and it neither records a referral nor claims one was made.
 *
 * Nothing here decides authority. The caller proves the case read authority, reads the facts under it and
 * re-proves the same authority before the sentence is disclosed; a port that answered for a lapsed
 * authority is never published.
 */

/**
 * The minimum allowlisted projection of one appointment: the three facts an answer needs.
 *
 * Every field is a string this module validates before it is rendered, and none of them is an identity:
 * there is no booking, service, resource or provider id, no reference, no quote and no payment figure, so
 * a fact that cannot be described without one of those is withheld instead.
 */
export interface AppointmentFact {
  /** The current appointment's local date, `YYYY-MM-DD`. */
  readonly date: string;
  /** The current appointment's local start time, `HH:MM`. */
  readonly startTime: string;
  /** The zone the two values above are stated in: the configured fixture's own time zone. */
  readonly timeZone: string;
}

/** The three answers one appointment read may give. */
export type BookingFactOutcome =
  /** The one configured appointment, as the minimum allowlisted facts. */
  | { readonly kind: 'available'; readonly appointment: AppointmentFact }
  /** The authority does not name this composition's configured booking, or a fact may not be repeated. */
  | { readonly kind: 'withheld' }
  /** The read itself could not be made at this instant: an outage, not a fact about the booking. */
  | { readonly kind: 'unavailable' };

/**
 * One scoped appointment read.
 *
 * The input is the scope the caller already proved: this composition's company, the case the authority
 * proved and the exact internal resource reference that case's verification was scoped to. There is no
 * place for a booking selector and no second method, so this port cannot be aimed anywhere else.
 */
export interface BookingFactPort {
  read(input: {
    readonly companyId: string;
    readonly caseId: string;
    /** The exact internal resource reference the proof's own scope names. Never projected. */
    readonly resourceId: string;
  }): Promise<BookingFactOutcome>;
}

/** The longest bounded sentence this module will render, in UTF-16 units: the seam's reply bound. */
export const BOOKING_COPY_MAX_UNITS = 500;

/**
 * The fixed decline of a booking change or a confirmation this channel may not make.
 *
 * It refuses the change in the open, states that nothing was changed, and offers the customer an adviser
 * as an option they may ask for. It does not claim a referral was recorded, queued or accepted: only the
 * ordinary handoff intake writes that, and this sentence is published without it.
 */
export const BOOKING_CHANGE_DECLINED_TEXT =
  "I can't change a booking from this conversation, and nothing has been changed. If you'd like, an adviser can help you with it.";

/** The fixed answer when the authority does not name this composition's configured booking. */
export const BOOKING_WITHHELD_TEXT =
  "I can't confirm the appointment details for this conversation, and nothing has been changed.";

/** The fixed answer when the read could not be made at this instant. */
export const BOOKING_UNAVAILABLE_TEXT =
  "I can't confirm the appointment details right now, and nothing has been changed. Please try again shortly.";

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const TIME = /^\d{2}:\d{2}$/u;
const ZONE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/u;

/**
 * The allowlisted facts of one read, or `null` when any of them may not be repeated as they stand.
 *
 * The check is the allowlist, not a repair: a date, a time or a zone that does not have the exact bounded
 * shape is withheld rather than reformatted, because a rewritten value is a different fact from the one
 * the provider read.
 */
export function allowlistedAppointment(appointment: {
  readonly date: unknown;
  readonly startTime: unknown;
  readonly timeZone: unknown;
}): AppointmentFact | null {
  const { date, startTime, timeZone } = appointment;
  if (typeof date !== 'string' || !DATE.test(date)) return null;
  if (typeof startTime !== 'string' || !TIME.test(startTime)) return null;
  if (typeof timeZone !== 'string' || !ZONE.test(timeZone)) return null;
  return { date, startTime, timeZone };
}

/** The one sentence a customer reads for an appointment answer, from its own outcome. */
export function bookingStatusCopy(outcome: BookingFactOutcome): string {
  switch (outcome.kind) {
    case 'available': {
      const { date, startTime, timeZone } = outcome.appointment;
      return `Your appointment is booked for ${date} at ${startTime} (${timeZone}). Nothing has been changed.`;
    }
    case 'withheld':
      return BOOKING_WITHHELD_TEXT;
    case 'unavailable':
      return BOOKING_UNAVAILABLE_TEXT;
  }
}
