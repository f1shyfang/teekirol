/**
 * The context every repository method runs in.
 *
 * `tx` is one interactive transaction and `companyId` is the company that
 * transaction was opened for. Repositories compare the company on every input
 * with `companyId`, so a call that names another company fails before it can
 * touch a row instead of quietly returning a record from elsewhere.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { companyScope } from './errors.js';

export type TransactionClient = Prisma.TransactionClient;

export interface RepositoryContext {
  readonly tx: TransactionClient;
  readonly companyId: string;
  /** Injectable clock, so claim expiry can be driven in tests. */
  readonly clock: () => Date;
  /** How long a dispatch claim is honoured before it is considered crashed. */
  readonly claimLeaseMs: number;
}

export interface CreateConciergeStoreOptions {
  readonly prisma: PrismaClient;
  readonly clock?: () => Date;
  readonly claimLeaseMs?: number;
}

export const DEFAULT_CLAIM_LEASE_MS = 60_000;

export function assertCompany(context: RepositoryContext, companyId: string): void {
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw companyScope('a company id is required for every repository call', { companyId });
  }
  if (companyId !== context.companyId) {
    throw companyScope('the record belongs to a different company than this transaction', {
      expected: context.companyId,
      received: companyId,
    });
  }
}
