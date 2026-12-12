import assert from 'node:assert/strict';
import test from 'node:test';

import type { BookingConnector } from '@teekirol/integrations';
import { deterministicUuid } from '@teekirol/integrations';
import type { ConnectorContext } from '@teekirol/shared-types';

import {
  createFixtureBookingFactPort,
  type FixtureBookingFactPortOptions,
} from '../booking-fact-port.js';

/**
 * The trusted fixture's appointment port on its own: one recorded read, one allowlist, one refusal.
 *
 * These tests are about the adapter and nothing around it. There is no composition, no store, no guard
 * and no case authority here, because the port decides none of those things: it is handed a proved
 * scope and answers about exactly one configured booking, or it answers that it cannot. What they
 * pin down is:
 *
 *  * **the read is the invocation.** A port that answers `available` must have made exactly one
 *    connector call, of `{kind:'booking'}` for the *configured* booking id under the caller's company,
 *    case and one derived correlation id — so an answer can always be traced to the one read it came
 *    from, and a selector a caller might have chosen has nowhere to enter;
 *  * **no write is reachable.** The fake connector is a closed surface: only `read` and its id answer,
 *    and any other member — `execute`, a quote, a lookup — throws as it is reached. A write path in
 *    this port would fail these tests rather than merely be unused;
 *  * **the result is the allowlist.** An `available` outcome carries the slot's date and start time
 *    and the configured zone, and it carries no booking, service, provider, reference or fee;
 *  * **only a confirmed booking in the configured zone is an appointment.** The provider's own closed
 *    status set holds `cancelled` and `completed`, and a record in another zone states another
 *    instant: both are `withheld`, as are a record of another company or booking and a fact that does
 *    not have the bounded shape;
 *  * **a failure is not a fact.** A thrown or failed read is `unavailable`, except the provider's own
 *    `resource_not_found`, which is the definite answer that this fixture does not hold the booking.
 *
 * Every value is a synthetic fixture constant, and every outcome is compared whole: an extra field, a
 * repaired date or a second read is a failure of the assertion rather than a tolerance of it.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const OTHER_BOOKING = '3c4d5e6f-7081-4b9c-8d6e-5f4a3b2c1d0e';
const SERVICE = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const ZONE = 'Australia/Sydney';
const SLOT = { date: '2026-03-05', startTime: '09:00' } as const;
const AT = '2026-03-04T02:16:00.000Z';

/** The proved scope one ordinary read is handed: this company, this case, this internal reference. */
const SCOPE = { companyId: COMPANY, caseId: CASE, resourceId: BOOKING } as const;

type ReadResult = Awaited<ReturnType<BookingConnector['read']>>;

/** One read's request and context exactly as the port handed them to the connector. */
interface RecordedRead {
  readonly request: { readonly kind: string; readonly bookingId?: string };
  readonly context: ConnectorContext;
}

/**
 * One recording connector whose only reachable member is `read`.
 *
 * The surface is a `Proxy` on purpose: `read` and `connectorId` answer, and every other member is
 * recorded and thrown as it is reached. A write, a second read kind or an operation lookup in the port
 * is therefore a failing test rather than an unobserved call, and `accessed` is the proof that the one
 * member this port used was the one it was allowed to use.
 */
function recordingConnector(answer: () => ReadResult | Promise<ReadResult>): {
  readonly connector: BookingConnector;
  readonly reads: RecordedRead[];
  readonly accessed: string[];
} {
  const reads: RecordedRead[] = [];
  const accessed: string[] = [];
  const surface = {
    connectorId: 'booking-local-pilot',
    async read(
      request: RecordedRead['request'],
      context: ConnectorContext,
    ): Promise<ReadResult> {
      reads.push({ request, context });
      return answer();
    },
  };
  const connector = new Proxy(surface, {
    get(target, property, receiver) {
      const name = String(property);
      if (name === 'read' || name === 'connectorId') {
        accessed.push(name);
        return Reflect.get(target, property, receiver);
      }
      accessed.push(name);
      throw new Error(`the appointment port reached the connector member ${name}`);
    },
  }) as unknown as BookingConnector;
  return { connector, reads, accessed };
}

/** One provider record of the configured booking, with only the fields a test moves. */
function bookingRecord(
  overrides: {
    readonly companyId?: string;
    readonly bookingId?: string;
    readonly status?: string;
    readonly timezone?: string;
    readonly date?: string;
    readonly startTime?: string;
  } = {},
): Record<string, unknown> {
  return {
    companyId: overrides.companyId ?? COMPANY,
    bookingId: overrides.bookingId ?? BOOKING,
    serviceId: SERVICE,
    serviceName: 'Initial consultation',
    status: overrides.status ?? 'confirmed',
    slot: {
      date: overrides.date ?? SLOT.date,
      startTime: overrides.startTime ?? SLOT.startTime,
    },
    durationMinutes: 30,
    timezone: overrides.timezone ?? ZONE,
    revision: 1,
    changeFee: { amountMinor: 1500, currency: 'AUD' },
  };
}

/** One successful connector read of a booking record. */
function readOf(booking: Record<string, unknown>): ReadResult {
  return { status: 'ok', observedAt: AT, data: { kind: 'booking', booking } } as unknown as ReadResult;
}

