/**
 * Inventory and backfill.
 *
 * The scan pages each source by its own primary key inside one company, durably
 * checkpointing after each page, so an interrupted sweep resumes from the last committed
 * page instead of restarting and instead of skipping rows. It never uses `updatedAt`, an
 * event time or a sequence maximum as a completeness cursor: a case written during the
 * scan may have a lower id than the cursor and is still seen, because capture has already
 * recorded it as a change.
 *
 * Running the sweep again is idempotent: a subject that already exists is left alone, so a
 * restart after a page boundary cannot duplicate an inventory row.
 */
import { randomUUID } from 'node:crypto';

import type { RepositoryContext, TransactionClient } from '../context.js';
import { contractViolation } from '../errors.js';

export interface BackfillSummary {
  readonly runId: string;
  readonly state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  readonly pagesCompleted: number;
  readonly casesScanned: number;
  readonly messagesScanned: number;
  readonly provisionalScanned: number;
  readonly casesComplete: boolean;
  readonly messagesComplete: boolean;
  readonly cursorCaseId: string | null;
  readonly cursorMessageId: string | null;
  readonly sourceCaseCount: number | null;
  readonly sourceMessageCount: number | null;
}

export interface InventoryCounts {
  readonly cases: number;
  readonly unlinkedMessages: number;
  readonly caseSubjects: number;
  readonly provisionalSubjects: number;
  readonly retiredProvisionalSubjects: number;
  readonly openHolds: number;
  readonly pendingWork: number;
  readonly unconsumedChanges: number;
}

export interface BackfillOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly runId?: string;
}

export interface AnalyticsInventory {
  /** One company-scoped primary-key sweep, resumable at a durable page checkpoint. */
  runBackfill(options?: BackfillOptions): Promise<BackfillSummary>;
  counts(): Promise<InventoryCounts>;
}

interface RunRow {
  readonly runId: string;
  readonly state: string;
  readonly cursorCaseId: string | null;
  readonly cursorMessageId: string | null;
  readonly pagesCompleted: number;
  readonly casesScanned: number;
  readonly messagesScanned: number;
  readonly provisionalScanned: number;
  readonly casesComplete: boolean;
  readonly messagesComplete: boolean;
  readonly sourceCaseCount: number | null;
  readonly sourceMessageCount: number | null;
}

const DEFAULT_PAGE_SIZE = 200;

const RUN_COLUMNS = `
  "runId", "state"::text AS "state", "cursorCaseId", "cursorMessageId",
  "pagesCompleted", "casesScanned", "messagesScanned", "provisionalScanned",
  "casesComplete", "messagesComplete", "sourceCaseCount", "sourceMessageCount"
`;

/**
 * Compare canonical ids in a single statement snapshot. Capture makes a concurrent committed
 * insert visible with its subject, including inserts behind a cursor. A gap forces that side to
 * restart from the beginning before completion can be recorded.
 */
export async function readInventoryReconciliation(tx: TransactionClient, companyId: string) {
  const [row] = await tx.$queryRaw<{
    cases: number; unlinked: number; missingCases: boolean; missingProvisionals: boolean;
  }[]>`
    WITH missing_cases AS (
      SELECT 1 FROM "ServiceCase" c
      WHERE c."companyId" = ${companyId}::uuid AND NOT EXISTS (
        SELECT 1 FROM "AnalyticsSubject" s
        WHERE s."companyId" = c."companyId" AND s."caseId" = c."caseId" AND s."retiredAt" IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM "AnalyticsDeletionFence" f WHERE f."companyId" = c."companyId"
          AND (f."scope" = 'company' OR (f."scope" = 'case' AND f."scopeId" = lower(c."caseId"::text)))
      )
    ), missing_provisionals AS (
      SELECT 1 FROM "CaseMessage" m
      WHERE m."companyId" = ${companyId}::uuid AND m."caseId" IS NULL AND m."direction" = 'inbound'
        AND NOT EXISTS (
          SELECT 1 FROM "AnalyticsSubject" s
          WHERE s."companyId" = m."companyId" AND s."messageId" = m."messageId" AND s."retiredAt" IS NULL
        ) AND NOT EXISTS (
          SELECT 1 FROM "AnalyticsDeletionFence" f WHERE f."companyId" = m."companyId" AND f."scope" = 'company'
        )
    )
    SELECT
      (SELECT count(*) FROM "ServiceCase" c WHERE c."companyId" = ${companyId}::uuid)::int AS "cases",
      (SELECT count(*) FROM "CaseMessage" m WHERE m."companyId" = ${companyId}::uuid
        AND m."caseId" IS NULL AND m."direction" = 'inbound')::int AS "unlinked",
      EXISTS (SELECT 1 FROM missing_cases) AS "missingCases",
      EXISTS (SELECT 1 FROM missing_provisionals) AS "missingProvisionals"
  `;
  if (row === undefined) throw contractViolation('inventory reconciliation did not return its source population');
  return row;
}

