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
import { Prisma } from '@prisma/client';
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
  readonly snapshots: number;
}

/**
 * What one scrubbing pass rewrote.
 *
 * The counts are of rows a reader can no longer take detail out of, not of rows deleted: the
 * record stays where it is so an operator can see that a result existed.
 */
export interface ProjectionScrub {
  /** Published QA results whose total is withheld and whose findings lost their citations. */
  readonly assessments: number;
  /** Topic assignments whose copied phrase and span were dropped, keeping their topic ids. */
  readonly assignments: number;
  /** Draft revisions whose indivisible text and evidence were replaced by the restriction. */
  readonly revisions: number;
  /** Proposal reviews whose rationale went with the draft they decided. */
  readonly reviews: number;
  /** Proposals moved to `superseded` because the draft they carry can no longer be shown. */
  readonly proposals: number;
}

/**
 * The sentence a scrubbed projection carries instead of text it can no longer support.
 *
 * It states the restriction and nothing else. Every scrubbed field gets the same sentence, so a
 * reader cannot tell from the text which case or turn the draft was about.
 */
const EVIDENCE_WITHHELD = 'The evidence this record reviewed is no longer retained.';

/**
 * The citation sources that carry a positive eligibility decision's own proof.
 *
 * A unit rests on the dispatch that authorised the write, the operation that applied it, the
 * confirmation that bound the parameters and the resolution it matched. QA and Topics cite the
 * same case for their own reasons, so their expiry is not this decision's loss.
 */
