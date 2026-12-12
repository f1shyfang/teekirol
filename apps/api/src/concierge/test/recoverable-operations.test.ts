import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { ConciergeStore, Prisma, PrismaClient } from '@teekirol/db';

import { loadConciergeConfig } from '../config.js';
import { createConciergeRepositories } from '../repositories.js';
import { VerificationMetadataStore } from '../verification.js';

type RecoveryRow = Prisma.OperationGetPayload<{ readonly include: { readonly attempts: true } }>;
type RecoverableQuery = Prisma.OperationFindManyArgs;

/** A case origin as the selector's filter reads it. */
interface OriginView {
  readonly origin: 'conversations_v1' | 'legacy_web_chat' | 'legacy_channel' | 'unproven';
  readonly classification: 'proven' | 'ambiguous';
  readonly capability: 'read_and_handoff' | 'legacy_booking' | 'read_only';
}

/** One stored operation row, with the origin of the case it names kept beside it. */
type StoredRow = RecoveryRow & { readonly caseOrigin: OriginView | null };

/** The one Prisma read `findRecoverable` performs, replaced with an in-memory table. */
interface RecoveryQueryPort {
  readonly queries: RecoverableQuery[];
  findMany(query: RecoverableQuery): Promise<StoredRow[]>;
}

const COMPANY = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_COMPANY = 'bbbbbbbb-0000-4000-8000-000000000002';
const STALE_BEFORE = '2026-04-01T00:00:00.000Z';
const OLD_LEASE = '2026-03-01T00:00:00.000Z';

const PROVEN_WEB_CHAT: OriginView = {
  origin: 'legacy_web_chat',
  classification: 'proven',
  capability: 'legacy_booking',
};
/** A channel case whose own chain already executed a booking, so the schema admits it. */
const PROVEN_BOOKING_CHANNEL: OriginView = {
  origin: 'legacy_channel',
  classification: 'proven',
  capability: 'legacy_booking',
};
const API_ORIGIN: OriginView = {
  origin: 'conversations_v1',
  classification: 'proven',
  capability: 'read_and_handoff',
};
const READ_ONLY_CHANNEL: OriginView = {
  origin: 'legacy_channel',
  classification: 'proven',
  capability: 'read_only',
};
const UNPROVEN: OriginView = { origin: 'unproven', classification: 'ambiguous', capability: 'read_only' };

function operationId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

/** One stored Operation row in the shape `toOperation` reads. */
function stored(input: {
  readonly operationId: string;
  readonly requestedAt: string;
  readonly caseOrigin: OriginView | null;
  readonly companyId?: string;
  readonly status?: RecoveryRow['status'];
  readonly statusDetail?: RecoveryRow['statusDetail'];
  readonly claimExpiresAt?: string | null;
  readonly requiresReconciliation?: boolean;
  readonly attempts?: RecoveryRow['attempts'];
}): StoredRow {
  const suffix = input.operationId.slice(-12);
  const operationKey = `recovery.${suffix}`;
  return {
    operationId: input.operationId,
    companyId: input.companyId ?? COMPANY,
    caseId: `cccccccc-0000-4000-8000-${suffix}`,
    proposalId: `dddddddd-0000-4000-8000-${suffix}`,
    action: 'booking_update',
    parametersDigest: `sha256:${'0'.repeat(64)}`,
    operationKey,
    requestedAt: new Date(input.requestedAt),
    status: input.status ?? 'pending',
    statusDetail: input.statusDetail ?? 'awaiting_dispatch',
    externalReference: null,
    requiresReconciliation: input.requiresReconciliation ?? false,
    connectorId: 'fixture-booking',
    connectorIdempotentWrite: true,
    connectorLookupSupported: true,
    lastReconciledAt: null,
    claimedBy: null,
    claimedAt: null,
    claimToken: null,
    claimExpiresAt:
      input.claimExpiresAt === undefined
        ? new Date(OLD_LEASE)
        : input.claimExpiresAt === null
          ? null
          : new Date(input.claimExpiresAt),
    executionId: null,
    createdAt: new Date(OLD_LEASE),
    updatedAt: new Date(OLD_LEASE),
    attempts: input.attempts ?? [],
    caseOrigin: input.caseOrigin,
  };
}

const expectedDue = [
  { status: 'unknown' },
  { requiresReconciliation: true },
  {
    status: { in: ['pending', 'in_flight'] },
    OR: [{ claimExpiresAt: { lte: new Date(STALE_BEFORE) } }, { status: 'pending', claimExpiresAt: null }],
  },
];

const expectedOrigin = {
  is: {
    origin: {
      is: {
        origin: { in: ['legacy_web_chat', 'legacy_channel'] },
        classification: 'proven',
        capability: 'legacy_booking',
      },
    },
  },
};

function recordingPort(rows: readonly StoredRow[]): RecoveryQueryPort {
  const queries: RecoverableQuery[] = [];
  return {
    queries,
    async findMany(query) {
      queries.push(query);
      assert.deepEqual(query.where, { companyId: COMPANY, OR: expectedDue, serviceCase: expectedOrigin });
      assert.deepEqual(query.include, { attempts: true });
      assert.deepEqual(query.orderBy, [{ requestedAt: 'asc' }]);

      // The assertions above constrain this small port to the modeled query.
      const matching = rows.filter((row) => {
        if (row.companyId !== COMPANY || row.caseOrigin?.classification !== 'proven'
          || row.caseOrigin.capability !== 'legacy_booking'
          || !expectedOrigin.is.origin.is.origin.in.includes(row.caseOrigin.origin)) return false;
        return row.status === 'unknown' || row.requiresReconciliation
          || ((row.status === 'pending' || row.status === 'in_flight')
            && (row.claimExpiresAt === null ? row.status === 'pending' : row.claimExpiresAt <= new Date(STALE_BEFORE)));
      });
      return matching.sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime()).slice(0, query.take);
    },
  };
}