export function createInventory(context: RepositoryContext): AnalyticsInventory {
  const companyId = context.companyId;

  async function ensureRun(runId: string | undefined): Promise<RunRow> {
    if (runId !== undefined) {
      const existing = await context.tx.$queryRawUnsafe<RunRow[]>(
        `SELECT ${RUN_COLUMNS} FROM "AnalyticsBackfillRun"
         WHERE "companyId" = $1::uuid AND "runId" = $2::uuid`,
        companyId,
        runId,
      );
      const row = existing[0];
      if (row === undefined) {
        throw contractViolation('the backfill run does not exist in this company', { runId });
      }
      return row;
    }
    const open = await context.tx.$queryRawUnsafe<RunRow[]>(
      `SELECT ${RUN_COLUMNS} FROM "AnalyticsBackfillRun"
       WHERE "companyId" = $1::uuid AND "state" IN ('pending', 'running')
       ORDER BY "startedAt" DESC
       LIMIT 1`,
      companyId,
    );
    if (open[0] !== undefined) return open[0];

    const now = context.clock();
    const created = randomUUID();
    await context.tx.$queryRaw`
      INSERT INTO "AnalyticsBackfillRun" (
        "runId", "companyId", "kind", "state", "pagesCompleted", "casesScanned",
        "messagesScanned", "provisionalScanned", "casesComplete", "messagesComplete",
        "startedAt", "updatedAt"
      ) VALUES (
        ${created}::uuid, ${companyId}::uuid, 'inventory_primary_key_sweep', 'running', 0, 0, 0, 0,
        false, false, ${now}::timestamptz, ${now}::timestamptz
      )
    `;
    return {
      runId: created,
      state: 'running',
      cursorCaseId: null,
      cursorMessageId: null,
      pagesCompleted: 0,
      casesScanned: 0,
      messagesScanned: 0,
      provisionalScanned: 0,
      casesComplete: false,
      messagesComplete: false,
      sourceCaseCount: null,
      sourceMessageCount: null,
    };
  }

  /**
   * Make a freshly inventoried page due for evaluation.
   *
   * A subject created by a scan has no captured change behind it, so without this it would
   * sit in the inventory with no work item and never be scored or reported as pending. The
   * insert is keyed on the work item's own uniqueness, so replaying a page is a no-op.
   */
  async function enqueueWorkForPage(page: {
    readonly kind: 'case' | 'provisional';
    readonly from: string | null;
    readonly to: string;
  }): Promise<void> {
    const components = page.kind === 'case' ? ['qa', 'topic', 'eligibility'] : ['qa', 'topic'];
    const now = context.clock();
    await context.tx.$queryRaw`
      INSERT INTO "AnalyticsWorkItem" (
        "workItemId", "companyId", "subjectId", "component", "state", "generation",
        "attemptCount", "maxAttempts", "nextEligibleAt", "createdAt", "updatedAt"
      )
      SELECT gen_random_uuid(), s."companyId", s."subjectId",
             component::"AnalyticsComponent", 'pending', s."sourceGeneration",
             0, 5, ${now}::timestamptz, ${now}::timestamptz, ${now}::timestamptz
      FROM "AnalyticsSubject" s
      CROSS JOIN unnest(${components}::text[]) AS component
      WHERE s."companyId" = ${companyId}::uuid
        AND s."subjectKind" = ${page.kind}::"AnalyticsSubjectKind"
        AND (${page.from}::uuid IS NULL OR coalesce(s."caseId", s."messageId") > ${page.from}::uuid)
        AND coalesce(s."caseId", s."messageId") <= ${page.to}::uuid
      ON CONFLICT ("companyId", "subjectId", "component") DO NOTHING
    `;
  }

  return {
    async runBackfill(options: BackfillOptions = {}): Promise<BackfillSummary> {
      const pageSize = Math.min(Math.max(options.pageSize ?? DEFAULT_PAGE_SIZE, 1), 1_000);
      const maxPages = Math.min(Math.max(options.maxPages ?? 4, 1), 50);
      // Resume one durable checkpoint even if two maintenance processes wake together.
      await context.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`analytics_inventory:${companyId}`}, 0))`;
      let run = await ensureRun(options.runId);
      if (run.state === 'completed') return toSummary(run);

      let pages = 0;
      while (pages < maxPages && !(run.casesComplete && run.messagesComplete)) {
        const now = context.clock();
        let advanced = false;

        if (!run.casesComplete) {
          const page = await context.tx.$queryRaw<{ caseId: string }[]>`
            SELECT c."caseId"
            FROM "ServiceCase" c
            WHERE c."companyId" = ${companyId}::uuid
              AND (${run.cursorCaseId ?? null}::uuid IS NULL OR c."caseId" > ${run.cursorCaseId ?? null}::uuid)
            ORDER BY c."caseId"
            LIMIT ${pageSize}
          `;
          if (page.length === 0) {
            run = { ...run, casesComplete: true };
          } else {
            const cursor = page[page.length - 1].caseId;
            // A case whose sources were deleted or expired is not re-inventoried: a later
            // sweep must not reconstitute the ticket a deletion epoch removed, and the
            // subject keeps the epoch that fences any work queued before it.
            await context.tx.$queryRaw`
              INSERT INTO "AnalyticsSubject" (
                "subjectId", "companyId", "subjectKind", "caseId", "messageId", "channel",
                "caseCreatedAt", "firstSeenAt", "discoveredBy", "sourceGeneration",
                "deletionEpoch", "lastChangedAt", "createdAt"
              )
              SELECT gen_random_uuid(), c."companyId", 'case', c."caseId", NULL, c."primaryChannel",
                     c."createdAt", ${now}::timestamptz, 'backfill', 1,
                     coalesce((
                       SELECT max(d."epoch") FROM "AnalyticsDeletionFence" d
                       WHERE d."companyId" = c."companyId"
                         AND (d."scope" = 'company'
                           OR (d."scope" = 'case' AND d."scopeId" = c."caseId"::text))
                     ), 0),
                     ${now}::timestamptz, ${now}::timestamptz
              FROM "ServiceCase" c
              WHERE c."companyId" = ${companyId}::uuid
                AND (${run.cursorCaseId ?? null}::uuid IS NULL OR c."caseId" > ${run.cursorCaseId ?? null}::uuid)
                AND c."caseId" <= ${cursor}::uuid
                AND NOT EXISTS (
                  SELECT 1 FROM "AnalyticsDeletionFence" d
                  WHERE d."companyId" = c."companyId"
                    AND (d."scope" = 'company'
                      OR (d."scope" = 'case' AND d."scopeId" = c."caseId"::text))
                )
              ORDER BY c."caseId"
              ON CONFLICT DO NOTHING
            `;
            await enqueueWorkForPage({ kind: 'case', from: run.cursorCaseId, to: cursor });
            run = { ...run, cursorCaseId: cursor, casesScanned: run.casesScanned + page.length };
            advanced = true;
          }
        } else if (!run.messagesComplete) {
          const page = await context.tx.$queryRaw<{ messageId: string }[]>`
            SELECT m."messageId"
            FROM "CaseMessage" m
            WHERE m."companyId" = ${companyId}::uuid
              AND m."caseId" IS NULL
              AND m."direction" = 'inbound'
              AND (${run.cursorMessageId ?? null}::uuid IS NULL OR m."messageId" > ${run.cursorMessageId ?? null}::uuid)
            ORDER BY m."messageId"
            LIMIT ${pageSize}
          `;
          if (page.length === 0) {
            run = { ...run, messagesComplete: true };
          } else {
            const cursor = page[page.length - 1].messageId;
            await context.tx.$queryRaw`
              INSERT INTO "AnalyticsSubject" (
                "subjectId", "companyId", "subjectKind", "caseId", "messageId", "channel",
                "caseCreatedAt", "firstSeenAt", "discoveredBy", "sourceGeneration",
                "deletionEpoch", "lastChangedAt", "createdAt"
              )
              SELECT gen_random_uuid(), m."companyId", 'provisional', NULL, m."messageId", m."channel",
                     NULL, ${now}::timestamptz, 'provisional', 1,
                     coalesce((
                       SELECT max(d."epoch") FROM "AnalyticsDeletionFence" d
                       WHERE d."companyId" = m."companyId"
                         AND (d."scope" = 'company'
                           OR (d."scope" = 'subject' AND d."scopeId" = m."messageId"::text))
                     ), 0),
                     ${now}::timestamptz, ${now}::timestamptz
              FROM "CaseMessage" m
              WHERE m."companyId" = ${companyId}::uuid
                AND m."caseId" IS NULL
                AND m."direction" = 'inbound'
                AND (${run.cursorMessageId ?? null}::uuid IS NULL OR m."messageId" > ${run.cursorMessageId ?? null}::uuid)
                AND m."messageId" <= ${cursor}::uuid
                AND NOT EXISTS (
                  SELECT 1 FROM "AnalyticsDeletionFence" d
                  WHERE d."companyId" = m."companyId"
                    AND (d."scope" = 'company'
                      OR (d."scope" = 'subject' AND d."scopeId" = m."messageId"::text))
                )
              ORDER BY m."messageId"
              ON CONFLICT DO NOTHING
            `;
            await enqueueWorkForPage({ kind: 'provisional', from: run.cursorMessageId, to: cursor });
            run = {
              ...run,
              cursorMessageId: cursor,
              messagesScanned: run.messagesScanned + page.length,
              provisionalScanned: run.provisionalScanned + page.length,
            };
            advanced = true;
          }
        }

        const source = await readInventoryReconciliation(context.tx, companyId);
        if (run.casesComplete && run.messagesComplete) {
          if (source.missingCases) run = { ...run, casesComplete: false, cursorCaseId: null, casesScanned: 0 };
          if (source.missingProvisionals) run = {
            ...run, messagesComplete: false, cursorMessageId: null, messagesScanned: 0, provisionalScanned: 0,
          };
        }
        const finished = run.casesComplete && run.messagesComplete;
        run = {
          ...run,
          state: finished ? 'completed' : 'running',
          pagesCompleted: run.pagesCompleted + (advanced ? 1 : 0),
          sourceCaseCount: source.cases,
          sourceMessageCount: source.unlinked,
        };
        await context.tx.$queryRaw`
          UPDATE "AnalyticsBackfillRun"
          SET "state" = ${run.state}::"AnalyticsJobState",
              "cursorCaseId" = ${run.cursorCaseId}::uuid,
              "cursorMessageId" = ${run.cursorMessageId}::uuid,
              "pagesCompleted" = ${run.pagesCompleted},
              "casesScanned" = ${run.casesScanned},
              "messagesScanned" = ${run.messagesScanned},
              "provisionalScanned" = ${run.provisionalScanned},
              "casesComplete" = ${run.casesComplete},
              "messagesComplete" = ${run.messagesComplete},
              "sourceCaseCount" = ${run.sourceCaseCount},
              "sourceMessageCount" = ${run.sourceMessageCount},
              "completedAt" = ${finished ? now : null}::timestamptz,
              "updatedAt" = ${now}::timestamptz
          WHERE "companyId" = ${companyId}::uuid AND "runId" = ${run.runId}::uuid
        `;
        pages += 1;
      }
      return toSummary(run);
    },

    async counts(): Promise<InventoryCounts> {
      const rows = await context.tx.$queryRaw<
        {
          cases: bigint;
          unlinked: bigint;
          caseSubjects: bigint;
          provisional: bigint;
          retired: bigint;
          holds: bigint;
          work: bigint;
          changes: bigint;
        }[]
      >`
        SELECT
          (SELECT count(*) FROM "ServiceCase" c WHERE c."companyId" = ${companyId}::uuid)::bigint AS "cases",
          (SELECT count(*) FROM "CaseMessage" m
             WHERE m."companyId" = ${companyId}::uuid AND m."caseId" IS NULL
               AND m."direction" = 'inbound')::bigint AS "unlinked",
          (SELECT count(*) FROM "AnalyticsSubject" s WHERE s."companyId" = ${companyId}::uuid AND s."subjectKind" = 'case')::bigint AS "caseSubjects",
          (SELECT count(*) FROM "AnalyticsSubject" s
             JOIN "CaseMessage" m ON m."companyId" = s."companyId" AND m."messageId" = s."messageId"
             WHERE s."companyId" = ${companyId}::uuid
               AND s."subjectKind" = 'provisional'
               AND s."retiredAt" IS NULL
               AND m."caseId" IS NULL
               AND m."direction" = 'inbound')::bigint AS "provisional",
          (SELECT count(*) FROM "AnalyticsSubject" s WHERE s."companyId" = ${companyId}::uuid AND s."retiredAt" IS NOT NULL)::bigint AS "retired",
          (SELECT count(*) FROM "AnalyticsResolutionHold" h WHERE h."companyId" = ${companyId}::uuid AND h."state" = 'open')::bigint AS "holds",
          (SELECT count(*) FROM "AnalyticsWorkItem" w WHERE w."companyId" = ${companyId}::uuid AND w."state" IN ('pending', 'claimed', 'retrying'))::bigint AS "work",
          (SELECT count(*) FROM "AnalyticsChangeEvent" e WHERE e."companyId" = ${companyId}::uuid AND e."consumedAt" IS NULL)::bigint AS "changes"
      `;
      const row = rows[0];
      return {
        cases: Number(row?.cases ?? 0n),
        unlinkedMessages: Number(row?.unlinked ?? 0n),
        caseSubjects: Number(row?.caseSubjects ?? 0n),
        provisionalSubjects: Number(row?.provisional ?? 0n),
        retiredProvisionalSubjects: Number(row?.retired ?? 0n),
        openHolds: Number(row?.holds ?? 0n),
        pendingWork: Number(row?.work ?? 0n),
        unconsumedChanges: Number(row?.changes ?? 0n),
      };
    },
  };
}

/** The durable fields of one sweep, as a report or a maintenance log reads them. */
function toSummary(run: RunRow): BackfillSummary {
  const state: BackfillSummary['state'] =
    run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled'
      ? run.state
      : run.state === 'pending'
        ? 'pending'
        : 'running';
  return {
    runId: run.runId,
    state,
    pagesCompleted: run.pagesCompleted,
    casesScanned: run.casesScanned,
    messagesScanned: run.messagesScanned,
    provisionalScanned: run.provisionalScanned,
    casesComplete: run.casesComplete,
    messagesComplete: run.messagesComplete,
    cursorCaseId: run.cursorCaseId,
    cursorMessageId: run.cursorMessageId,
    sourceCaseCount: run.sourceCaseCount,
    sourceMessageCount: run.sourceMessageCount,
  };
}
