import { join } from 'node:path';

import {
  createBookingConnector,
  createPilotBookingProvider,
} from '@teekirol/integrations';
import type { BookingConnector, InMemoryBookingProvider } from '@teekirol/integrations';

import { createLocalBookingFixtureStore } from './booking-fixture-store.js';

/**
 * Development composition for the concierge booking connector (assignment J).
 *
 * This is the one place the API chooses a booking backend. Right now the only choice is the
 * fixture provider, backed by the local snapshot file, so the connector can be exercised
 * with no sandbox, no credentials and no network. The next J slice mounts `connector` into
 * the Nest application; nothing here registers a route, a controller or a module.
 *
 * Booking is composed explicitly, never discovered: a caller that wants the HTTP adapter
 * constructs it in its own composition root.
 */

/** Environment variable naming the snapshot file, for the development API process. */
export const BOOKING_FIXTURE_FILE_ENV = 'CONCIERGE_BOOKING_FIXTURE_FILE';

/**
 * Development default, relative to the working directory. It is a local scratch path, not a
 * deployment path: anything other than local development sets the variable or passes
 * `fixtureFile` explicitly.
 */
export const DEFAULT_BOOKING_FIXTURE_FILE = join('.concierge', 'booking-fixture.json');

export function resolveBookingFixtureFile(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env[BOOKING_FIXTURE_FILE_ENV];
  if (configured === undefined || configured.trim() === '') {
    return DEFAULT_BOOKING_FIXTURE_FILE;
  }
  return configured;
}

export interface ConciergeBookingOptions {
  /** Snapshot file for the fixture ledger; defaults to the resolved environment value. */
  readonly fixtureFile?: string;
  /** Injected clock, so timestamps and quote expiry are deterministic in tests. */
  readonly clock?: () => Date;
}

export interface ConciergeBooking {
  /** The fixture provider, exposed for seeding and inspection in development. */
  readonly provider: InMemoryBookingProvider;
  /** The provider-neutral connector the execution and conversation layers call. */
  readonly connector: BookingConnector;
  /** Absolute-or-relative path of the snapshot file this instance reads and writes. */
  readonly fixtureFile: string;
}

/**
 * Build the booking connector over the fixture provider and the durable local ledger.
 *
 * The store is read when the provider is constructed, so a second `createConciergeBooking`
 * for the same file is what a restarted process sees: the same operation ledger, the same
 * applied changes, and no second fee.
 */
export function createConciergeBooking(options: ConciergeBookingOptions = {}): ConciergeBooking {
  const fixtureFile = options.fixtureFile ?? resolveBookingFixtureFile();
  const store = createLocalBookingFixtureStore({ filePath: fixtureFile });
  const provider = createPilotBookingProvider({
    store,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  const connector = createBookingConnector(provider, options.clock === undefined ? {} : { clock: options.clock });

  return { provider, connector, fixtureFile };
}
