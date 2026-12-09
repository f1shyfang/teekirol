import type { OutreachDirectory, OutreachDirectoryEntry } from '@teekirol/shared-types';
import type { OutreachDestination, OutreachDirectoryPort } from '@teekirol/shared-types';

/**
 * The fixture merchant directory.
 *
 * A versioned release of synthetic merchants. A consent names `directoryId` and
 * `directoryVersion`, so replacing this data with a new release invalidates old grants
 * instead of silently redirecting them. Every entry is a sandbox-verified principal, which
 * is what lets a reply be attributed in the first slice; a display name or a From header
 * alone is not enough.
 *
 * The addresses live only here, behind a `destinationRef`, and are handed to the
 * synthetic transport at send time. Nothing downstream stores them.
 */
export const FIXTURE_DIRECTORY_ID = 'fixture-directory';
export const FIXTURE_DIRECTORY_VERSION = '2026-04-01.1';

const ALPHA_REF = 'merchant.step-free.alpha';
const BETA_REF = 'merchant.step-free.beta';

const destinationOf = (merchantRef: string): string => `dest.fixture.${merchantRef.split('.').at(-1) ?? 'merchant'}.inbox`;

function entry(merchantRef: string, displayName: string, principal: string): OutreachDirectoryEntry {
  return {
    directoryId: FIXTURE_DIRECTORY_ID,
    directoryVersion: FIXTURE_DIRECTORY_VERSION,
    merchantRef,
    displayName,
    channel: 'email',
    destinationRef: destinationOf(merchantRef),
    merchantPrincipalRef: principal,
    verification: 'sandbox_verified',
  };
}

export const FIXTURE_OUTREACH_DIRECTORY: OutreachDirectory = {
  contractVersion: '1.0',
  directoryId: FIXTURE_DIRECTORY_ID,
  version: FIXTURE_DIRECTORY_VERSION,
  channel: 'email',
  entries: [
    entry(ALPHA_REF, 'Alpha Community Hall', 'principal.merchant.alpha'),
    entry(BETA_REF, 'Beta Neighbourhood Centre', 'principal.merchant.beta'),
  ],
};

export interface FixtureDirectoryOptions {
  /** Replace the release, e.g. to simulate a new directory or an unknown merchant. */
  readonly directory?: OutreachDirectory;
  /** Destination ref to synthetic address. Defaults to the fixture addresses below. */
  readonly addresses?: Readonly<Record<string, string>>;
}

/** The synthetic mailbox an address resolves to. `.invalid` is reserved and unroutable. */
export function fixtureAddress(destinationRef: string): string {
  return `${destinationRef.replace(/[^A-Za-z0-9.]/g, '-')}@fixture.teekirol.invalid`;
}

/**
 * A directory port over one release.
 *
 * `resolve` never lists or browses: it answers for one merchant reference. `current`
 * reports the release in force, and `destination` resolves the address, which only the
 * transport ever sees.
 */
export function createFixtureDirectoryPort(options: FixtureDirectoryOptions = {}): OutreachDirectoryPort {
  const directory = options.directory ?? FIXTURE_OUTREACH_DIRECTORY;
  const addresses = options.addresses ?? {};

  return {
    async current(input) {
      if (input.directoryId !== directory.directoryId) return null;
      return { directoryId: directory.directoryId, version: directory.version };
    },

    async resolve(input) {
      if (input.directoryId !== directory.directoryId) return null;
      if (input.directoryVersion !== directory.version) return null;
      const found = directory.entries.find((candidate) => candidate.merchantRef === input.merchantRef);
      return found ?? null;
    },

    async destination(input): Promise<OutreachDestination | null> {
      const found = directory.entries.find((candidate) => candidate.destinationRef === input.destinationRef);
      if (found === undefined) return null;
      return {
        destinationRef: found.destinationRef,
        address: addresses[found.destinationRef] ?? fixtureAddress(found.destinationRef),
      };
    },
  };
}
