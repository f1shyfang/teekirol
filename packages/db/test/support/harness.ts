/**
 * Harness for the PostgreSQL suites.
 *
 * `TEST_DATABASE_URL` must point at a throwaway database that has had
 * `prisma migrate deploy` run against it. `scripts/verify-postgres.sh` starts an
 * isolated container, seeds the pre-existing workflow rows, migrates and runs the
 * suites, so the whole check is reproducible from a clean checkout.
 */
import { env } from 'node:process';

import { PrismaClient } from '@prisma/client';

import { createConciergeStore, type ConciergeStore } from '../../src/index.js';

/** The company the shared fixtures belong to. */
export const COMPANY_A = '4f3d2c1b-0a99-4b88-8776-655443322110';
/** A second company, used to prove the boundary. */
export const COMPANY_B = '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d';

export interface Harness {
  readonly prisma: PrismaClient;
  readonly store: ConciergeStore;
  close(): Promise<void>;
}

export function testDatabaseUrl(): string {
  const url = env.TEST_DATABASE_URL;
  if (url === undefined || url.length === 0) {
    throw new Error(
      'TEST_DATABASE_URL is required for the PostgreSQL suite; run `npm run verify:postgres`',
    );
  }
  return url;
}

export interface HarnessOptions {
  /** Short lease lets a test drive claim expiry from timestamps instead of sleeping. */
  readonly claimLeaseMs?: number;
  /** The trusted clock a fenced finish samples under its locks, so a test can move it mid-wait. */
  readonly clock?: () => Date;
}

/** Open a client, clear the concierge tables, and create both companies. */
export async function freshHarness(options: HarnessOptions = {}): Promise<Harness> {
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl() });
  const store = createConciergeStore({
    prisma,
    ...(options.claimLeaseMs === undefined ? {} : { claimLeaseMs: options.claimLeaseMs }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "Company" CASCADE');
  await store.ensureCompany({ companyId: COMPANY_A, name: 'Pilot Company' });
  await store.ensureCompany({ companyId: COMPANY_B, name: 'Second Company' });
  return {
    prisma,
    store,
    async close() {
      await prisma.$disconnect();
    },
  };
}

/** Error code of a rejected call, for asserting the branch a caller has to handle. */
export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code);
  }
  return `not_a_persistence_error:${String(error)}`;
}
