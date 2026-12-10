/**
 * One subject's and one draft's detail, for the PostgreSQL analytics operator port.
 *
 * The case detail is the drill-down behind a cohort count, so it is the place where the port's
 * disclosure rules have to hold on their own: it returns the current result, its correction history,
 * the citation that is still retained, the domain state and the entitlement ledger — and nothing
 * else. A provisional subject is the same shape with no case evidence at all, because an unclaimed
 * conversation must not lend its reader a window into a case it has not been attached to.
 *
 * Two rules are visible in the shape of what comes back:
 *
 * - A citation whose source is deleted or expired is dropped, and a rationale that rested on it is
 *   withheld whole rather than summarised. `stale` says a result has moved on or lost evidence.
 * - A draft is indivisible. It describes one pattern across several cases, so when none of its
 *   cited evidence survives, its text is withheld and the record keeps only its structure.
 * - A subject whose source was deleted outright retains nothing at all. Retention of a cited
 *   `case_message` falls back to the message row when no link exists, and a deletion leaves that
 *   row in place, so the tombstone in the epoch log is what closes the window: every pointer is
 *   denied, the result reads as stale, and a cached draft that cites the case is withheld until it
 *   is recomputed without it.
 */
import type {
  AnalyticsEntitlement,
  AnalyticsSubject,
  QaAssessment,
  ResolutionHold,
  TopicAssignment,
} from '@teekirol/shared-types';
import {
  Prisma,
  type TransactionClient,
} from '@teekirol/db';

import type {
  DriverRecord,
  ProposalRecord,
  SubjectAnalyticsRecord,
  VersionPinRecord,
} from './http/read-models.js';
import type { PgAnalyticsContext } from './pg-operator-context.js';
import { historicalReviewCases, proposalEvidenceRevision, proposalSourceVersions, PROJECTION_ID, PROJECTION_VERSION, SUBJECT_COLUMNS } from './pg-operator-context.js';
import type { PgOverviewReaders } from './pg-operator-overview.js';
import type {
  AssessmentReviewRow,
  AssessmentRow,
  AssignmentRow,
  DecisionRow,
  DispositionRow,
  EntitlementRow,
  HoldRow,
  OverrideRow,
  ProposalReviewRow,
  ProposalRevisionRow,
  ProposalRow,
  RecordScope,
  RetainEvidence,
  SubjectRow,
} from './pg-operator-rows.js';
import {
  readPointers,
  toAssessment,
  toAssessmentReview,
  toAssignment,
  toDecision,
  toDisposition,
  toEntitlement,
  toHold,
  toOverride,
  toProposal,
  toProposalReview,
  toProposalRevision,
  toSubject,
} from './pg-operator-rows.js';

/** No source is retained once the source of the subject was deleted. */
const denyEverything: RetainEvidence = () => false;

export interface PgSubjectReaders {
  subject(input: {
    readonly companyId: string;
    readonly subject: AnalyticsSubject;
  }): Promise<SubjectAnalyticsRecord | null>;
  proposal(input: {
    readonly companyId: string;
    readonly proposalId: string;
  }): Promise<ProposalRecord | null>;
}

