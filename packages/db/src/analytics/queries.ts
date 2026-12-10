/**
 * Case-scoped analytics reads.
 *
 * A caller asks for one case, and every read is bound to that case and this transaction's
 * company. The bundle is deliberately narrow: counts, versions and states, plus the records
 * that decide eligibility. It never returns transcript text; the evaluator reads text only
 * through its own evidence page.
 */
import { randomUUID } from 'node:crypto';

import type {
  AnalyticsLifecycleEvent,
  AnalyticsSubject,
  AnalyticsWorkItem,
  HandlingBucket,
  ResolutionHold,
} from '@teekirol/shared-types';
import {
  analyticsWorkItemSchema,
  handlingBucket as deriveHandlingBucket,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { contractViolation, notFound } from '../errors.js';
import { createOutreachDeliveryRepository } from '../coordination/outreach.js';
import { listLifecycleEvents, listOpenHolds, listTurnProvenance, retractCurrentUnit } from './capture.js';
import { toAnalyticsSubject, type SubjectRow } from './records.js';

export interface AssessmentSummary {
  readonly assessmentId: string;
  readonly revision: number;
  readonly state: string;
  readonly totalTenths: number | null;
  readonly unscoredReason: string | null;
  readonly rubricId: string;
  readonly rubricVersion: string;
  readonly evaluatorBuild: string;
  readonly asOf: string;
}

export interface AssignmentSummary {
  readonly assignmentId: string;
  readonly revision: number;
  readonly state: string;
  readonly primaryTopicId: string | null;
  readonly taxonomyId: string;
  readonly taxonomyVersion: string;
  readonly assignedAt: string;
}

export interface EntitlementSummary {
  readonly entitlementKey: string;
  readonly state: string;
  readonly unitCount: number;
  readonly revision: number;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly observationDeadline: string | null;
  readonly currentDecisionId: string | null;
}

export interface CaseAnalyticsBundle {
  readonly subject: AnalyticsSubject;
  readonly caseId: string;
  readonly sourceGeneration: number;
  readonly deletionEpoch: number;
  readonly handling: HandlingBucket;
  readonly provenanceTurns: number;
  readonly replyBasisCount: number;
  readonly assessment: AssessmentSummary | null;
  readonly assignment: AssignmentSummary | null;
  readonly entitlement: EntitlementSummary | null;
  readonly openHolds: readonly ResolutionHold[];
  readonly lifecycle: readonly AnalyticsLifecycleEvent[];
  /**
   * Sends that may still reach the merchant on any run of this case, or null when the
   * delivery history could not be read. Null holds eligibility; zero does not.
   */
  readonly outstandingMerchantSends: number | null;
}

export interface TranscriptTurn {
  readonly messageId: string;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: string;
  readonly contentKind: string;
  readonly createdAt: string;
  readonly resolutionClaimKind: string | null;
  /** Only present for the evaluator's own evidence read. */
  readonly text?: string;
}

export interface TranscriptPage {
  readonly turns: readonly TranscriptTurn[];
  readonly next: { readonly createdAt: string; readonly messageId: string } | null;
}

export interface WorkClaim {
  readonly workItem: AnalyticsWorkItem;
  readonly authorizationReviewId?: string;
  readonly subject: AnalyticsSubject;
  /** The generation the claimant must still hold when it publishes. */
  readonly generation: number;
}

export interface AnalyticsQueries {
  caseBundle(caseId: string): Promise<CaseAnalyticsBundle | null>;
  /** Keyset page of the complete transcript, ordered by (createdAt, messageId). */
  transcriptPage(input: {
    readonly caseId: string;
    readonly limit?: number;
    readonly after?: { readonly createdAt: string; readonly messageId: string };
    readonly includeText?: boolean;
  }): Promise<TranscriptPage>;
  /** Claim one due work item with a lease, or null when nothing is due. */
  claimDue(input: {
    readonly component: 'qa' | 'topic' | 'eligibility';
    readonly claimedBy: string;
    readonly leaseMs: number;
  }): Promise<WorkClaim | null>;
  /** Publish-conditional settle: a stale lease or generation loses the write. */
  settle(input: {
    readonly workItemId: string;
    readonly leaseToken: string;
    readonly generation: number;
    readonly outcome: 'done' | 'unscored' | 'retrying' | 'exhausted' | 'pending';
    readonly error?: string;
    readonly nextEligibleAt?: string;
  }): Promise<AnalyticsWorkItem>;
  /** Withdraw a current unit for a fresh post-resolution turn (worker or reviewer path). */
  retractForHold(input: { readonly caseId: string; readonly holdId: string; readonly at: string }): Promise<boolean>;
}

interface WorkRow {
  readonly workItemId: string;
  readonly companyId: string;
  readonly subjectId: string;
  readonly component: 'qa' | 'topic' | 'eligibility';
  readonly state: string;
  readonly generation: number;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: Date | null;
  readonly nextEligibleAt: Date | null;
  readonly lastError: string | null;
  readonly updatedAt: Date;
}

export function createQueries(context: RepositoryContext): AnalyticsQueries {
  const companyId = context.companyId;

  async function readSubject(caseId: string): Promise<SubjectRow | null> {
    const rows = await context.tx.$queryRaw<SubjectRow[]>`
      SELECT "subjectId", "companyId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
             "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt", "discoveredBy"::text AS "discoveredBy",
             "sourceGeneration", "deletionEpoch", "retiredAt", "retiredIntoSubjectId", "lastChangedAt"
      FROM "AnalyticsSubject"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
    `;
    return rows[0] ?? null;
  }

  return {
    async caseBundle(caseId: string): Promise<CaseAnalyticsBundle | null> {
      const subjectRow = await readSubject(caseId);
      if (subjectRow === null) return null;
      const subject = toAnalyticsSubject(subjectRow);

      const assessments = await context.tx.$queryRaw<
        {
          assessmentId: string;
          revision: number;
          state: string;
          totalTenths: number | null;
          unscoredReason: string | null;
          rubricId: string;
          rubricVersion: string;
          evaluatorBuild: string;
          asOf: Date;
        }[]
      >`
        SELECT "assessmentId", "revision", "state"::text AS "state", "totalTenths", "unscoredReason",
               "rubricId", "rubricVersion", "evaluatorBuild", "asOf"
        FROM "AnalyticsAssessment"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
          AND "state" = 'published'
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const assignmentRows = await context.tx.$queryRaw<
        {
          assignmentId: string;
          revision: number;
          state: string;
          primaryTopicId: string | null;
          taxonomyId: string;
          taxonomyVersion: string;
          assignedAt: Date;
        }[]
      >`
        SELECT "assignmentId", "revision", "state"::text AS "state", "primaryTopicId",
               "taxonomyId", "taxonomyVersion", "assignedAt"
        FROM "AnalyticsTopicAssignment"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const entitlementRows = await context.tx.$queryRaw<
        {
          entitlementKey: string;
          state: string;
          unitCount: number;
          revision: number;
          agreementId: string;
          agreementVersion: string;
          observationDeadline: Date | null;
          currentDecisionId: string | null;
        }[]
      >`
        SELECT "entitlementKey", "state"::text AS "state", "unitCount", "revision",
               "agreementId", "agreementVersion", "observationDeadline", "currentDecisionId"
        FROM "AnalyticsEntitlement"
        WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      `;
      const provenance = await listTurnProvenance(context, caseId);
      const replyBasis = await context.tx.$queryRaw<{ count: bigint }[]>`
        SELECT count(*)::bigint AS "count" FROM "AnalyticsReplyBasis"
        WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      `;
      // An unreadable delivery history is not "no outstanding send": it holds eligibility.
      const outstanding = await createOutreachDeliveryRepository(context)
        .listOutstandingForCase(companyId, caseId)
        .then((rows) => rows.length)
        .catch(() => null);

      const assessment = assessments[0];
      const assignment = assignmentRows[0];
      const entitlement = entitlementRows[0];
      return {
        subject,
        caseId,
        sourceGeneration: subjectRow.sourceGeneration,
        deletionEpoch: subjectRow.deletionEpoch,
        handling: deriveHandlingBucket(provenance),
        provenanceTurns: provenance.length,
        replyBasisCount: Number(replyBasis[0]?.count ?? 0n),
        assessment:
          assessment === undefined
            ? null
            : {
                assessmentId: assessment.assessmentId,
                revision: assessment.revision,
                state: assessment.state,
                totalTenths: assessment.totalTenths,
                unscoredReason: assessment.unscoredReason,
                rubricId: assessment.rubricId,
                rubricVersion: assessment.rubricVersion,
                evaluatorBuild: assessment.evaluatorBuild,
                asOf: assessment.asOf.toISOString(),
              },
        assignment:
          assignment === undefined
            ? null
            : {
                assignmentId: assignment.assignmentId,
                revision: assignment.revision,
                state: assignment.state,
                primaryTopicId: assignment.primaryTopicId,
                taxonomyId: assignment.taxonomyId,
                taxonomyVersion: assignment.taxonomyVersion,
                assignedAt: assignment.assignedAt.toISOString(),
              },
        entitlement:
          entitlement === undefined
            ? null
            : {
                entitlementKey: entitlement.entitlementKey,
                state: entitlement.state,
                unitCount: entitlement.unitCount,
                revision: entitlement.revision,
                agreementId: entitlement.agreementId,
                agreementVersion: entitlement.agreementVersion,
                observationDeadline:
                  entitlement.observationDeadline === null
                    ? null
                    : entitlement.observationDeadline.toISOString(),
                currentDecisionId: entitlement.currentDecisionId,
              },
        openHolds: await listOpenHolds(context, caseId),
        lifecycle: await listLifecycleEvents(context, caseId),
        outstandingMerchantSends: outstanding,
      };
    },

    async transcriptPage(input): Promise<TranscriptPage> {
      const limit = Math.min(Math.max(input.limit ?? 200, 1), 1_000);
      const rows =
        input.after === undefined
          ? await context.tx.$queryRaw<
              {
                messageId: string;
                direction: 'inbound' | 'outbound';
                channel: string;
                contentKind: string;
                createdAt: Date;
                resolutionClaimKind: string | null;
                text: string;
              }[]
            >`
              SELECT "messageId", "direction"::text AS "direction", "channel"::text AS "channel",
                     "contentKind", "createdAt", "resolutionClaimKind"::text AS "resolutionClaimKind", "text"
              FROM "CaseMessage"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${input.caseId}::uuid
              ORDER BY "createdAt", "messageId"
              LIMIT ${limit}
            `
          : await context.tx.$queryRaw<
              {
                messageId: string;
                direction: 'inbound' | 'outbound';
                channel: string;
                contentKind: string;
                createdAt: Date;
                resolutionClaimKind: string | null;
                text: string;
              }[]
            >`
              SELECT "messageId", "direction"::text AS "direction", "channel"::text AS "channel",
                     "contentKind", "createdAt", "resolutionClaimKind"::text AS "resolutionClaimKind", "text"
              FROM "CaseMessage"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${input.caseId}::uuid
                AND ("createdAt", "messageId") > (${new Date(input.after.createdAt)}::timestamptz, ${input.after.messageId}::uuid)
              ORDER BY "createdAt", "messageId"
              LIMIT ${limit}
            `;
      const includeText = input.includeText === true;
      const turns: TranscriptTurn[] = rows.map((row) => ({
        messageId: row.messageId,
        direction: row.direction,
        channel: row.channel,
        contentKind: row.contentKind,
        createdAt: row.createdAt.toISOString(),
        resolutionClaimKind: row.resolutionClaimKind,
        ...(includeText ? { text: row.text } : {}),
      }));
      const last = rows.length === limit ? rows[rows.length - 1] : undefined;
      const next =
        last === undefined ? null : { createdAt: last.createdAt.toISOString(), messageId: last.messageId };
      return { turns, next };
    },

    async claimDue(input): Promise<WorkClaim | null> {
      if (!Number.isInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw contractViolation('a work claim needs a positive lease', { leaseMs: input.leaseMs });
      }
      const now = context.clock();
      const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
      const leaseToken = randomUUID();
      const claimed = await context.tx.$queryRaw<(WorkRow & { authorizationReviewId: string | null })[]>`
        WITH candidate AS (
          SELECT w."workItemId"
          FROM "AnalyticsWorkItem" w
          JOIN "AnalyticsSubject" s
            ON s."companyId" = w."companyId" AND s."subjectId" = w."subjectId"
          WHERE w."companyId" = ${companyId}::uuid
            AND w."component" = ${input.component}::"AnalyticsComponent"
            AND w."state" IN ('pending', 'retrying', 'claimed')
            AND s."retiredAt" IS NULL
            AND (w."nextEligibleAt" IS NULL OR w."nextEligibleAt" <= ${now}::timestamptz)
            AND (w."leaseExpiresAt" IS NULL OR w."leaseExpiresAt" <= ${now}::timestamptz)
          ORDER BY w."nextEligibleAt", w."workItemId"
          LIMIT 1
          FOR UPDATE OF w SKIP LOCKED
        )
        UPDATE "AnalyticsWorkItem" w
        SET "state" = 'claimed',
            "leaseToken" = ${leaseToken}::uuid,
            "leaseExpiresAt" = ${leaseExpiresAt}::timestamptz,
            "attemptCount" = w."attemptCount" + 1,
            "claimedBy" = ${input.claimedBy},
            "updatedAt" = ${now}::timestamptz
        FROM candidate
        WHERE w."workItemId" = candidate."workItemId"
        RETURNING w."workItemId", w."companyId", w."subjectId", w."component"::text AS "component",
                  w."state"::text AS "state", w."generation", w."attemptCount", w."maxAttempts",
                  w."leaseToken", w."leaseExpiresAt", w."nextEligibleAt", w."lastError", w."updatedAt",
                  w."authorizationReviewId"
      `;
      const row = claimed[0];
      if (row === undefined) return null;
      const subjects = await context.tx.$queryRaw<SubjectRow[]>`
        SELECT "subjectId", "companyId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
               "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt", "discoveredBy"::text AS "discoveredBy",
               "sourceGeneration", "deletionEpoch", "retiredAt", "retiredIntoSubjectId", "lastChangedAt"
        FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${row.subjectId}::uuid
      `;
      const subjectRow = subjects[0];
      if (subjectRow === undefined) {
        throw notFound('the claimed work item has no subject', { workItemId: row.workItemId });
      }
      return {
        workItem: toWorkItem(row, toAnalyticsSubject(subjectRow)),
        subject: toAnalyticsSubject(subjectRow),
        generation: row.generation,
        ...(row.authorizationReviewId === null ? {} : { authorizationReviewId: row.authorizationReviewId }),
      };
    },

    async settle(input): Promise<AnalyticsWorkItem> {
      const now = context.clock();
      const updated = await context.tx.$queryRaw<WorkRow[]>`
        UPDATE "AnalyticsWorkItem"
        SET "state" = ${input.outcome}::"AnalyticsWorkState",
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "claimedBy" = NULL,
            "lastError" = ${input.error ?? null},
            "nextEligibleAt" = ${input.nextEligibleAt === undefined ? null : new Date(input.nextEligibleAt)}::timestamptz,
            "completedAt" = ${input.outcome === 'done' || input.outcome === 'unscored' || input.outcome === 'exhausted' ? now : null}::timestamptz,
            "updatedAt" = ${now}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "workItemId" = ${input.workItemId}::uuid
          AND "leaseToken" = ${input.leaseToken}::uuid
          AND "generation" = ${input.generation}
        RETURNING "workItemId", "companyId", "subjectId", "component"::text AS "component",
                  "state"::text AS "state", "generation", "attemptCount", "maxAttempts",
                  "leaseToken", "leaseExpiresAt", "nextEligibleAt", "lastError", "updatedAt"
      `;
      const row = updated[0];
      if (row === undefined) {
        throw contractViolation('the lease or generation this publication held is stale', {
          workItemId: input.workItemId,
        });
      }
      const subjectRows = await context.tx.$queryRaw<SubjectRow[]>`
        SELECT "subjectId", "companyId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
               "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt", "discoveredBy"::text AS "discoveredBy",
               "sourceGeneration", "deletionEpoch", "retiredAt", "retiredIntoSubjectId", "lastChangedAt"
        FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${row.subjectId}::uuid
      `;
      const subjectRow = subjectRows[0];
      if (subjectRow === undefined) {
        throw notFound('the settled work item has no subject', { workItemId: row.workItemId });
      }
      return toWorkItem(row, toAnalyticsSubject(subjectRow));
    },

    async retractForHold(input): Promise<boolean> {
      const generation = await context.tx.$queryRaw<{ sourceGeneration: number }[]>`
        SELECT "sourceGeneration" FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${input.caseId}::uuid
      `;
      return retractCurrentUnit(context, {
        caseId: input.caseId,
        reference: input.holdId,
        at: new Date(input.at),
        reasonCode: 'post_resolution_contact',
        supersedingGeneration: generation[0]?.sourceGeneration ?? 1,
      });
    },
  };
}

function toWorkItem(row: WorkRow, subject: AnalyticsSubject): AnalyticsWorkItem {
  return analyticsWorkItemSchema.parse({
    companyId: row.companyId,
    workItemId: row.workItemId,
    subject,
    component: row.component,
    state: row.state,
    generation: row.generation,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    ...(row.leaseToken === null ? {} : { leaseToken: row.leaseToken }),
    ...(row.leaseExpiresAt === null ? {} : { leaseExpiresAt: row.leaseExpiresAt.toISOString() }),
    ...(row.nextEligibleAt === null ? {} : { nextEligibleAt: row.nextEligibleAt.toISOString() }),
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
    updatedAt: row.updatedAt.toISOString(),
  });
}