/** The real repositories, with the store's Prisma client replaced by the port above. */
function operationsFor(port: RecoveryQueryPort) {
  const config = loadConciergeConfig({
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:5432/concierge_recovery_selection',
    CONCIERGE_VERIFICATION_CODE: '123456',
    CONCIERGE_OPERATOR_TOKEN: 'recovery-selection-operator-token-01',
  });
  const prisma = { operation: { findMany: (query: RecoverableQuery) => port.findMany(query) } } as unknown as PrismaClient;
  return createConciergeRepositories({
    store: { prisma } as unknown as ConciergeStore,
    chatLockClient: prisma,
    config,
    verificationMetadata: new VerificationMetadataStore(join(tmpdir(), 'concierge-recovery-selection-metadata.json')),
  }).operations;
}

test('the sweep reads only positively proven legacy booking origins before the cap', async () => {
  const olderHistory = Array.from({ length: 51 }, (_, index) =>
    stored({
      operationId: operationId(index + 1),
      requestedAt: new Date(Date.parse('2026-02-01T00:00:00.000Z') + index * 1000).toISOString(),
      caseOrigin: [API_ORIGIN, READ_ONLY_CHANNEL, UNPROVEN, null][index % 4],
      status: 'unknown',
      statusDetail: 'timeout_after_write',
    }),
  );
  const webChat = stored({
    operationId: operationId(101),
    requestedAt: '2026-04-01T00:10:00.000Z',
    caseOrigin: PROVEN_WEB_CHAT,
    status: 'unknown',
    statusDetail: 'timeout_after_write',
    attempts: [
      {
        operationId: operationId(101),
        attemptNumber: 1,
        operationKey: 'recovery.000000000101',
        startedAt: new Date(OLD_LEASE),
        finishedAt: null,
        outcome: 'unknown',
      },
    ],
  });
  const channel = stored({
    operationId: operationId(102),
    requestedAt: '2026-04-01T00:11:00.000Z',
    caseOrigin: PROVEN_BOOKING_CHANNEL,
    claimExpiresAt: null,
  });
  // Controls: the same eligible origin under another tenant, and one whose lease is still held.
  const otherTenant = stored({
    operationId: operationId(103),
    requestedAt: '2026-04-01T00:09:00.000Z',
    companyId: OTHER_COMPANY,
    caseOrigin: PROVEN_WEB_CHAT,
  });
  const held = stored({
    operationId: operationId(104),
    requestedAt: '2026-04-01T00:05:00.000Z',
    caseOrigin: PROVEN_WEB_CHAT,
    claimExpiresAt: '2026-05-01T00:00:00.000Z',
  });

  const port = recordingPort([...olderHistory, otherTenant, held, channel, webChat]);
  const selected = await operationsFor(port).findRecoverable({
    companyId: COMPANY,
    staleBefore: STALE_BEFORE,
  });

  assert.deepEqual(
    selected.map((operation) => operation.operationId),
    [operationId(101), operationId(102)],
  );
  assert.deepEqual(selected[0].attempts, [
    {
      attemptNumber: 1,
      operationKey: 'recovery.000000000101',
      startedAt: OLD_LEASE,
      outcome: 'unknown',
    },
  ]);

  assert.equal(port.queries.length, 1);
  assert.equal(port.queries[0].take, 50);
});

test('an eligible origin still has to be due, and the cap defaults to fifty', async () => {
  const rows = [
    stored({ operationId: operationId(1), requestedAt: '2026-03-01T00:00:01.000Z', caseOrigin: PROVEN_WEB_CHAT, claimExpiresAt: STALE_BEFORE }),
    stored({ operationId: operationId(2), requestedAt: '2026-03-01T00:00:02.000Z', caseOrigin: PROVEN_WEB_CHAT, status: 'in_flight', claimExpiresAt: STALE_BEFORE }),
    stored({ operationId: operationId(3), requestedAt: '2026-03-01T00:00:03.000Z', caseOrigin: PROVEN_WEB_CHAT, claimExpiresAt: null }),
    // Still claimed: one millisecond past the stale boundary is not stale.
    stored({ operationId: operationId(4), requestedAt: '2026-03-01T00:00:04.000Z', caseOrigin: PROVEN_WEB_CHAT, claimExpiresAt: '2026-04-01T00:00:00.001Z' }),
    stored({ operationId: operationId(5), requestedAt: '2026-03-01T00:00:05.000Z', caseOrigin: PROVEN_WEB_CHAT, status: 'unknown', statusDetail: 'timeout_after_write' }),
    stored({ operationId: operationId(6), requestedAt: '2026-03-01T00:00:06.000Z', caseOrigin: PROVEN_WEB_CHAT, status: 'confirmed', statusDetail: 'reconciled', requiresReconciliation: true }),
    stored({ operationId: operationId(7), requestedAt: '2026-03-01T00:00:07.000Z', caseOrigin: PROVEN_WEB_CHAT, status: 'confirmed', statusDetail: 'reconciled' }),
  ];

  const port = recordingPort(rows);
  const operations = operationsFor(port);
  const selected = await operations.findRecoverable({ companyId: COMPANY, staleBefore: STALE_BEFORE });

  assert.deepEqual(
    selected.map((operation) => operation.operationId),
    [operationId(1), operationId(2), operationId(3), operationId(5), operationId(6)],
  );
  await operations.findRecoverable({ companyId: COMPANY, staleBefore: STALE_BEFORE, limit: 250 });
  assert.deepEqual(port.queries.map((query) => query.take), [50, 200]);
});