/** One failed connector read, as the adapter reports its own closed failure. */
function failureOf(code: string): ReadResult {
  return {
    status: 'failed',
    observedAt: AT,
    error: { code, detail: 'the synthetic fixture did not answer', retryable: false },
  } as unknown as ReadResult;
}

/** The port under test, over one connector and this fixture's configured booking and zone. */
function port(
  connector: BookingConnector,
  overrides: Partial<FixtureBookingFactPortOptions> = {},
): ReturnType<typeof createFixtureBookingFactPort> {
  return createFixtureBookingFactPort({
    connector,
    companyId: COMPANY,
    bookingId: BOOKING,
    timeZone: ZONE,
    ...overrides,
  });
}

test('one scoped read answers the configured appointment and nothing else', async () => {
  const fake = recordingConnector(() => readOf(bookingRecord()));

  const outcome = await port(fake.connector).read(SCOPE);

  assert.deepEqual(outcome, {
    kind: 'available',
    appointment: { date: SLOT.date, startTime: SLOT.startTime, timeZone: ZONE },
  });
  // The read is the invocation: one booking read, of the configured booking, under the proved scope and
  // one id this module derives from it — never a selector, a date or an id the caller could choose.
  assert.deepEqual(fake.reads.map((read) => read.request), [{ kind: 'booking', bookingId: BOOKING }]);
  assert.equal(fake.reads.length, 1);
  assert.equal(fake.reads[0]?.context.companyId, COMPANY);
  assert.equal(fake.reads[0]?.context.caseId, CASE);
  assert.equal(
    fake.reads[0]?.context.correlationId,
    deterministicUuid(`teekirol.conversations.booking-appointment:${COMPANY}:${CASE}`),
  );
  // Nothing but the one read member was reached, so no write, quote or lookup exists on this path.
  assert.deepEqual(fake.accessed, ['read']);
  // The projection is the allowlist: the three facts an answer needs, in the record's own values.
  assert.equal(outcome.kind, 'available');
  if (outcome.kind !== 'available') return;
  assert.deepEqual(Object.keys(outcome.appointment).sort(), ['date', 'startTime', 'timeZone']);
});

test('a scope that is not the configured booking is withheld before anything is read', async () => {
  for (const scope of [
    { companyId: OTHER_COMPANY, caseId: CASE, resourceId: BOOKING },
    { companyId: COMPANY, caseId: CASE, resourceId: OTHER_BOOKING },
  ]) {
    const fake = recordingConnector(() => readOf(bookingRecord()));

    const outcome = await port(fake.connector).read(scope);

    assert.deepEqual(outcome, { kind: 'withheld' }, `scope ${JSON.stringify(scope)} is withheld`);
    // The selector rule is the scope: another company or another reference is answered without a call.
    assert.deepEqual(fake.reads, [], `scope ${JSON.stringify(scope)} read nothing`);
    assert.deepEqual(fake.accessed, [], `scope ${JSON.stringify(scope)} reached no member`);
  }
});

test('only a confirmed booking in the configured zone is an appointment', async () => {
  for (const record of [
    bookingRecord({ status: 'cancelled' }),
    bookingRecord({ status: 'completed' }),
    bookingRecord({ timezone: 'Europe/London' }),
    bookingRecord({ companyId: OTHER_COMPANY }),
    bookingRecord({ bookingId: OTHER_BOOKING }),
    bookingRecord({ date: '2026-3-5' }),
    bookingRecord({ startTime: '9:00' }),
  ]) {
    const fake = recordingConnector(() => readOf(record));

    const outcome = await port(fake.connector).read(SCOPE);

    // A historical slot, another instant, another booking or a value outside the allowlist is not the
    // appointment this conversation has: it is withheld rather than re-described as one.
    assert.deepEqual(outcome, { kind: 'withheld' }, `${JSON.stringify(record)} is withheld`);
    assert.deepEqual(fake.accessed, ['read'], `${JSON.stringify(record)} only read`);
  }
});

test('a failed read is an outage, and a booking the fixture does not hold is withheld', async () => {
  const thrown = recordingConnector(() => {
    throw new Error('the synthetic fixture did not answer');
  });
  assert.deepEqual(await port(thrown.connector).read(SCOPE), { kind: 'unavailable' });
  assert.deepEqual(thrown.accessed, ['read']);

  // The provider's own closed failure set: a missing booking is a definite answer about the appointment,
  // every other failure is an outage of the read itself. Neither is inferred from the other.
  assert.deepEqual(await port(recordingConnector(() => failureOf('resource_not_found')).connector).read(SCOPE), {
    kind: 'withheld',
  });
  for (const code of ['unparsable_response', 'invalid_request', 'provider_unavailable']) {
    assert.deepEqual(await port(recordingConnector(() => failureOf(code)).connector).read(SCOPE), {
      kind: 'unavailable',
    });
  }

  // A read that answered another kind of record is not an appointment either.
  const wrongKind = recordingConnector(
    () => ({ status: 'ok', observedAt: AT, data: { kind: 'availability' } }) as unknown as ReadResult,
  );
  assert.deepEqual(await port(wrongKind.connector).read(SCOPE), { kind: 'withheld' });
});
