/**
 * The change journal the evaluator consumes.
 *
 * Capture is written by the database in the writer's own transaction. Event ids come from
 * a sequence, so an id is allocated before its row commits: a lower id can become visible
 * after a higher one, and a transaction can leave several events behind. Consumption is
 * therefore recorded per event, on the exact ids a worker reported, and the update is
 * idempotent. Nothing here treats an id, a maximum or a timestamp as "everything before
 * this has been processed": a watermark would let an event that allocated a lower id and
 * committed later escape without ever being read.
 */
import type { AnalyticsSourceChange } from '@teekirol/shared-types';

import { type RepositoryContext } from '../context.js';
import { toIso } from '../contract.js';
import { contractViolation } from '../errors.js';
import { toSourceChange, type ChangeRow } from './records.js';

export interface AnalyticsConsumptionProgress {
  /** Events consumed at least once. */
  readonly consumed: number;
  /** Events not consumed yet, which includes events from uncommitted writers. */
  readonly outstanding: number;
  /** The greatest id consumed so far. Diagnostic only: it is not a completeness cursor. */
  readonly greatestConsumedEventId: string | null;
  readonly updatedAt: string | null;
}

export interface AnalyticsChangeJournal {
  /** Unconsumed changes, in allocation order. Ordering only: it proves no completeness. */
  listOutstanding(limit?: number): Promise<AnalyticsSourceChange[]>;
  /**
   * Consume exactly these events. A repeated call for an id already consumed is a no-op,
   * so an interrupted worker can retry the same page safely.
   */
  markConsumed(eventIds: readonly string[], at: string): Promise<number>;
  readProgress(): Promise<AnalyticsConsumptionProgress>;
}

const EVENT_ID = /^[0-9]{1,20}$/;

export function createChangeJournal(context: RepositoryContext): AnalyticsChangeJournal {
  return {
    async listOutstanding(limit = 200): Promise<AnalyticsSourceChange[]> {
      const rows = await context.tx.$queryRaw<ChangeRow[]>`
        SELECT "eventId", "companyId", "eventKey", "kind"::text AS "kind", "operation"::text AS "operation",
               "sourceId", "sourceVersion", "caseId", "messageId", "caseIdOld", "caseIdNew",
               "statusOld", "statusNew", "payload", "occurredAt", "recordedAt"
        FROM "AnalyticsChangeEvent"
        WHERE "companyId" = ${context.companyId}::uuid AND "consumedAt" IS NULL
        ORDER BY "eventId", "eventKey"
        LIMIT ${limit}
      `;
      return rows.map(toSourceChange);
    },

    async markConsumed(eventIds: readonly string[], at: string): Promise<number> {
      if (eventIds.length === 0) return 0;
      for (const eventId of eventIds) {
        if (!EVENT_ID.test(eventId)) {
          throw contractViolation('a consumed event id is numeric', { eventId });
        }
      }
      const ids = [...new Set(eventIds)];
      // Ids are compared as bigints, never as an ordered range, so nothing below the page
      // is swept up on the worker's behalf.
      const consumed = await context.tx.$queryRaw<{ eventId: bigint }[]>`
        WITH requested AS (
          SELECT value::bigint AS "eventId" FROM unnest(${ids}::text[]) AS value
        )
        UPDATE "AnalyticsChangeEvent" e
        SET "consumedAt" = ${new Date(at)}::timestamptz
        FROM requested
        WHERE e."companyId" = ${context.companyId}::uuid
          AND e."eventId" = requested."eventId"
          AND e."consumedAt" IS NULL
        RETURNING e."eventId"
      `;
      if (consumed.length > 0) {
        const greatest = consumed
          .map((row) => row.eventId)
          .reduce((left, right) => (left > right ? left : right));
        await context.tx.$queryRaw`
          INSERT INTO "AnalyticsCaptureCheckpoint" ("companyId", "lastEventId", "updatedAt")
          VALUES (${context.companyId}::uuid, ${greatest}::bigint, ${new Date(at)}::timestamptz)
          ON CONFLICT ("companyId") DO UPDATE
            SET "lastEventId" = GREATEST("AnalyticsCaptureCheckpoint"."lastEventId", EXCLUDED."lastEventId"),
                "updatedAt" = EXCLUDED."updatedAt"
        `;
      }
      return consumed.length;
    },

    async readProgress() {
      const rows = await context.tx.$queryRaw<
        { consumed: bigint; outstanding: bigint; greatest: bigint | null; updatedAt: Date | null }[]
      >`
        SELECT
          (SELECT count(*) FROM "AnalyticsChangeEvent" e
            WHERE e."companyId" = ${context.companyId}::uuid AND e."consumedAt" IS NOT NULL)::bigint AS "consumed",
          (SELECT count(*) FROM "AnalyticsChangeEvent" e
            WHERE e."companyId" = ${context.companyId}::uuid AND e."consumedAt" IS NULL)::bigint AS "outstanding",
          (SELECT max(e."eventId") FROM "AnalyticsChangeEvent" e
            WHERE e."companyId" = ${context.companyId}::uuid AND e."consumedAt" IS NOT NULL) AS "greatest",
          (SELECT c."updatedAt" FROM "AnalyticsCaptureCheckpoint" c
            WHERE c."companyId" = ${context.companyId}::uuid) AS "updatedAt"
      `;
      const row = rows[0];
      return {
        consumed: Number(row?.consumed ?? 0n),
        outstanding: Number(row?.outstanding ?? 0n),
        greatestConsumedEventId: row?.greatest === null || row?.greatest === undefined ? null : row.greatest.toString(),
        updatedAt: row?.updatedAt === null || row?.updatedAt === undefined ? null : toIso(row.updatedAt),
      };
    },
  };
}