const PROOF_SOURCES: ReadonlySet<string> = new Set([
  'dispatch_authorization',
  'operation',
  'confirmation',
  'lifecycle_event',
]);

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
   * Rewrite the persisted projections that still describe a source this tenant no longer holds.
   *
   * The sweep and an explicit deletion both call it, so a deletion reaches the same scrubbing even
   * when no sweep runs first. It is idempotent: a scrubbed row no longer cites the lost source, so
   * a second run over the same subjects changes nothing. Nothing here reads or writes a raw
   * business row: the case and the citation a projection already carries are the whole scope.
   */
  scrubLostProjections(input?: {
    readonly at?: string;
    readonly subjectIds?: readonly string[];
    readonly limit?: number;
  }): Promise<ProjectionScrub>;
  /**
   * The fail-closed fence for one subject, or null when this company has no such subject.
   *
   * A reader asks this before it reads a source or publishes a finding: a subject under an
   * explicit tombstone has no readable source and no publishable finding, whatever epoch it
   * carries.
   */
  readSubjectFence(input: { readonly subjectId: string }): Promise<SubjectDeletionFence | null>;
  sweepExpiredAudit(input?: { readonly at?: string; readonly limit?: number }): Promise<number>;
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
    readonly reason: string | null;
    readonly effectiveAt: Date | null;
  } | null> {
    const rows = await context.tx.$queryRaw<
      { epoch: number; scope: ExplicitDeletionScope; reason: string | null; effectiveAt: Date | null }[]
    >`
      SELECT f."epoch", f."scope"::text AS "scope", d."reason", d."effectiveAt"
      FROM "AnalyticsDeletionFence" f
      LEFT JOIN "AnalyticsDeletionEpoch" d USING ("companyId", "epoch")
      WHERE f."companyId" = ${companyId}::uuid
        AND (
          f."scope" = 'company'
          OR (f."scope" = 'case' AND f."scopeId" = lower(${subject.caseId}::text))
          OR (f."scope" = 'subject' AND f."scopeId" = lower(${subject.subjectId}::text))
        )
      ORDER BY f."epoch" DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  /**
   * The independent proof one current positive decision rests on, or null when it has no unit.
   *
   * Read from the decision the entitlement points at, so it is the proof of *this* revision and not
   * of whatever the case looked like later. A decision that cites no dispatch or confirmation names
   * no proof, and an unexplained positive unit is treated as unprovable by its caller.
   */
  async function currentProofOf(caseId: string): Promise<ReadonlySet<string> | null> {
    const rows = await context.tx.$queryRaw<{ authority: unknown }[]>`
      SELECT d."authority"
      FROM "AnalyticsEntitlement" e
      JOIN "AnalyticsShadowDecision" d
        ON d."companyId" = e."companyId" AND d."decisionId" = e."currentDecisionId"
      WHERE e."companyId" = ${companyId}::uuid AND e."caseId" = ${caseId}::uuid
        AND e."state" = 'eligible' AND e."unitCount" = 1
      LIMIT 1
    `;
    const authority = rows[0]?.authority;
    if (authority === null || typeof authority !== 'object') return null;
    const proof = new Set<string>();
    for (const key of ['dispatchAuthorizationId', 'confirmationId', 'operationId']) {
      const value = (authority as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.length > 0) proof.add(value.toLowerCase());
    }
    return proof;
  }

  /**
   * Whether an expiry took away the proof the case's current unit rests on.
   *
   * QA and Topics cite the same case messages and operations for their own reasons. When only those
   * citations expired, the unit is untouched: the derived detail shrank and the raw proof is still
   * held, so withdrawing the unit would report a loss that did not happen. A citation of the
   * dispatch, the operation, the confirmation or a resolution event is the unit's own proof, and
   * losing one withdraws it.
   */
  async function lostProofFor(
    caseId: string,
    lost: readonly { readonly source: string; readonly sourceId: string }[],
  ): Promise<boolean> {
    const relevant = lost.filter((row) => PROOF_SOURCES.has(row.source));
    if (relevant.length === 0) return false;
    // A resolution event is the case's own transition, cited by an id the decision does not carry,
    // so any lost lifecycle citation of this case is proof the unit can no longer show.
    if (relevant.some((row) => row.source === 'lifecycle_event')) return true;
    const proof = await currentProofOf(caseId);
    if (proof === null || proof.size === 0) return true;
    return relevant.some((row) => proof.has(row.sourceId.toLowerCase()));
  }

  /**
   * Rewrite the stored projections that still carry detail from evidence this tenant no longer holds.
   *
   * Each step is one bounded, tenant-scoped statement over a small CTE, and each is idempotent: it
   * targets rows that still cite a lost source, so a scrubbed row is never matched again. Nothing
   * here reads a message, an operation, a provider row or a raw business table — a projection is
   * matched against the citations it already stored, and rewritten in place.
   */
  async function scrubProjections(input: {
    readonly at?: string;
    readonly subjectIds?: readonly string[];
    readonly limit?: number;
  }): Promise<ProjectionScrub> {
    const at = input.at === undefined ? context.clock() : new Date(input.at);
    const limit = Math.min(Math.max(input.limit ?? 200, 1), 1_000);
    const subjects: string[] | null =
      input.subjectIds === undefined ? null : [...new Set(input.subjectIds)].slice(0, limit);
    // Limit the updated projections rather than the candidate tombstones: an old tombstone
    // may be the first key forever, but it cannot starve newer affected projections.

    // 1. A published QA result that rested on a lost citation has no total to publish: the number
    //    was computed from a source that is gone, so it is withheld rather than shown as current.
    //    Every citation that is gone leaves its finding, and a scored finding with nothing left to
    //    cite becomes `unknown` with `source_expired` instead of keeping a score nobody can check.
    const assessments = await context.tx.$executeRaw`
      WITH lost AS (
        SELECT DISTINCT l."subjectId" AS "subjectId", lower(l."sourceId") AS "sourceId"
        FROM "AnalyticsEvidenceLink" l
        WHERE l."companyId" = ${companyId}::uuid
          AND (l."deletedAt" IS NOT NULL OR (l."expiresAt" IS NOT NULL AND l."expiresAt" <= ${at}::timestamptz))
          AND (${subjects}::uuid[] IS NULL OR l."subjectId" = ANY(${subjects}::uuid[]))
      ),
      due AS (
        SELECT a."assessmentId", a."subjectId"
        FROM "AnalyticsAssessment" a
        WHERE a."companyId" = ${companyId}::uuid
          AND a."state" = 'published'
          AND (${subjects}::uuid[] IS NULL OR a."subjectId" = ANY(${subjects}::uuid[]))
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(a."findings") AS f("finding")
            CROSS JOIN LATERAL jsonb_array_elements(coalesce(f."finding"->'evidence', '[]'::jsonb)) AS c("pointer")
            JOIN lost ON lost."subjectId" = a."subjectId"
                     AND lost."sourceId" = lower(c."pointer"->>'sourceId')
          )
        ORDER BY a."evaluatedAt", a."assessmentId"
        LIMIT ${limit}
        FOR UPDATE OF a
      )
      UPDATE "AnalyticsAssessment" a
      SET "totalState" = 'unscored'::"AnalyticsTotalState",
          "totalTenths" = NULL,
          "unscoredReason" = 'source_expired',
          "findings" = (
            SELECT jsonb_agg(
              CASE
                WHEN f."finding"->>'state' <> 'scored' THEN f."finding" || jsonb_build_object('evidence', kept."evidence")
                WHEN jsonb_array_length(kept."evidence") = 0 THEN
                  (f."finding" - 'score' - 'evidence')
                    || jsonb_build_object('state', 'unknown', 'reason', 'source_expired', 'evidence', '[]'::jsonb)
                ELSE f."finding" || jsonb_build_object('evidence', kept."evidence")
              END
              ORDER BY f."ordinality"
            )
            FROM jsonb_array_elements(a."findings") WITH ORDINALITY AS f("finding", "ordinality")
            CROSS JOIN LATERAL (
              SELECT coalesce(jsonb_agg(c."pointer" ORDER BY c."ordinality"), '[]'::jsonb) AS "evidence"
              FROM jsonb_array_elements(coalesce(f."finding"->'evidence', '[]'::jsonb))
                   WITH ORDINALITY AS c("pointer", "ordinality")
              WHERE NOT EXISTS (
                SELECT 1 FROM lost
                WHERE lost."subjectId" = due."subjectId"
                  AND lost."sourceId" = lower(c."pointer"->>'sourceId')
              )
            ) AS kept
          )
      FROM due
      WHERE a."companyId" = ${companyId}::uuid AND a."assessmentId" = due."assessmentId"
    `;

    // 2. A topic assignment copies the phrase it matched and its span out of one message. The topic
    //    ids and the candidate count are aggregates; the phrase is the customer's own words, so it
    //    goes when the message behind it does.
    const assignments = await context.tx.$executeRaw`
      WITH lost AS (
        SELECT DISTINCT l."subjectId" AS "subjectId"
        FROM "AnalyticsEvidenceLink" l
        WHERE l."companyId" = ${companyId}::uuid
          AND l."source" = 'case_message'
          AND (l."deletedAt" IS NOT NULL OR (l."expiresAt" IS NOT NULL AND l."expiresAt" <= ${at}::timestamptz))
          AND (${subjects}::uuid[] IS NULL OR l."subjectId" = ANY(${subjects}::uuid[]))
      ),
      due AS (
        SELECT a."assignmentId"
        FROM "AnalyticsTopicAssignment" a
        JOIN lost ON lost."subjectId" = a."subjectId"
        WHERE a."companyId" = ${companyId}::uuid
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(a."candidates") AS c("candidate")
            WHERE c."candidate" ? 'phrase' OR c."candidate" ? 'span'
          )
        ORDER BY a."assignedAt", a."assignmentId"
        LIMIT ${limit}
        FOR UPDATE OF a
      )
      UPDATE "AnalyticsTopicAssignment" a
      SET "candidates" = (
        SELECT jsonb_agg(jsonb_build_object('topicId', c."candidate"->'topicId') ORDER BY c."ordinality")
        FROM jsonb_array_elements(a."candidates") WITH ORDINALITY AS c("candidate", "ordinality")
      )
      FROM due
      WHERE a."companyId" = ${companyId}::uuid AND a."assignmentId" = due."assignmentId"
    `;

    // 3. A draft is indivisible: it argues one pattern across several cases, so it cannot be shown
    //    in part. When one of the cases it cites lost a source, the editorial text goes whole and
    //    the evidence becomes one restriction marker per cited case — the case boundary it already
    //    carries, so no case is lent another's support.
    const revisions = await context.tx.$executeRaw`
      WITH lost AS (
        SELECT DISTINCT lower(l."sourceId") AS "sourceId", s."caseId" AS "caseId"
        FROM "AnalyticsEvidenceLink" l
        JOIN "AnalyticsSubject" s ON s."companyId" = l."companyId" AND s."subjectId" = l."subjectId"
        WHERE l."companyId" = ${companyId}::uuid
          AND (l."deletedAt" IS NOT NULL OR (l."expiresAt" IS NOT NULL AND l."expiresAt" <= ${at}::timestamptz))
          AND (${subjects}::uuid[] IS NULL OR l."subjectId" = ANY(${subjects}::uuid[]))
      ),
      due AS (
        SELECT r."proposalId", r."revision", r."supportingCases"
        FROM "AnalyticsProposalRevision" r
        WHERE r."companyId" = ${companyId}::uuid
          AND NOT (r."evidence" @> '[{"sourceVersion": "restricted"}]'::jsonb)
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(r."evidence") AS c("pointer")
            JOIN lost ON lost."sourceId" = lower(c."pointer"->>'sourceId')
                     AND lost."caseId" IS NOT NULL
                     AND lower(lost."caseId"::text) = lower(c."pointer"->>'caseId')
          )
        ORDER BY r."createdAt", r."proposalId", r."revision"
        LIMIT ${limit}
        FOR UPDATE OF r
      )
      UPDATE "AnalyticsProposalRevision" r
      SET "observedPattern" = ${EVIDENCE_WITHHELD},
          "baseline" = ${EVIDENCE_WITHHELD},
          "recommendation" = ${EVIDENCE_WITHHELD},
          "trialMetric" = ${EVIDENCE_WITHHELD},
          "limitations" = ${EVIDENCE_WITHHELD},
          "evidence" = (
            SELECT jsonb_agg(
              jsonb_build_object(
                'source', 'audit_event',
                'sourceId', r."proposalId",
                'sourceVersion', 'restricted',
                'caseId', c."caseId",
                'structured', jsonb_build_object('evidence_withheld', true)
              )
              ORDER BY c."ordinality"
            )
            FROM jsonb_array_elements_text(to_jsonb(r."supportingCases"))
                 WITH ORDINALITY AS c("caseId", "ordinality")
          )
      FROM due
      WHERE r."companyId" = ${companyId}::uuid
        AND r."proposalId" = due."proposalId"
        AND r."revision" = due."revision"
    `;

    // 4. The review that accepted or rejected that draft argued from the same text, so its rationale
    //    goes too. The decision, the reviewer, the request key and the instant stay: they are the
    //    operational record, and it is still retained.
    const reviews = await context.tx.$executeRaw`
      WITH unsupported AS (
        SELECT v."reviewId"
        FROM "AnalyticsProposalReview" v
        JOIN "AnalyticsProposalRevision" r USING ("companyId", "proposalId", "revision")
        WHERE v."companyId" = ${companyId}::uuid AND v."reason" <> ${EVIDENCE_WITHHELD}
          AND r."evidence" @> '[{"sourceVersion": "restricted"}]'::jsonb
        ORDER BY v."decidedAt", v."reviewId"
        LIMIT ${limit} FOR UPDATE OF v SKIP LOCKED
      )
      UPDATE "AnalyticsProposalReview" v
      SET "reason" = ${EVIDENCE_WITHHELD}
      FROM unsupported u
      WHERE v."companyId" = ${companyId}::uuid
        AND v."reviewId" = u."reviewId"
    `;

    // 5. A draft whose basis is gone is not a draft anyone can act on: it is superseded, so no
    //    reviewer is asked to accept text that no longer rests on a retained source.
    const proposals = await context.tx.$executeRaw`
      WITH unsupported AS (
        SELECT p."proposalId"
        FROM "AnalyticsCoachingProposal" p
        WHERE p."companyId" = ${companyId}::uuid
          AND p."state" IN ('draft', 'submitted', 'edits_requested', 'accepted')
          AND EXISTS (
            SELECT 1 FROM "AnalyticsProposalRevision" r
            WHERE r."companyId" = p."companyId" AND r."proposalId" = p."proposalId"
              AND r."revision" = (
                SELECT max(v."revision") FROM "AnalyticsProposalRevision" v
                WHERE v."companyId" = p."companyId" AND v."proposalId" = p."proposalId"
              )
              AND r."evidence" @> '[{"sourceVersion": "restricted"}]'::jsonb
          )
        ORDER BY p."updatedAt", p."proposalId"
        LIMIT ${limit}
        FOR UPDATE OF p SKIP LOCKED
      )
      UPDATE "AnalyticsCoachingProposal" p
      SET "state" = 'superseded'::"AnalyticsProposalState", "updatedAt" = ${at}::timestamptz
      FROM unsupported u
      WHERE p."companyId" = ${companyId}::uuid
        AND p."proposalId" = u."proposalId"
        AND p."state" IN ('draft', 'submitted', 'edits_requested', 'accepted')
    `;

    // Review text and pointers are disposable. Decision state and request binding survive.
    const editorialFamilies = [
      { table: 'AnalyticsAssessmentReview', id: 'reviewId', at: 'decidedAt', on: 's."subjectId" = v."subjectId"', predicate: 'TRUE', reason: EVIDENCE_WITHHELD },
      { table: 'AnalyticsTopicOverride', id: 'overrideId', at: 'createdAt', on: 's."subjectId" = v."subjectId"', predicate: 'TRUE', reason: EVIDENCE_WITHHELD },
      { table: 'AnalyticsHoldDisposition', id: 'dispositionId', at: 'decidedAt', on: 's."caseId" = v."caseId"', predicate: 'TRUE', reason: EVIDENCE_WITHHELD },
      {
        table: 'AnalyticsLifecycleEvent', id: 'eventId', at: 'recordedAt', on: 's."caseId" = v."caseId"',
        predicate: `v."kind" IN ('regrade_requested', 'adjudication_recorded', 'dispute_resolved', 'dispute_opened', 'correction_recorded')`,
        reason: null,
      },
    ] as const;
    await context.tx.$executeRaw`SELECT set_config('teekirol.analytics_redact', 'yes', true)`;
    for (const family of editorialFamilies) {
      // SQL identifiers come only from the fixed family definitions above.
      const table = Prisma.raw(`"${family.table}"`);
      const id = Prisma.raw(`"${family.id}"`);
      const atColumn = Prisma.raw(`"${family.at}"`);
      const clearCorrection = family.table === 'AnalyticsAssessmentReview'
        ? Prisma.sql`, "correctionPayload" = NULL`
        : Prisma.empty;
      await context.tx.$executeRaw`
        WITH due AS (
          SELECT v.${id} AS "id"
          FROM ${table} v
          JOIN "AnalyticsSubject" s ON s."companyId" = v."companyId" AND ${Prisma.raw(family.on)}
          WHERE v."companyId" = ${companyId}::uuid AND ${Prisma.raw(family.predicate)}
            AND (${subjects}::uuid[] IS NULL OR s."subjectId" = ANY(${subjects}::uuid[]))
            AND (v."reason" IS DISTINCT FROM ${family.reason}::text OR v."evidence" <> '[]'::jsonb)
            AND (
              EXISTS (
                SELECT 1 FROM "AnalyticsDeletionFence" f
                WHERE f."companyId" = v."companyId" AND (
                  f."scope" = 'company' OR
                  (f."scope" = 'case' AND f."scopeId" = lower(s."caseId"::text)) OR
                  (f."scope" = 'subject' AND f."scopeId" = lower(s."subjectId"::text))
                )
              )
              OR EXISTS (
                SELECT 1 FROM "AnalyticsRetentionSchedule" schedule
                WHERE schedule."companyId" = v."companyId"
                  AND v.${atColumn} <= ${at}::timestamptz - schedule."derivedDays" * interval '1 day'
              )
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(v."evidence") AS x("pointer")
                JOIN "AnalyticsEvidenceLink" l
                  ON l."companyId" = v."companyId" AND l."subjectId" = s."subjectId"
                  AND l."source" = x."pointer"->>'source'
                  AND lower(l."sourceId") = lower(x."pointer"->>'sourceId')
                  AND (x."pointer"->>'sourceVersion' IS NULL OR l."sourceVersion" = x."pointer"->>'sourceVersion')
                WHERE l."deletedAt" IS NOT NULL OR l."expiresAt" <= ${at}::timestamptz
              )
            )
          ORDER BY v.${atColumn}, v.${id}
          LIMIT ${limit} FOR UPDATE OF v SKIP LOCKED
        )
        UPDATE ${table} v SET "reason" = ${family.reason}, "evidence" = '[]'::jsonb ${clearCorrection}
        FROM due
        WHERE v."companyId" = ${companyId}::uuid AND v.${id} = due."id"
      `;
    }
    await context.tx.$executeRaw`SELECT set_config('teekirol.analytics_redact', '', true)`;

    await context.tx.$executeRaw`
      WITH due AS (
        SELECT a."snapshotId" FROM "AnalyticsSnapshot" a
        JOIN "AnalyticsSubject" s USING ("companyId", "subjectId")
        WHERE a."companyId" = ${companyId}::uuid AND (a."manifest" IS NOT NULL OR a."lastMessageId" IS NOT NULL)
          AND (${subjects}::uuid[] IS NULL OR s."subjectId" = ANY(${subjects}::uuid[]))
          AND ((a."expiresAt" IS NOT NULL AND a."expiresAt" <= ${at}::timestamptz) OR a."deletedAt" IS NOT NULL OR EXISTS (
            SELECT 1 FROM "AnalyticsDeletionFence" f
            WHERE f."companyId" = s."companyId" AND (
              f."scope" = 'company' OR (f."scope" = 'case' AND f."scopeId" = lower(s."caseId"::text))
              OR (f."scope" = 'subject' AND f."scopeId" = lower(s."subjectId"::text))
            )
          ))
        ORDER BY a."createdAt", a."snapshotId"
        LIMIT ${limit} FOR UPDATE OF a SKIP LOCKED
      )
      UPDATE "AnalyticsSnapshot" a
      SET "manifest" = NULL, "lastMessageId" = NULL, "deletedAt" = coalesce(a."deletedAt", ${at}::timestamptz)
      FROM due
      WHERE a."companyId" = ${companyId}::uuid AND a."snapshotId" = due."snapshotId"
    `;


    await context.tx.$executeRaw`
      WITH due AS (
        SELECT a."auditId"
        FROM "AnalyticsEvidenceReadAudit" a
        WHERE a."companyId" = ${companyId}::uuid
          AND (cardinality(a."caseIds") > 0 OR a."provisionalMessageId" IS NOT NULL OR a."versions" <> '[]'::jsonb)
          AND EXISTS (
            SELECT 1 FROM "AnalyticsDeletionFence" f
            WHERE f."companyId" = a."companyId" AND (
              f."scope" = 'company' OR
              (f."scope" = 'case' AND EXISTS (
                SELECT 1 FROM unnest(a."caseIds") AS c("caseId") WHERE f."scopeId" = lower(c."caseId"::text)
              )) OR
              (f."scope" = 'subject' AND EXISTS (
                SELECT 1 FROM "AnalyticsSubject" s
                WHERE s."companyId" = a."companyId" AND f."scopeId" = lower(s."subjectId"::text)
                  AND (s."caseId" = ANY(a."caseIds") OR s."messageId" = a."provisionalMessageId")
              ))
            )
          )
        ORDER BY a."occurredAt", a."auditId" LIMIT ${limit} FOR UPDATE OF a SKIP LOCKED
      )
      UPDATE "AnalyticsEvidenceReadAudit" a
      SET "caseIds" = ARRAY[]::uuid[], "provisionalMessageId" = NULL, "versions" = '[]'::jsonb
      FROM due WHERE a."companyId" = ${companyId}::uuid AND a."auditId" = due."auditId"
    `;

    return { assessments, assignments, revisions, reviews, proposals };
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
        SELECT coalesce((
          SELECT "lastEpoch" FROM "AnalyticsDeletionClock" WHERE "companyId" = ${companyId}::uuid
        ), 0) + 1 AS "next"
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
          // An explicit deletion reaches the same projections a sweep would have: the links it just
          // deleted are already marked, so the scrubbing reads the same loss, whether or not a
          // sweep runs first.
          await scrubProjections({
            at: new Date(event.effectiveAt).toISOString(),
            subjectIds,
            limit: 1_000,
          });
        }
      }

      return event;
    },

    async sweepExpiredEvidence(input = {}): Promise<EvidenceSweep> {
      const at = input.at === undefined ? context.clock() : new Date(input.at);
      const limit = Math.min(Math.max(input.limit ?? 500, 1), 5_000);
      const expired = await context.tx.$queryRaw<
        { evidenceId: string; subjectId: string; source: string; sourceId: string }[]
      >`
        WITH due AS (
          SELECT "evidenceId"
          FROM "AnalyticsEvidenceLink"
          WHERE "companyId" = ${companyId}::uuid
            AND "deletedAt" IS NULL
            AND "expiresAt" IS NOT NULL
            AND "expiresAt" <= ${at}::timestamptz
          ORDER BY "expiresAt", "evidenceId"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "AnalyticsEvidenceLink" l
        SET "deletedAt" = ${at}::timestamptz,
            "spanStart" = NULL,
            "spanEnd" = NULL,
            "structured" = NULL
        FROM due
        WHERE l."evidenceId" = due."evidenceId"
        RETURNING l."evidenceId", l."subjectId", l."source", l."sourceId"
      `;
      const subjects = [...new Set(expired.map((row) => row.subjectId))];
      // One source can be cited by several findings of one subject, so the loss is collected per
      // subject and de-duplicated: a repeated citation is the same loss, not a second one.
      const lostBySubject = new Map<string, { source: string; sourceId: string }[]>();
      for (const row of expired) {
        const entries = lostBySubject.get(row.subjectId) ?? [];
        const key = `${row.source}:${row.sourceId.toLowerCase()}`;
        if (!entries.some((entry) => `${entry.source}:${entry.sourceId.toLowerCase()}` === key)) {
          entries.push({ source: row.source, sourceId: row.sourceId });
        }
        lostBySubject.set(row.subjectId, entries);
      }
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
          // An expired QA or Topic citation is not the unit's own proof. Withdrawing the unit here
          // would report a loss that did not happen, so the retraction is decided from what the
          // current positive decision itself cites: its dispatch, its operation, the confirmation
          // that bound the parameters, or the resolution it matched.
          const lost = lostBySubject.get(subjectId) ?? [];
          if (!(await lostProofFor(subject.caseId, lost))) continue;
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

      // What the expiry left behind in stored projections is rewritten here, in the same
      // transaction: a QA total that rested on a link this pass removed is withheld now rather
      // than read as current until some later pass notices.
      await scrubProjections({ at: toIso(at), subjectIds: subjects, limit });

      // Snapshots can reach their deadline on a tick with no due evidence links.
      const snapshots = await context.tx.$executeRaw`
        WITH due AS (
          SELECT "snapshotId"
          FROM "AnalyticsSnapshot"
          WHERE "companyId" = ${companyId}::uuid
            AND "deletedAt" IS NULL
            AND "expiresAt" <= ${at}::timestamptz
          ORDER BY "expiresAt", "snapshotId"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "AnalyticsSnapshot" s
        SET "deletedAt" = ${at}::timestamptz, "manifest" = NULL, "lastMessageId" = NULL
        FROM due
        WHERE s."companyId" = ${companyId}::uuid AND s."snapshotId" = due."snapshotId"
      `;
      return { expired: expired.length, retracted, subjects: subjects.length, snapshots };
    },

    async scrubLostProjections(input = {}) {
      return scrubProjections(input);
    },

    async sweepExpiredAudit(input = {}) {
      const at = input.at === undefined ? context.clock() : new Date(input.at);
      const limit = Math.min(Math.max(input.limit ?? 500, 1), 5_000);
      const epochs = await context.tx.$executeRaw`
        WITH due AS (
          SELECT a."epoch"
          FROM "AnalyticsDeletionEpoch" a
          JOIN "AnalyticsRetentionSchedule" s USING ("companyId")
          WHERE a."companyId" = ${companyId}::uuid
            AND a."recordedAt" <= ${at}::timestamptz - s."auditDays" * interval '1 day'
          ORDER BY a."recordedAt", a."epoch"
          LIMIT ${limit}
          FOR UPDATE OF a SKIP LOCKED
        )
        DELETE FROM "AnalyticsDeletionEpoch" a
        USING due
        WHERE a."companyId" = ${companyId}::uuid AND a."epoch" = due."epoch"
      `;
      const reads = await context.tx.$executeRaw`
        WITH due AS (
          SELECT a."auditId"
          FROM "AnalyticsEvidenceReadAudit" a
          JOIN "AnalyticsRetentionSchedule" s USING ("companyId")
          WHERE a."companyId" = ${companyId}::uuid
            AND a."occurredAt" <= ${at}::timestamptz - s."auditDays" * interval '1 day'
          ORDER BY a."occurredAt", a."auditId"
          LIMIT ${limit} FOR UPDATE OF a SKIP LOCKED
        )
        DELETE FROM "AnalyticsEvidenceReadAudit" a
        USING due
        WHERE a."companyId" = ${companyId}::uuid AND a."auditId" = due."auditId"
      `;
      return epochs + reads;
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
        tombstoneAt: tombstone?.effectiveAt == null ? null : toIso(tombstone.effectiveAt),
        deletedSourceIds: deleted.map((row) => row.sourceId),
      };
    },
  };
}
