/**
 * A disposable, loopback PostgreSQL for the migration and zero-write checks.
 *
 * The runner creates a schema of its own inside the configured database, applies the committed
 * migrations to it, and reads the business tables directly. No row is written by the rehearsal:
 * the analytics domain is evaluated in the same process while the business counts and the
 * fixture ledger digest are taken before and after, which is how "analytics altered no business
 * state" is demonstrated rather than asserted.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { API_DIR, ROOT, withSchema } from './env.mjs';
import { start } from '../../team/lib/harness.mjs';

const apiRequire = createRequire(join(API_DIR, 'package.json'));
const PRISMA_BIN = join(ROOT, 'packages/db/node_modules/.bin/prisma');

/** Business tables whose contents analytics must never change. */
const BUSINESS_TABLES = [
  'ServiceCase',
  'CaseMessage',
  'CaseParticipant',
  'CaseLinkedChannel',
  'VerificationRecord',
  'Operation',
  'OperationAttempt',
  'ActionProposalRecord',
  'ConfirmationRecord',
  'PolicyDecisionRecord',
  'ApprovalRecord',
  'HandoffRecord',
  'InboundDelivery',
  'AuditEventRecord',
  'CoordinationRun',
  'OutreachConsent',
  'OutreachDelivery',
  'OutreachEvidence',
  'OutreachPublication',
];

/** Tables the analytics migration is expected to add, in this schema. */
export const ANALYTICS_TABLES = [
  'AnalyticsAgreementVersion',
  'AnalyticsAssessment',
  'AnalyticsAssessmentReview',
  'AnalyticsBackfillRun',
  'AnalyticsCaptureCheckpoint',
  'AnalyticsChangeEvent',
  'AnalyticsCoachingProposal',
  'AnalyticsConfirmationBinding',
  'AnalyticsDeletionClock',
  'AnalyticsDeletionEpoch',
  'AnalyticsDeletionFence',
  'AnalyticsDispatchAuthorization',
  'AnalyticsEntitlement',
  'AnalyticsEvidenceLink',
  'AnalyticsHoldDisposition',
  'AnalyticsJob',
  'AnalyticsLifecycleEvent',
  'AnalyticsProposalReview',
  'AnalyticsProposalRevision',
  'AnalyticsReplyBasis',
  'AnalyticsResolutionHold',
  'AnalyticsRetentionSchedule',
  'AnalyticsRubricVersion',
  'AnalyticsShadowDecision',
  'AnalyticsSnapshot',
  'AnalyticsSubject',
  'AnalyticsSubjectGeneration',
  'AnalyticsTaxonomyVersion',
  'AnalyticsTopicAssignment',
  'AnalyticsTopicOverride',
  'AnalyticsTurnProvenance',
  'AnalyticsWorkItem',
];

export function prismaClient(url) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  return new PrismaClient({ datasources: { db: { url } } });
}

// Prisma takes the same advisory lock across schemas of one PostgreSQL database.
// Keep the migrations ordered while allowing the independently migrated fixtures to run in parallel.
let migrationQueue = Promise.resolve();

export function migrate(url, label) {
  const deployment = migrationQueue.then(async () => {
    const handle = start(label, PRISMA_BIN, ['migrate', 'deploy'], {
      cwd: join(ROOT, 'packages/db'),
      env: { DATABASE_URL: url },
    });
    await handle.exited;
    return { ok: handle.child.exitCode === 0, log: handle.log.join('').slice(-4_000) };
  });
  migrationQueue = deployment.then(() => undefined, () => undefined);
  return deployment;
}

async function tableNames(client, schema) {
  const rows = await client.$queryRawUnsafe(
    'select table_name from information_schema.tables where table_schema = $1',
    schema,
  );
  return new Set(rows.map((row) => row.table_name));
}

/** Row counts for the business tables that exist in this schema. */
export async function businessCounts(client, schema) {
  const present = await tableNames(client, schema);
  const counts = {};
  for (const table of BUSINESS_TABLES) {
    if (!present.has(table)) continue;
    const rows = await client.$queryRawUnsafe(`select count(*)::int as count from "${schema}"."${table}"`);
    counts[table] = rows[0]?.count ?? 0;
  }
  return counts;
}

export async function analyticsTableReport(client, schema) {
  const present = await tableNames(client, schema);
  return {
    expected: ANALYTICS_TABLES.length,
    present: ANALYTICS_TABLES.filter((table) => present.has(table)).length,
    missing: ANALYTICS_TABLES.filter((table) => !present.has(table)),
  };
}

export function schemaFor(run) {
  return `coach_${run}`;
}

export function schemaUrl(url, run) {
  return withSchema(url, schemaFor(run));
}
