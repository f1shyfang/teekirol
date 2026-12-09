/**
 * Retention and deletion.
 *
 * A finding lives only as long as its source. Expiry removes the citation, marks the
 * derived input dirty, withdraws an eligibility unit whose proof is gone, and leaves only
 * non-identifying counts and audit tombstones. A deletion epoch fences work that was queued
 * before it, so a worker holding a pre-delete lease cannot publish evidence that no longer
 * exists.
 *
 * An epoch alone is not enough. A worker that claims after the epoch reads the new number, passes
 * every equality check, and can still derive the same finding from source rows that are present.
 * So recording a deletion also deletes the citations of the scoped subjects, settles the leases
 * that could still publish, and withdraws a unit that was positive. `readSubjectFence` is the
 * fail-closed read the evaluation store refuses a second scan with. Expiry stays a different fact
 * from deletion: a schedule that ran out is not a tombstone.
 */
import type { AnalyticsDeletionEpoch, AnalyticsRetention } from '@teekirol/shared-types';
import {
  analyticsDeletionEpochSchema,
  analyticsRetentionSchema,
  parametersDigest,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { toIso } from '../contract.js';
import { contractViolation } from '../errors.js';
import { recordCompanyChange } from './definitions.js';
import { appendLifecycleEvent, retractCurrentUnit } from './capture.js';

export interface EvidenceSweep {
  readonly expired: number;
  readonly retracted: number;
  readonly subjects: number;
}

/** A deletion epoch recorded for a scope that a subject falls inside. */
export type ExplicitDeletionScope = 'company' | 'case' | 'subject';

/**
 * What one subject's own deletion history says it may still read and publish.
 *
 * It is built from metadata that already exists: the subject row, the epoch log and the citation
 * rows. No new table, and nothing about the transcript itself.
 */
export interface SubjectDeletionFence {
  readonly subjectId: string;
  readonly caseId: string | null;
  readonly messageId: string | null;
  /** The epoch the subject row currently carries. */
  readonly deletionEpoch: number;
  /**
   * The highest explicit deletion epoch that covers the subject, or null.
   *
   * It is matched by scope rather than read from the subject row, so a subject discovered after
   * the deletion is fenced by the same tombstone.
   */
  readonly tombstoneEpoch: number | null;
  readonly tombstoneScope: ExplicitDeletionScope | null;
  readonly tombstoneReason: string | null;
  readonly tombstoneAt: string | null;
  /**
   * Source ids this subject already cited whose rows are deleted, lower-cased.
   *
   * A source on this list is gone, whether it expired on the tenant's schedule or was deleted. No
   * later scan may derive evidence from it again.
   */
  readonly deletedSourceIds: readonly string[];
}

/** A stable, opaque event id derived from what the fact is about. */
function deletionEventId(kind: string, parts: Readonly<Record<string, string>>): string {
  const hex = parametersDigest({ kind, ...parts }).replace('sha256:', '');
  const head = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
  return `${head}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface AnalyticsRetentionStore {
  /** The tenant's schedule, or null when none has been set (which fails closed). */
  getSchedule(): Promise<AnalyticsRetention | null>;
  setSchedule(input: {
    readonly sourceDays: number;
    readonly derivedDays: number;
    readonly auditDays: number;
  }): Promise<AnalyticsRetention>;
  /** Allocate the next deletion epoch and fence the subjects in its scope. */
  recordDeletionEpoch(input: {
    readonly scope: 'company' | 'case' | 'subject' | 'expired_sources';
    readonly scopeId?: string;
    readonly reason: string;
    readonly effectiveAt: string;
    readonly recordedAt: string;
  }): Promise<AnalyticsDeletionEpoch>;
  /** Mark expired citations as deleted and withdraw the units that rested on them. */
  sweepExpiredEvidence(input?: { readonly at?: string; readonly limit?: number }): Promise<EvidenceSweep>;
  /**
   * The fail-closed fence for one subject, or null when this company has no such subject.
   *
   * A reader asks this before it reads a source or publishes a finding: a subject under an
   * explicit tombstone has no readable source and no publishable finding, whatever epoch it
   * carries.
   */
  readSubjectFence(input: { readonly subjectId: string }): Promise<SubjectDeletionFence | null>;
}

export function createRetention(context: RepositoryContext): AnalyticsRetentionStore {
  const companyId = context.companyId;

  /**
   * The explicit deletion epoch covering one subject, or null.
   *
   * `expired_sources` is excluded on purpose: an expiry is the tenant's schedule running out, and
   * a later read of what is still retained is allowed. Only a named deletion is a tombstone.
   */
  async function tombstoneOf(subject: {
    readonly subjectId: string;
    readonly caseId: string | null;
  }): Promise<{
    readonly epoch: number;
    readonly scope: ExplicitDeletionScope;
    readonly reason: string;
    readonly effectiveAt: Date;
  } | null> {
    const rows = await context.tx.$queryRaw<
      { epoch: number; scope: ExplicitDeletionScope; reason: string; effectiveAt: Date }[]
    >`
      SELECT "epoch", "scope"::text AS "scope", "reason", "effectiveAt"
      FROM "AnalyticsDeletionEpoch"
      WHERE "companyId" = ${companyId}::uuid
        AND "scope" <> 'expired_sources'
        AND (
          "scope" = 'company'
          OR ("scope" = 'case' AND lower("scopeId") = lower(${subject.caseId}::text))
          OR ("scope" = 'subject' AND lower("scopeId") = lower(${subject.subjectId}::text))
        )
      ORDER BY "epoch" DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  return {
    async getSchedule() {
      const rows = await context.tx.$queryRaw<
        { companyId: string; sourceDays: number; derivedDays: number; auditDays: number; updatedAt: Date }[]
      >`
        SELECT "companyId", "sourceDays", "derivedDays", "auditDays", "updatedAt"
        FROM "AnalyticsRetentionSchedule"
        WHERE "companyId" = ${companyId}::uuid
      `;
      const row = rows[0];
      if (row === undefined) return null;
      return analyticsRetentionSchema.parse({
        companyId: row.companyId,
        sourceDays: row.sourceDays,
        derivedDays: row.derivedDays,
        auditDays: row.auditDays,
        updatedAt: toIso(row.updatedAt),
      });
    },

    async setSchedule(input) {
      const now = context.clock();
      const retention = analyticsRetentionSchema.parse({
        companyId,
        sourceDays: input.sourceDays,
        derivedDays: input.derivedDays,
        auditDays: input.auditDays,
        updatedAt: toIso(now),
      });
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsRetentionSchedule" ("companyId", "sourceDays", "derivedDays", "auditDays", "updatedAt")
        VALUES (
          ${companyId}::uuid, ${retention.sourceDays}, ${retention.derivedDays}, ${retention.auditDays},
          ${now}::timestamptz
        )
        ON CONFLICT ("companyId") DO UPDATE
          SET "sourceDays" = EXCLUDED."sourceDays",
              "derivedDays" = EXCLUDED."derivedDays",
              "auditDays" = EXCLUDED."auditDays",
              "updatedAt" = EXCLUDED."updatedAt"
      `;
      return retention;
    },

    async recordDeletionEpoch(input) {
      // One allocator per company, so two sweeps cannot mint the same epoch.
      // The lock function returns void, so the statement runs for its effect; it still takes
      // the transaction-scoped lock before the allocator reads the current maximum.
      await context.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 0))`;
      const rows = await context.tx.$queryRaw<{ next: number }[]>`
        SELECT (coalesce(max("epoch"), 0) + 1)::int AS "next"
        FROM "AnalyticsDeletionEpoch"
        WHERE "companyId" = ${companyId}::uuid
      `;
      const epoch = rows[0]?.next ?? 1;
      const event = analyticsDeletionEpochSchema.parse({
        companyId,
        epoch,
        scope: input.scope,
        ...(input.scopeId === undefined ? {} : { scopeId: input.scopeId }),
        reason: input.reason,
        effectiveAt: input.effectiveAt,
        recordedAt: input.recordedAt,
      });
      await context.tx.$queryRaw`
        INSERT INTO "AnalyticsDeletionEpoch" (
          "companyId", "epoch", "scope", "scopeId", "reason", "effectiveAt", "recordedAt"
        ) VALUES (
          ${companyId}::uuid, ${event.epoch}, ${event.scope}::"AnalyticsDeletionScope",
          ${event.scopeId ?? null}, ${event.reason},
          ${new Date(event.effectiveAt)}::timestamptz, ${new Date(event.recordedAt)}::timestamptz
        )
      `;

      // Fence the subjects in scope: their generation advances past this epoch, so a
      // queued worker that started earlier can no longer publish.
      if (event.scope === 'company') {
        await context.tx.$queryRaw`
          UPDATE "AnalyticsSubject"
          SET "deletionEpoch" = ${event.epoch}, "lastChangedAt" = ${new Date(event.recordedAt)}::timestamptz
          WHERE "companyId" = ${companyId}::uuid
        `;
      } else if (event.scope === 'case' && event.scopeId !== undefined) {
        await context.tx.$queryRaw`
          UPDATE "AnalyticsSubject"
          SET "deletionEpoch" = ${event.epoch}, "lastChangedAt" = ${new Date(event.recordedAt)}::timestamptz
          WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${event.scopeId}::uuid
        `;
      } else if (event.scope === 'subject' && event.scopeId !== undefined) {
        await context.tx.$queryRaw`
          UPDATE "AnalyticsSubject"
          SET "deletionEpoch" = ${event.epoch}, "lastChangedAt" = ${new Date(event.recordedAt)}::timestamptz
          WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${event.scopeId}::uuid
        `;
      } else if (event.scope === 'expired_sources') {
        // Only the subjects whose citations are gone are fenced: an expiry sweep may not
        // freeze the whole tenant's inventory.
        await context.tx.$queryRaw`
          UPDATE "AnalyticsSubject" s
          SET "deletionEpoch" = ${event.epoch}, "lastChangedAt" = ${new Date(event.recordedAt)}::timestamptz
          WHERE s."companyId" = ${companyId}::uuid
            AND EXISTS (
              SELECT 1 FROM "AnalyticsEvidenceLink" l
              WHERE l."companyId" = s."companyId" AND l."subjectId" = s."subjectId"
                AND l."deletedAt" IS NOT NULL
            )
        `;
      }
      // A deletion is not an expiry. The subject rows stay, so the cases stay in the inventory;
      // what goes is every citation of the deleted sources, the leases that could still publish
      // against them, and a unit that was positive only because a deleted source carried it.
      if (event.scope !== 'expired_sources') {
        const scopeId = event.scopeId ?? null;
        const fenced = await context.tx.$queryRaw<
          { subjectId: string; caseId: string | null; sourceGeneration: number }[]
        >`
          SELECT "subjectId", "caseId", "sourceGeneration"
          FROM "AnalyticsSubject"
          WHERE "companyId" = ${companyId}::uuid
            AND (
              ${event.scope}::text = 'company'
              OR (${event.scope}::text = 'case' AND "caseId" = ${scopeId}::uuid)
              OR (${event.scope}::text = 'subject' AND "subjectId" = ${scopeId}::uuid)
            )
        `;
        if (fenced.length > 0) {
          const at = new Date(event.effectiveAt);
          const recordedAt = new Date(event.recordedAt);
          const subjectIds = fenced.map((row) => row.subjectId);
          // The citation stops being a citation, conditionally: a replay must not move the instant
          // the source went. The expiry is clamped to the same instant, so the existing expiry
          // reads agree with the deletion instead of outliving it.
          await context.tx.$queryRaw`
            UPDATE "AnalyticsEvidenceLink"
            SET "deletedAt" = coalesce("deletedAt", ${at}::timestamptz),
                "expiresAt" = LEAST(coalesce("expiresAt", ${at}::timestamptz), ${at}::timestamptz),
                "spanStart" = NULL,
                "spanEnd" = NULL,
                "structured" = NULL
            WHERE "companyId" = ${companyId}::uuid
              AND "subjectId" = ANY(${subjectIds}::uuid[])
              AND "deletedAt" IS NULL
          `;
          // A lease won before the deletion cannot settle or publish: the item settles where it
          // stands, so the inventory reports the source as unavailable instead of retrying.
          await context.tx.$queryRaw`
            UPDATE "AnalyticsWorkItem"
            SET "state" = 'unscored'::"AnalyticsWorkState",
                "leaseToken" = NULL,
                "leaseExpiresAt" = NULL,
                "claimedBy" = NULL,
                "lastError" = 'source_unavailable',
                "nextEligibleAt" = NULL,
                "completedAt" = coalesce("completedAt", ${at}::timestamptz),
                "updatedAt" = ${recordedAt}::timestamptz
            WHERE "companyId" = ${companyId}::uuid
              AND "subjectId" = ANY(${subjectIds}::uuid[])
              AND "state" IN ('pending', 'claimed', 'retrying')
          `;
          // One audited retraction per case whose unit was positive. A provisional subject has no
          // case and no unit: it is fenced and nothing else.
          for (const row of fenced) {
            if (row.caseId === null) continue;
            await recordCompanyChange(context, {
              kind: 'lifecycle_changed',
              sourceId: row.subjectId,
              caseId: row.caseId,
              statusOld: 'retained',
              statusNew: 'deleted',
              payload: { epoch: event.epoch, scope: event.scope, reason: event.reason },
            });
            const withdrew = await retractCurrentUnit(context, {
              caseId: row.caseId,
              reference: row.subjectId,
              at,
              reasonCode: 'source_deleted',
              supersedingGeneration: row.sourceGeneration,
            });
            if (!withdrew) continue;
            await appendLifecycleEvent(context, {
              eventId: deletionEventId('source_deleted', {
                companyId,
                subjectId: row.subjectId,
              }),
              companyId,
              kind: 'source_deleted',
              subject: { kind: 'case', companyId, caseId: row.caseId },
              authority: 'retention_deletion',
              reasonCode: 'source_deleted',
              reason: `deletion epoch ${event.epoch}: ${event.reason}`.slice(0, 500),
              evidence: [],
              effectiveAt: event.effectiveAt,
              recordedAt: event.recordedAt,
              sourceGeneration: row.sourceGeneration,
            });
          }
        }
      }

      return event;
    },

    async sweepExpiredEvidence(input = {}): Promise<EvidenceSweep> {
      const at = input.at === undefined ? context.clock() : new Date(input.at);
      const limit = Math.min(Math.max(input.limit ?? 500, 1), 5_000);
      const expired = await context.tx.$queryRaw<{ evidenceId: string; subjectId: string }[]>`
        WITH due AS (
          SELECT "evidenceId"
          FROM "AnalyticsEvidenceLink"
          WHERE "companyId" = ${companyId}::uuid
            AND "deletedAt" IS NULL
            AND "expiresAt" IS NOT NULL
            AND "expiresAt" <= ${at}::timestamptz
          ORDER BY "expiresAt"
          LIMIT ${limit}
          FOR UPDATE
        )
        UPDATE "AnalyticsEvidenceLink" l
        SET "deletedAt" = ${at}::timestamptz,
            "spanStart" = NULL,
            "spanEnd" = NULL,
            "structured" = NULL
        FROM due
        WHERE l."evidenceId" = due."evidenceId"
        RETURNING l."evidenceId", l."subjectId"
      `;
      if (expired.length === 0) {
        return { expired: 0, retracted: 0, subjects: 0 };
      }

      const subjects = [...new Set(expired.map((row) => row.subjectId))];
      let retracted = 0;
      for (const subjectId of subjects) {
        const rows = await context.tx.$queryRaw<{ caseId: string | null; messageId: string | null }[]>`
          SELECT "caseId", "messageId" FROM "AnalyticsSubject"
          WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectId}::uuid
        `;
        const subject = rows[0];
        if (subject === undefined) continue;
        if (subject.caseId !== null) {
          await recordCompanyChange(context, {
            kind: 'evidence_expired',
            sourceId: subjectId,
            caseId: subject.caseId,
            statusOld: 'retained',
            statusNew: 'expired',
          });
          // The change advanced the subject's generation, so the retraction is a new
          // decision revision rather than a collision with the unit it withdraws.
          const generations = await context.tx.$queryRaw<{ sourceGeneration: number }[]>`
            SELECT "sourceGeneration" FROM "AnalyticsSubject"
            WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectId}::uuid
          `;
          const withdrew = await retractCurrentUnit(context, {
            caseId: subject.caseId,
            reference: subjectId,
            at,
            reasonCode: 'evidence_expired',
            supersedingGeneration: generations[0]?.sourceGeneration ?? 1,
          });
          if (withdrew) retracted += 1;
        } else {
          // A provisional subject has no case to dirty; it is fenced directly.
          await context.tx.$queryRaw`
            UPDATE "AnalyticsSubject"
            SET "sourceGeneration" = "sourceGeneration" + 1, "lastChangedAt" = ${at}::timestamptz
            WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectId}::uuid
          `;
          await context.tx.$queryRaw`
            UPDATE "AnalyticsWorkItem"
            SET "state" = 'pending', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
                "claimedBy" = NULL, "nextEligibleAt" = ${at}::timestamptz, "updatedAt" = ${at}::timestamptz
            WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectId}::uuid
          `;
        }
      }

      // A snapshot is an evidence copy: it expires with the sources it covers, and its
      // manifest goes with it so a later read cannot recover the deleted material.
      await context.tx.$queryRaw`
        UPDATE "AnalyticsSnapshot"
        SET "deletedAt" = ${at}::timestamptz,
            "manifest" = NULL,
            "lastMessageId" = NULL
        WHERE "companyId" = ${companyId}::uuid
          AND "deletedAt" IS NULL
          AND "expiresAt" IS NOT NULL
          AND "expiresAt" <= ${at}::timestamptz
      `;

      return { expired: expired.length, retracted, subjects: subjects.length };
    },

    async readSubjectFence(input): Promise<SubjectDeletionFence | null> {
      const subjects = await context.tx.$queryRaw<
        {
          subjectId: string;
          caseId: string | null;
          messageId: string | null;
          deletionEpoch: number;
        }[]
      >`
        SELECT "subjectId", "caseId", "messageId", "deletionEpoch"
        FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${input.subjectId}::uuid
      `;
      const subject = subjects[0];
      if (subject === undefined) return null;
      const tombstone = await tombstoneOf(subject);
      const deleted = await context.tx.$queryRaw<{ sourceId: string }[]>`
        SELECT DISTINCT lower("sourceId") AS "sourceId"
        FROM "AnalyticsEvidenceLink"
        WHERE "companyId" = ${companyId}::uuid
          AND "subjectId" = ${subject.subjectId}::uuid
          AND "deletedAt" IS NOT NULL
      `;
      return {
        subjectId: subject.subjectId,
        caseId: subject.caseId,
        messageId: subject.messageId,
        deletionEpoch: subject.deletionEpoch,
        tombstoneEpoch: tombstone === null ? null : tombstone.epoch,
        tombstoneScope: tombstone === null ? null : tombstone.scope,
        tombstoneReason: tombstone === null ? null : tombstone.reason,
        tombstoneAt: tombstone === null ? null : toIso(tombstone.effectiveAt),
        deletedSourceIds: deleted.map((row) => row.sourceId),
      };
    },
  };
}