export function createPgSubjectReaders(
  context: PgAnalyticsContext,
  overview: PgOverviewReaders,
): PgSubjectReaders {
  const { clock, limits, withCompanySnapshot } = context;

  // -------------------------------------------------------------------------
  // Case detail
  // -------------------------------------------------------------------------

  async function subject(input: {
    readonly companyId: string;
    readonly subject: AnalyticsSubject;
  }): Promise<SubjectAnalyticsRecord | null> {
    const { companyId, subject: requested } = input;
    // A subject that names another company is not found here, never resolved by id alone.
    if (requested.companyId !== companyId) return null;
    const asOf = clock().toISOString();
    return withCompanySnapshot(companyId, async ({ tx }) => {
      const rows =
        requested.kind === 'case'
          ? await tx.$queryRaw<SubjectRow[]>`
              SELECT ${Prisma.raw(SUBJECT_COLUMNS)}
              FROM "AnalyticsSubject"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${requested.caseId}::uuid
            `
          : await tx.$queryRaw<SubjectRow[]>`
              SELECT ${Prisma.raw(SUBJECT_COLUMNS)}
              FROM "AnalyticsSubject"
              WHERE "companyId" = ${companyId}::uuid AND "messageId" = ${requested.messageId}::uuid
            `;
      const subjectRow = rows[0];
      if (subjectRow === undefined) return null;
      // A retired provisional identity is the case's ticket now: asking for it by message id
      // resolves to nothing rather than to a second view of one conversation.
      if (requested.kind === 'provisional' && subjectRow.retiredAt !== null) return null;

      const tombstone = await explicitTombstone(tx, companyId, subjectRow);
      const scope: RecordScope = {
        companyId,
        subject: toSubject(subjectRow),
        retain:
          tombstone === null
            ? await context.retainerFor(tx, companyId, subjectRow, asOf)
            : denyEverything,
        // The phrase and span a topic assignment copied out of a message are only shown while that
        // message is still held, so an expired citation drops the detail and keeps the topic ids.
        retainsDetail:
          tombstone === null
            ? await context.detailRetained(tx, companyId, subjectRow, asOf)
            : false,
      };

      const assessments = await tx.$queryRaw<AssessmentRow[]>`
        SELECT "assessmentId", "companyId", "subjectId", "generation", "revision",
               "kind"::text AS "kind", "state"::text AS "state", "supersedesAssessmentId",
               "definitions", "rubricId", "rubricVersion", "rubricDigest", "evaluatorBuild",
               "rulesVersion", "promptVersion", "projectionVersion", "language", "inputDigest", "asOf", "evaluatedAt",
               "findings", "totalState"::text AS "totalState", "totalTenths", "unscoredReason",
               "reviewRevision", "createdAt", "publishedAt", "retractedAt"
        FROM "AnalyticsAssessment"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
          AND "state" = 'published'
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const assessmentRow = assessments[0];
      const assessment: { readonly record: QaAssessment | null; readonly withheld: boolean } =
        assessmentRow === undefined
          ? { record: null, withheld: false }
          : toAssessment(assessmentRow, scope, {
              applicableWeight: await applicableWeight(tx, companyId, assessmentRow),
            });

      const reviewRows = await tx.$queryRaw<AssessmentReviewRow[]>`
        SELECT r."reviewId", r."companyId", r."assessmentId", r."revision",
               r."disposition"::text AS "disposition", r."reviewerActorId", r."reason",
               r."evidenceGeneration", r."evidence", r."requestKey", r."supersedesReviewId", r."decidedAt",
               replacement."assessmentId" AS "publishedAssessmentId",
               CASE
                 WHEN replacement."assessmentId" IS NOT NULL THEN 'published'
                 WHEN r."disposition" NOT IN ('corrected', 'regrade_requested') THEN NULL
                 WHEN w."authorizationReviewId" = r."reviewId"
                   AND r."assessmentId" = ${assessmentRow?.assessmentId ?? null}::uuid
                   AND r."revision" = ${assessmentRow?.reviewRevision ?? null}::int
                   AND r."publicationDeletionEpoch" = ${subjectRow.deletionEpoch}::int
                   AND r."evidenceGeneration" = ${subjectRow.sourceGeneration}::int
                   AND w."generation" = r."evidenceGeneration"
                   AND ${tombstone === null}
                   THEN CASE WHEN w."state" = 'exhausted' THEN 'exhausted' ELSE 'queued' END
                 ELSE 'stale'
               END AS "publicationState"
        FROM "AnalyticsAssessmentReview" r
        JOIN "AnalyticsAssessment" parent
          ON parent."companyId" = r."companyId" AND parent."assessmentId" = r."assessmentId" AND parent."subjectId" = r."subjectId"
        LEFT JOIN "AnalyticsWorkItem" w ON w."companyId" = r."companyId" AND w."subjectId" = r."subjectId"
          AND w."component" = 'qa'
        LEFT JOIN "AnalyticsAssessment" replacement ON replacement."companyId" = r."companyId"
          AND replacement."subjectId" = r."subjectId" AND replacement."authorizationReviewId" = r."reviewId"
        WHERE r."companyId" = ${companyId}::uuid AND r."subjectId" = ${subjectRow.subjectId}::uuid
        ORDER BY parent."revision" DESC, r."revision" DESC
        LIMIT 50
      `;
      const reviews = reviewRows.map((row) => toAssessmentReview(row, scope));

      const assignmentRows = await tx.$queryRaw<AssignmentRow[]>`
        SELECT "assignmentId", "companyId", "subjectId", "generation", "revision",
               "supersedesAssignmentId", "definitions", "taxonomyId", "taxonomyVersion",
               "rulesVersion", "inputDigest", "state"::text AS "state", "primaryTopicId",
               "unknownReason"::text AS "unknownReason", "candidates", "secondaryTopicIds", "assignedAt", "createdAt"
        FROM "AnalyticsTopicAssignment"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const base = assignmentRows[0];
      const [effective] = base === undefined ? [] : await tx.$queryRaw<{
        overrideId: string; state: AssignmentRow['state']; topicId: string | null;
      }[]>`
        SELECT "overrideId", "state"::text AS "state", "topicId"
        FROM "Analytics_effective_topic_override"(
          ${companyId}::uuid, ${subjectRow.subjectId}::uuid, ${base.assignmentId}::uuid, ${asOf}::timestamptz
        )
      `;
      const assignment: TopicAssignment | null = base === undefined ? null : toAssignment(effective === undefined ? base : {
        ...base, state: effective.state, primaryTopicId: effective.topicId,
        unknownReason: effective.state === 'assigned' ? null : effective.state === 'ambiguous' ? 'phrase_ambiguity' :
          effective.state === 'unknown' ? 'no_phrase_matched' : 'insufficient_material',
        candidates: effective.topicId === null ? [] : [{ topicId: effective.topicId }],
        secondaryTopicIds: [],
      }, scope);

      const overrideRows = await tx.$queryRaw<OverrideRow[]>`
        SELECT "overrideId", "companyId", "subjectId", "assignmentId", "state"::text AS "state",
               "topicId", "authorActorId", "reason", "evidence", "priorAssignmentId", "createdAt",
               "revokedAt"
        FROM "AnalyticsTopicOverride"
        WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
        ORDER BY "createdAt", "overrideId"
        LIMIT 20
      `;
      const overrides = overrideRows.map((row) => toOverride(row, scope));

      const holds: ResolutionHold[] =
        subjectRow.caseId === null || !scope.retainsDetail ? [] : await readHolds(tx, companyId, subjectRow.caseId);
      const dispositions =
        subjectRow.caseId === null
          ? []
          : await readDispositions(tx, companyId, subjectRow.caseId, scope);
      const storedEntitlement: AnalyticsEntitlement | null =
        subjectRow.caseId === null ? null : await readEntitlement(tx, companyId, subjectRow.caseId);
      /*
       * A current unit is re-checked under the case lock before it is shown: the input generation,
       * the open holds, the retention of the proof it cites and the fixture ledger's own record. A
       * unit that no longer passes is withdrawn from this view — the decision stays in the ledger
       * below, so the history is inspectable without the billing claim being made again.
       */
      let unitWithheld = false;
      let entitlement = storedEntitlement;
      if (
        storedEntitlement !== null &&
        storedEntitlement.state === 'eligible' &&
        storedEntitlement.unitCount === 1 &&
        subjectRow.caseId !== null
      ) {
        const verification = await context.verifyEligibleUnit({
          tx,
          companyId,
          caseId: subjectRow.caseId,
          sourceGeneration: subjectRow.sourceGeneration,
          entitlement: storedEntitlement,
          asOf,
        });
        if (!verification.ok) {
          unitWithheld = true;
          entitlement = null;
        }
      }
      const ledgerRows =
        subjectRow.caseId === null
          ? []
          : await tx.$queryRaw<DecisionRow[]>`
              SELECT "decisionId", "companyId", "caseId", "entitlementKey", "agreementId",
                     "agreementVersion", "generation", "revision", "ruleVersion", "configVersion",
                     "inputDigest", "state"::text AS "state", "unitCount", "gates", "reasons",
                     "observation", "observationHours", "authority", "supersedesDecisionId",
                     "retractedAt", "retractionReason", "asOf", "evaluatedAt", "recordedAt"
              FROM "AnalyticsShadowDecision"
              WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${subjectRow.caseId}::uuid
              ORDER BY "revision" DESC, "evaluatedAt" DESC
              LIMIT ${limits.ledger + 1}
            `;

      const withheld = assessment.withheld || reviews.some((review) => review.withheld);
      // A result whose input has moved, or whose own citations have expired, is stale: the console
      // says so instead of presenting an old number as current.
      // A deleted source makes the result stale even though no input generation moved: the number
      // on the record was computed from a source that no longer exists.
      const stale =
        (assessment.record !== null &&
          assessment.record.generation !== subjectRow.sourceGeneration) ||
        tombstone !== null ||
        withheld ||
        unitWithheld;

      return {
        companyId,
        subject: scope.subject,
        asOf,
        stale,
        evidenceGeneration: subjectRow.sourceGeneration,
        handling: await context.bucketOfCase(tx, companyId, subjectRow.caseId),
        assessment: assessment.record,
        reviews: reviews.map((review) => review.record),
        assignment,
        overrides: overrides.map((entry) => entry.record),
        ...(effective === undefined ? {} : { effectiveOverrideId: effective.overrideId }),
        holds,
        dispositions: dispositions.map((entry) => entry.record),
        entitlement,
        ledger: ledgerRows.slice(0, limits.ledger).map(toDecision),
        versions: versionPinsOf(assessment.record, assignment, entitlement),
        truncated: ledgerRows.length > limits.ledger,
      };
    });
  }

  async function readHolds(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
  ): Promise<ResolutionHold[]> {
    const rows = await tx.$queryRaw<HoldRow[]>`
      SELECT "holdId", "companyId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
             "deliveryAuthenticated", "state"::text AS "state", "openedAt", "dispositionRevision",
             "dispositionedAt", "dispositionId", "sourceGeneration"
      FROM "AnalyticsResolutionHold"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "openedAt", "holdId"
      LIMIT 20
    `;
    return rows.map(toHold);
  }

  async function readDispositions(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    scope: RecordScope,
  ): Promise<
    readonly {
      readonly record: import('@teekirol/shared-types').HoldDisposition;
      readonly withheld: boolean;
    }[]
  > {
    const rows = await tx.$queryRaw<DispositionRow[]>`
      SELECT "dispositionId", "companyId", "holdId", "caseId", "messageId", "revision",
             "kind"::text AS "kind", "reviewerActorId", "reason", "evidence", "requestKey",
             "decidedAt"
      FROM "AnalyticsHoldDisposition"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "decidedAt", "dispositionId"
      LIMIT 20
    `;
    return rows.map((row) => toDisposition(row, scope));
  }

  async function readEntitlement(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
  ): Promise<AnalyticsEntitlement | null> {
    const rows = await tx.$queryRaw<EntitlementRow[]>`
      SELECT "companyId", "caseId", "entitlementKey", "agreementId", "agreementVersion",
             "state"::text AS "state", "currentDecisionId", "unitCount", "revision",
             "observationDeadline", "updatedAt"
      FROM "AnalyticsEntitlement"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
    `;
    return rows[0] === undefined ? null : toEntitlement(rows[0]);
  }

  function versionPinsOf(
    assessment: QaAssessment | null,
    assignment: TopicAssignment | null,
    entitlement: AnalyticsEntitlement | null,
  ): readonly VersionPinRecord[] {
    const pins: VersionPinRecord[] = [];
    if (assessment !== null && assessment.definitions.rubricId !== undefined) {
      pins.push({
        kind: 'rubric',
        id: assessment.definitions.rubricId,
        version: assessment.definitions.rubricVersion ?? '',
        effectiveFrom: assessment.asOf,
        ...(assessment.definitions.rubricDigest === undefined
          ? {}
          : { digest: assessment.definitions.rubricDigest }),
      });
    }
    if (assignment !== null && assignment.definitions.taxonomyId !== undefined) {
      pins.push({
        kind: 'taxonomy',
        id: assignment.definitions.taxonomyId,
        version: assignment.definitions.taxonomyVersion ?? '',
        effectiveFrom: assignment.assignedAt,
        ...(assignment.definitions.taxonomyDigest === undefined
          ? {}
          : { digest: assignment.definitions.taxonomyDigest }),
      });
    }
    if (entitlement !== null) {
      pins.push({
        kind: 'agreement',
        id: entitlement.agreementId,
        version: entitlement.agreementVersion,
        effectiveFrom: entitlement.updatedAt,
      });
    }
    pins.push({
      kind: 'projection',
      id: PROJECTION_ID,
      version: PROJECTION_VERSION,
      effectiveFrom: new Date(0).toISOString(),
    });
    return pins;
  }

  /**
   * The sum of the weights of the criteria that applied to one stored result.
   *
   * Read from the rubric version the assessment pins, so a report never re-weights a historical
   * result against today's rubric. When that version is not stored the total is reported as
   * unscored with `no_active_rubric`: a score whose rubric cannot be shown is not a result.
   */
  async function applicableWeight(
    tx: TransactionClient,
    companyId: string,
    row: AssessmentRow,
  ): Promise<number | null> {
    if (row.totalState !== 'scored') return null;
    const rows = await tx.$queryRaw<{ criteria: unknown }[]>`
      SELECT "criteria" FROM "AnalyticsRubricVersion"
      WHERE "companyId" = ${companyId}::uuid AND "rubricId" = ${row.rubricId}
        AND "version" = ${row.rubricVersion}
    `;
    const criteria = rows[0]?.criteria;
    if (!Array.isArray(criteria)) return null;
    const weights = new Map<string, number>();
    for (const criterion of criteria as { criterionId?: unknown; weight?: unknown }[]) {
      if (typeof criterion.criterionId !== 'string' || typeof criterion.weight !== 'number') continue;
      weights.set(criterion.criterionId, criterion.weight);
    }
    const findings = Array.isArray(row.findings)
      ? (row.findings as { state?: unknown; criterionId?: unknown }[])
      : [];
    let total = 0;
    let applicable = 0;
    for (const finding of findings) {
      if (finding.state === 'inapplicable') continue;
      applicable += 1;
      const weight =
        typeof finding.criterionId === 'string' ? weights.get(finding.criterionId) : undefined;
      if (weight === undefined || !(weight > 0)) return null;
      total += weight;
    }
    return applicable === 0 ? null : total;
  }

  // -------------------------------------------------------------------------
  // Draft detail
  // -------------------------------------------------------------------------

  async function proposal(input: {
    readonly companyId: string;
    readonly proposalId: string;
  }): Promise<ProposalRecord | null> {
    const { companyId, proposalId } = input;
    if (typeof proposalId !== 'string' || proposalId.length === 0) return null;
    const asOf = clock().toISOString();
    return withCompanySnapshot(companyId, async ({ tx }) => {
      const rows = await tx.$queryRaw<ProposalRow[]>`
        SELECT "proposalId", "companyId", "patternId", "patternVersion", "reasonCode",
               "windowFrom", "windowTo", "definitions", "state"::text AS "state",
               "submitterActorId", "revision", "createdAt", "updatedAt"
        FROM "AnalyticsCoachingProposal"
        WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${proposalId}::uuid
      `;
      const row = rows[0];
      if (row === undefined) return null;
      const record = toProposal(row);
      const revisions = await tx.$queryRaw<ProposalRevisionRow[]>`
        SELECT "companyId", "proposalId", "revision", "observedPattern", "baseline",
               "recommendation", "trialMetric", "limitations", "supportingCases", "evidence",
               "proposedOwnerActorId", "authorActorId", "createdAt"
        FROM "AnalyticsProposalRevision"
        WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${proposalId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const revisionRow = revisions[0];
      if (revisionRow === undefined) return null;
      const reviews = await tx.$queryRaw<(ProposalReviewRow & {
        sourceSnapshot: unknown; ownCases: string[] | null; ownEvidence: unknown;
      })[]>`
        SELECT v."reviewId", v."companyId", v."proposalId", v."revision", v."decision"::text AS "decision",
               v."reviewerActorId", v."submitterActorId", v."reason", v."requestKey", v."decidedAt",
               v."sourceSnapshot", r."supportingCases" AS "ownCases", r."evidence" AS "ownEvidence"
        FROM "AnalyticsProposalReview" v
        LEFT JOIN "AnalyticsProposalRevision" r
          ON r."companyId" = v."companyId" AND r."proposalId" = v."proposalId" AND r."revision" = v."revision"
        WHERE v."companyId" = ${companyId}::uuid AND v."proposalId" = ${proposalId}::uuid
        ORDER BY v."decidedAt", v."reviewId"
      `;
      const historySources = new Map<string, { caseIds: readonly string[]; retained: boolean }>();
      for (const history of reviews) {
        const caseIds = historicalReviewCases(history.sourceSnapshot);
        const ownCases = history.ownCases ?? [];
        if (caseIds.length === 0 || ownCases.length !== caseIds.length || ownCases.some((id) => !caseIds.includes(id))) {
          continue;
        }
        const ownPointers = readPointers(history.ownEvidence);
        const ownRetainer = await context.proposalRetainer(tx, companyId, caseIds, asOf);
        const deletedCases = await tombstonedCases(tx, companyId, caseIds);
        historySources.set(history.reviewId, {
          caseIds,
          retained: deletedCases.size === 0 && ownPointers.length > 0 && ownPointers.every((pointer) =>
            pointer.sourceVersion !== 'restricted' && pointer.caseId !== undefined &&
            caseIds.includes(pointer.caseId) && ownRetainer(pointer)),
        });
      }
      // A draft cites several conversations, so retention is judged per cited case: a pointer whose
      // case has no live link is not retained, and the draft's text is withheld rather than shown
      // against evidence that has expired.
      const retained = await context.proposalRetainer(
        tx,
        companyId,
        revisionRow.supportingCases,
        asOf,
      );
      // A cited case whose source was deleted retains nothing, whatever link survives: the draft is
      // blocked from being shown until it is recomputed without that case.
      const tombstoned = await tombstonedCases(tx, companyId, revisionRow.supportingCases);
      const retain: RetainEvidence = (pointer) =>
        pointer.caseId !== undefined && tombstoned.has(pointer.caseId) ? false : retained(pointer);
      const anchorCase = revisionRow.supportingCases[0];
      if (anchorCase === undefined) return null;
      const revision = toProposalRevision(revisionRow, {
        companyId,
        subject: { kind: 'case', companyId, caseId: anchorCase },
        retain,
      });
      const driverTopicId =
        driverTopicOf(row.definitions) ??
        (await dominantTopicOf(tx, companyId, revisionRow.supportingCases));
      const manifest = await proposalSourceVersions(tx, companyId, revisionRow.supportingCases);
      return {
        companyId,
        proposal: record,
        revision: revision.record,
        history: reviews.map(toProposalReview),
        historySources,
        ...(manifest === null ? {} : {
          evidenceRevision: proposalEvidenceRevision(proposalId, revisionRow.revision, manifest, revisionRow.evidence),
        }),
        driver: await driverFor(tx, companyId, record.window, driverTopicId, asOf),
        evidenceGeneration: await evidenceGenerationOf(tx, companyId, revisionRow.supportingCases),
        versions: proposalPins(record),
      };
    });
  }

  /** The driver a draft rests on, read from the same two-window comparison the overview shows. */
  async function driverFor(
    tx: TransactionClient,
    companyId: string,
    window: { readonly from: string; readonly to: string },
    driverTopicId: string,
    asOf: string,
  ): Promise<DriverRecord | null> {
    if (driverTopicId.length === 0) return null;
    const trend = await overview.trend(tx, companyId, { from: window.from, to: window.to }, asOf);
    const drivers = await overview.drivers(tx, companyId, trend, asOf);
    return drivers.find((driver) => driver.topicId === driverTopicId) ?? null;
  }

  async function evidenceGenerationOf(
    tx: TransactionClient,
    companyId: string,
    caseIds: readonly string[],
  ): Promise<number> {
    if (caseIds.length === 0) return 1;
    const rows = await tx.$queryRaw<{ generation: number | null }[]>`
      SELECT min(s."sourceGeneration") AS "generation"
      FROM "AnalyticsSubject" s
      WHERE s."companyId" = ${companyId}::uuid AND s."caseId" = ANY(${[...caseIds]}::uuid[])
    `;
    // The oldest generation across the cited cases is the one they all still hold, so a decision
    // taken at this number cannot have been taken against newer evidence.
    return rows[0]?.generation ?? 1;
  }

  /**
   * The explicit deletion epoch that covers one subject, or null.
   *
   * Read from the epoch log and matched by scope, so a subject discovered after the deletion is
   * fenced by the same tombstone. An expiry epoch is not a tombstone: `expired_sources` records a
   * schedule running out, and what is still retained stays readable.
   */
  async function explicitTombstone(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
  ): Promise<{ readonly epoch: number; readonly reason: string } | null> {
    const rows = await tx.$queryRaw<{ epoch: number; reason: string }[]>`
      SELECT "epoch", 'source_deleted'::text AS "reason"
      FROM "AnalyticsDeletionFence"
      WHERE "companyId" = ${companyId}::uuid
        AND "scope" <> 'expired_sources'
        AND (
          "scope" = 'company'
          OR ("scope" = 'case' AND lower("scopeId") = lower(${subjectRow.caseId}::text))
          OR ("scope" = 'subject' AND lower("scopeId") = lower(${subjectRow.subjectId}::text))
        )
      ORDER BY "epoch" DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  /** The cited cases whose source was deleted outright. */
  async function tombstonedCases(
    tx: TransactionClient,
    companyId: string,
    caseIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (caseIds.length === 0) return new Set<string>();
    const rows = await tx.$queryRaw<{ caseId: string }[]>`
      SELECT s."caseId"
      FROM "AnalyticsSubject" s
      WHERE s."companyId" = ${companyId}::uuid
        AND s."caseId" = ANY(${[...caseIds]}::uuid[])
        AND EXISTS (
          SELECT 1 FROM "AnalyticsDeletionFence" t
          WHERE t."companyId" = s."companyId"
            AND t."scope" <> 'expired_sources'
            AND (
              t."scope" = 'company'
              OR (t."scope" = 'case' AND lower(t."scopeId") = lower(s."caseId"::text))
              OR (t."scope" = 'subject' AND lower(t."scopeId") = lower(s."subjectId"::text))
            )
        )
    `;
    return new Set(rows.map((row) => row.caseId));
  }

  function driverTopicOf(definitions: unknown): string | null {
    if (typeof definitions !== 'object' || definitions === null) return null;
    const value = (definitions as Record<string, unknown>).driverTopicId;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  async function dominantTopicOf(
    tx: TransactionClient,
    companyId: string,
    caseIds: readonly string[],
  ): Promise<string> {
    if (caseIds.length === 0) return '';
    const rows = await tx.$queryRaw<{ primaryTopicId: string }[]>`
      SELECT a."primaryTopicId"
      FROM "AnalyticsTopicAssignment" a
      JOIN "AnalyticsSubject" s ON s."companyId" = a."companyId" AND s."subjectId" = a."subjectId"
      WHERE a."companyId" = ${companyId}::uuid
        AND s."caseId" = ANY(${[...caseIds]}::uuid[])
        AND a."primaryTopicId" IS NOT NULL
        AND a."revision" = (
          SELECT max(y."revision") FROM "AnalyticsTopicAssignment" y
          WHERE y."companyId" = a."companyId" AND y."subjectId" = a."subjectId"
        )
      GROUP BY a."primaryTopicId"
      ORDER BY count(*) DESC, a."primaryTopicId"
      LIMIT 1
    `;
    return rows[0]?.primaryTopicId ?? '';
  }

  function proposalPins(
    record: import('@teekirol/shared-types').CoachingProposal,
  ): readonly VersionPinRecord[] {
    const pins: VersionPinRecord[] = [];
    if (record.definitions.rubricId !== undefined) {
      pins.push({
        kind: 'rubric',
        id: record.definitions.rubricId,
        version: record.definitions.rubricVersion ?? '',
        effectiveFrom: record.createdAt,
        ...(record.definitions.rubricDigest === undefined
          ? {}
          : { digest: record.definitions.rubricDigest }),
      });
    }
    if (record.definitions.taxonomyId !== undefined) {
      pins.push({
        kind: 'taxonomy',
        id: record.definitions.taxonomyId,
        version: record.definitions.taxonomyVersion ?? '',
        effectiveFrom: record.createdAt,
        ...(record.definitions.taxonomyDigest === undefined
          ? {}
          : { digest: record.definitions.taxonomyDigest }),
      });
    }
    pins.push({
      kind: 'projection',
      id: PROJECTION_ID,
      version: PROJECTION_VERSION,
      effectiveFrom: new Date(0).toISOString(),
    });
    return pins;
  }

  return { subject, proposal };
}
