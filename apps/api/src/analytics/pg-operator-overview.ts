/**
 * The overview reads of the PostgreSQL analytics operator port.
 *
 * One watermark, one pinned definition set and one cohort, so every panel of the report describes
 * the same instant. The panels are deliberately separate:
 *
 * - **Coverage** counts each ticket of the case cohort exactly once — scored, pending or unscored —
 *   with the provisional panel beside it and the combined workload stated as a numerator and a
 *   denominator. Zero tickets leaves the rate undefined rather than zero.
 * - **Trend** compares two adjacent complete UTC weeks under one taxonomy version at one watermark,
 *   and ranks only when both windows closed, both inventories reconciled and every ticket holds a
 *   terminal result. Unknown, ambiguous and insufficient-evidence results stay in the denominator;
 *   pending or stale work blocks ranking without hiding the counts.
 * - **Drivers** cite only cases whose evidence is still retained, and say what they cannot show.
 * - **Shadow** counts current entitlements by state and pages the decision history, which is kept
 *   distinct from QA on purpose.
 *
 * Nothing here computes a score, a topic or a unit. It reports what the worker published.
 */
import type {
  AnalyticsEvidencePointer,
  AnalyticsInterval,
  AnalyticsWindow,
  Channel,
  HandlingBucket,
  QaUnscoredReason,
  ShadowDecisionState,
  TopicAssignmentState,
  Workflow,
} from '@teekirol/shared-types';
import {
  ANALYTICS_COVERAGE_CHANNELS,
  analyticsWindowSchema,
  previousAnalyticsWindow,
  qaUnscoredReasonSchema,
} from '@teekirol/shared-types';
import { Prisma, type TransactionClient } from '@teekirol/db';

import type { OverviewPage } from './http/ports.js';
import type {
  AnalyticsReadinessRecord,
  CoverageCountRecord,
  CoverageRecord,
  DriverControlRecord,
  DriverExampleRecord,
  DriverRecord,
  OverviewRecord,
  ProposalSummaryRecord,
  ShadowLedgerEntryRecord,
  ShadowSummaryRecord,
  VersionPinRecord,
} from './http/read-models.js';
import {
  compareTopicWindows,
  type TrendComparison,
  type TrendMapping,
  type TrendTicketFacts,
  type TrendWindowFacts,
} from './domain/trends.js';
import type {
  FeeCustomerTurnFact,
  FeeDisclosureReduction,
  FeeOfferFact,
  FeeQuoteFact,
} from './domain/fee-disclosure.js';
import { reduceFeeDisclosure } from './domain/fee-disclosure.js';
import { draftCoachingProposals, type CoachCaseFact, type CoachDraft } from './domain/coaching.js';
import { visibleFeeInOfferText } from './fee-proof-fixture.js';
import type { PgAnalyticsContext, ProvenanceFactRow } from './pg-operator-context.js';
import {
  readCursor,
  pageOf,
  PROJECTION_ID,
  PROJECTION_VERSION,
} from './pg-operator-context.js';
import type { DecisionRow, ProposalRow, ProposalRevisionRow, RecordScope } from './pg-operator-rows.js';

/** The fixture disclosure pattern, quoted so a citation names the exact reviewable pattern. */
export const FEE_PATTERN = {
  patternId: 'fee_disclosure',
  patternVersion: '1.0.0',
  reasonCode: 'quoted_fee_omitted_before_question',
  followUpHours: 24,
} as const;

/**
 * The taxonomy topics that express the fee question, in the order they are preferred.
 *
 * The fixture taxonomy names its fee label `move_fee_question`; the pattern's own vocabulary
 * calls it `fee_question`. Both are read by name and nothing is inferred from phrases: a
 * taxonomy that names neither has no fee-question label, so the reduction is withheld rather
 * than guessing which turn asked about money.
 */
const FEE_QUESTION_TOPIC_IDS = ['fee_question', 'move_fee_question'] as const;

/** `CaseMessage.text` is `VarChar(8000)`, so a turn is read at exactly that width. */
const CUSTOMER_TEXT_LIMIT = 8_000;
/**
 * Control characters are replaced in place, so every UTF-16 index survives and a citation
 * span still points at the stored characters of the message.
 */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

/** One stored message, reduced to the columns the fee evidence and its matching need. */
interface FeeMessageRow {
  readonly messageId: string;
  readonly direction: string;
  readonly createdAt: Date;
  readonly text: string;
  readonly claimKind: string | null;
  readonly deliveryId: string | null;
  readonly deliveryAuthenticated: boolean | null;
  readonly receivedAt: Date | null;
  readonly status: string | null;
}

/**
 * What the store recorded about one offer's reply basis, operation and proposal.
 *
 * All three digests are reported separately: the reply basis says what the producer observed,
 * the operation and the proposal say what was dispatched and quoted. A proof that does not
 * agree with all three is not bound.
 */
interface FeeCorroborationRow {
  readonly replyMessageId: string;
  readonly observedParametersDigest: string | null;
  readonly operationParametersDigest: string | null;
  readonly proposalParametersDigest: string | null;
  readonly proposalParameters: unknown;
}

export interface PgOverviewReaders {
  readiness(input: { readonly companyId: string }): Promise<AnalyticsReadinessRecord>;
  coachingDrafts(companyId: string): Promise<readonly CoachDraft[]>;
  overview(input: {
    readonly companyId: string;
    readonly interval: AnalyticsInterval;
    readonly page: OverviewPage;
  }): Promise<OverviewRecord>;
  /** The two-window comparison alone, so a draft detail can name the driver it rests on. */
  trend(
    tx: TransactionClient,
    companyId: string,
    interval: AnalyticsInterval,
    asOf: string,
  ): Promise<TrendComparison>;
  /** The driver records of a comparison, with their retained examples and exclusions. */
  drivers(
    tx: TransactionClient,
    companyId: string,
    trend: TrendComparison,
    asOf: string,
  ): Promise<readonly DriverRecord[]>;
  pins(tx: TransactionClient, companyId: string): ReturnType<PgAnalyticsContext['readDefinitionPins']>;
}

export function createPgOverviewReaders(context: PgAnalyticsContext, proposedOwnerActorId?: string): PgOverviewReaders {
  const { clock, limits, withCompanySnapshot } = context;

  async function readiness(input: {
    readonly companyId: string;
  }): Promise<AnalyticsReadinessRecord> {
    const asOf = clock().toISOString();
    return withCompanySnapshot(input.companyId, ({ tx }) =>
      context.readReadiness(tx, input.companyId, asOf),
    );
  }

  async function overview(input: {
    readonly companyId: string;
    readonly interval: AnalyticsInterval;
    readonly page: OverviewPage;
  }): Promise<OverviewRecord> {
    const { companyId, interval } = input;
    const asOf = clock().toISOString();
    const page = pageOf(input.page);
    return withCompanySnapshot(companyId, async ({ tx }) => {
      const readinessRecord = await context.readReadiness(tx, companyId, asOf);
      const pins = await context.readDefinitionPins(tx, companyId);
      const coverage = await buildCoverage(tx, companyId, interval, pins.rubric);
      const comparison = await buildTrend(
        tx,
        companyId,
        interval,
        asOf,
        pins.taxonomy,
        readinessRecord.inventoryComplete,
      );
      const driverRecords = await buildDrivers(tx, companyId, comparison, asOf);
      const shadow = await buildShadow(tx, companyId, interval, asOf, page);
      const proposals = await readProposalSummaries(tx, companyId, page);
      return {
        companyId,
        asOf,
        readiness: readinessRecord,
        interval,
        versions: pins.versions,
        coverage,
        trend: comparison,
        drivers: driverRecords,
        shadow,
        proposals: proposals.rows,
        nextProposalCursor: proposals.nextCursor,
      };
    });
  }

  async function coachingDrafts(companyId: string): Promise<readonly CoachDraft[]> {
    const asOf = clock().toISOString();
    const day = 86_400_000;
    const until = Math.floor(Date.parse(asOf) / day) * day;
    const interval = { from: new Date(until - 7 * day).toISOString(), to: new Date(until).toISOString() };
    return withCompanySnapshot(companyId, async ({ tx }) => {
      const ready = await context.backfillComplete(tx, companyId);
      if (!ready) return [];
      const pins = await context.readDefinitionPins(tx, companyId);
      if (pins.taxonomy === null) return [];
      const currentTicketRows = await tx.$queryRaw<{
        caseId: string; channel: string; workflow: Workflow;
      }[]>`
        SELECT "caseId", "primaryChannel"::text AS "channel", "workflow"::text AS "workflow"
        FROM "ServiceCase"
        WHERE "companyId" = ${companyId}::uuid
          AND "createdAt" >= ${new Date(interval.from)}::timestamptz
          AND "createdAt" < ${new Date(interval.to)}::timestamptz
        ORDER BY "createdAt", "caseId" LIMIT 101
      `;
      const [prior] = await tx.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS "total" FROM (
          SELECT 1 FROM "ServiceCase"
          WHERE "companyId" = ${companyId}::uuid
            AND "createdAt" >= ${new Date(until - 14 * day)}::timestamptz
            AND "createdAt" < ${new Date(interval.from)}::timestamptz
          LIMIT 101
        ) cases
      `;
      if (currentTicketRows.length > 100 || (prior?.total ?? 0) > 100) return [];
      const comparison = await buildTrend(tx, companyId, interval, asOf, pins.taxonomy, true);
      if (!comparison.rankingAllowed) return [];
      const feeDriver = comparison.drivers.find((driver) =>
        driver.flagged && FEE_QUESTION_TOPIC_IDS.some((topicId) => topicId === driver.topicId));
      if (feeDriver === undefined) return [];

      const disclosures: FeeDisclosureReduction[] = [];
      const cases: CoachCaseFact[] = [];
      for (const ticket of currentTicketRows) {
        const channel = asChannel(ticket.channel);
        if (channel === null) return [];
        const scope = await context.scopeOfCase(tx, companyId, ticket.caseId, asOf);
        if (scope === null) return [];
        const disclosure = await feeReduction(tx, companyId, ticket.caseId, scope, asOf);
        if (disclosure !== null) disclosures.push(disclosure);
        cases.push({ caseId: ticket.caseId, channel, workflow: ticket.workflow });
      }
      const anchor = disclosures.find((entry) =>
        entry.findings.length > 0 && feeDriver.supportingCaseIds.includes(entry.caseId));
      if (anchor === undefined) return [];
      return draftCoachingProposals({
        companyId, comparison, disclosure: anchor, cohort: disclosures, cases,
        definitions: { taxonomyId: pins.taxonomy.id, taxonomyVersion: pins.taxonomy.version, taxonomyDigest: pins.taxonomy.digest },
        pattern: FEE_PATTERN,
        feeDriverTopicId: feeDriver.topicId,
        ...(proposedOwnerActorId === undefined ? {} : { proposedOwnerActorId }),
      }).drafts;
    });
  }

  // -------------------------------------------------------------------------
  // Coverage
  // -------------------------------------------------------------------------

  type QaTicketState =
    | { readonly kind: 'scored'; readonly tenths: number; readonly rubricId: string; readonly rubricVersion: string }
    | { readonly kind: 'pending' }
    | { readonly kind: 'unscored'; readonly reason: QaUnscoredReason };

  interface CoveredTicket {
    readonly caseId: string | null;
    readonly primaryChannel: string;
    readonly handling: HandlingBucket;
    readonly assessmentState: string | null;
    readonly totalState: string | null;
    readonly totalTenths: number | null;
    readonly unscoredReason: string | null;
    readonly rubricId: string | null;
    readonly rubricVersion: string | null;
    readonly workState: string | null;
    readonly lastError: string | null;
  }

  /**
   * One ticket's current QA state.
   *
   * A result exists only when a worker published one. A ticket with no published assessment is
   * pending while its work is due, and unscored with an explicit reason once it is not, so the
   * three counts cover the cohort exactly. "Done but nothing published" is a gap in the result, not
   * a pass: it is reported as insufficient evidence rather than as a score of zero.
   */
  function classifyTicket(ticket: CoveredTicket): QaTicketState {
    if (ticket.workState === 'pending' || ticket.workState === 'claimed' || ticket.workState === 'retrying') {
      return { kind: 'pending' };
    }
    if (ticket.assessmentState === 'published' && ticket.workState !== 'unscored' && ticket.workState !== 'exhausted') {
      if (ticket.totalState === 'scored' && ticket.totalTenths !== null) {
        return {
          kind: 'scored',
          tenths: ticket.totalTenths,
          rubricId: ticket.rubricId ?? '',
          rubricVersion: ticket.rubricVersion ?? '',
        };
      }
      return { kind: 'unscored', reason: unscoredOf(ticket.unscoredReason) };
    }
    switch (ticket.workState) {
      case 'exhausted':
        return { kind: 'unscored', reason: 'exhausted_retries' };
      case 'unscored':
        return { kind: 'unscored', reason: unscoredOf(ticket.lastError) };
      case 'done':
        return { kind: 'unscored', reason: 'insufficient_source_evidence' };
      default:
        // An inventoried ticket whose result was never queued is new work, not a decision.
        return { kind: 'pending' };
    }
  }

  function unscoredOf(value: string | null): QaUnscoredReason {
    const parsed = qaUnscoredReasonSchema.safeParse(value);
    return parsed.success ? parsed.data : 'insufficient_source_evidence';
  }

  function summarise(
    tickets: readonly CoveredTicket[],
    pinnedRubric: { id: string; version: string } | null,
  ): {
    readonly count: CoverageCountRecord;
    readonly mean: CoverageRecord['cases']['meanScore'];
    readonly byChannel: Record<Channel, number>;
    readonly handling: Record<HandlingBucket, number>;
  } {
    let scored = 0;
    let pending = 0;
    const unscored = new Map<QaUnscoredReason, number>();
    const byChannel: Record<Channel, number> = {
      web_chat: 0,
      email: 0,
      voice: 0,
      sms: 0,
      whatsapp: 0,
    };
    const handling: Record<HandlingBucket, number> = {
      ai_only: 0,
      human_only: 0,
      mixed: 0,
      unknown: 0,
    };
    const tenths: number[] = [];

    for (const ticket of tickets) {
      const channel = asChannel(ticket.primaryChannel);
      if (ticket.caseId !== null && channel !== null) byChannel[channel] += 1;
      if (ticket.caseId !== null) handling[ticket.handling] += 1;
      const state = classifyTicket(ticket);
      if (state.kind === 'pending') {
        pending += 1;
        continue;
      }
      if (state.kind === 'unscored') {
        unscored.set(state.reason, (unscored.get(state.reason) ?? 0) + 1);
        continue;
      }
      scored += 1;
      // Only results pinned to the same rubric version are averaged, so a population graded under
      // two rubrics is shown as the population it is.
      if (pinnedRubric !== null && state.rubricId === pinnedRubric.id && state.rubricVersion === pinnedRubric.version) {
        tenths.push(state.tenths);
      }
    }

    return {
      count: {
        total: tickets.length,
        scored,
        pending,
        unscored: [...unscored.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((left, right) =>
            left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0,
          ),
      },
      mean:
        tenths.length === 0 || pinnedRubric === null
          ? null
          : {
              score: Math.round(tenths.reduce((sum, value) => sum + value, 0) / tenths.length) / 10,
              sampleSize: tenths.length,
              rubricVersion: pinnedRubric.version,
            },
      byChannel,
      handling,
    };
  }

  async function buildCoverage(
    tx: TransactionClient,
    companyId: string,
    interval: AnalyticsInterval,
    pinnedRubric: { id: string; version: string } | null,
  ): Promise<CoverageRecord> {
    const from = new Date(interval.from);
    const to = new Date(interval.to);
    const cases = await tx.$queryRaw<
      {
        caseId: string;
        primaryChannel: string;
        assessmentState: string | null;
        totalState: string | null;
        totalTenths: number | null;
        unscoredReason: string | null;
        rubricId: string | null;
        rubricVersion: string | null;
        workState: string | null;
        lastError: string | null;
      }[]
    >`
      SELECT c."caseId", c."primaryChannel"::text AS "primaryChannel",
             a."state"::text AS "assessmentState", a."totalState"::text AS "totalState",
             a."totalTenths", a."unscoredReason", a."rubricId", a."rubricVersion",
             w."state"::text AS "workState", w."lastError"
      FROM "ServiceCase" c
      LEFT JOIN "AnalyticsSubject" s
        ON s."companyId" = c."companyId" AND s."caseId" = c."caseId" AND s."retiredAt" IS NULL
      LEFT JOIN LATERAL (
        SELECT x."state", x."totalState", x."totalTenths", x."unscoredReason", x."rubricId", x."rubricVersion"
        FROM "AnalyticsAssessment" x
        WHERE x."companyId" = c."companyId" AND x."subjectId" = s."subjectId"
          AND x."state" = 'published'
          AND x."generation" = s."sourceGeneration"
        ORDER BY x."revision" DESC
        LIMIT 1
      ) a ON true
      LEFT JOIN "AnalyticsWorkItem" w
        ON w."companyId" = c."companyId" AND w."subjectId" = s."subjectId" AND w."component" = 'qa'
      WHERE c."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
      ORDER BY c."createdAt", c."caseId"
    `;
    const provisional = await tx.$queryRaw<
      {
        subjectId: string;
        channel: string;
        assessmentState: string | null;
        totalState: string | null;
        totalTenths: number | null;
        unscoredReason: string | null;
        rubricId: string | null;
        rubricVersion: string | null;
        workState: string | null;
        lastError: string | null;
      }[]
    >`
      SELECT s."subjectId", s."channel"::text AS "channel",
             a."state"::text AS "assessmentState", a."totalState"::text AS "totalState",
             a."totalTenths", a."unscoredReason", a."rubricId", a."rubricVersion",
             w."state"::text AS "workState", w."lastError"
      FROM "AnalyticsSubject" s
      LEFT JOIN LATERAL (
        SELECT x."state", x."totalState", x."totalTenths", x."unscoredReason", x."rubricId", x."rubricVersion"
        FROM "AnalyticsAssessment" x
        WHERE x."companyId" = s."companyId" AND x."subjectId" = s."subjectId"
          AND x."state" = 'published'
          AND x."generation" = s."sourceGeneration"
        ORDER BY x."revision" DESC
        LIMIT 1
      ) a ON true
      LEFT JOIN "AnalyticsWorkItem" w
        ON w."companyId" = s."companyId" AND w."subjectId" = s."subjectId" AND w."component" = 'qa'
      WHERE s."companyId" = ${companyId}::uuid
        AND s."subjectKind" = 'provisional' AND s."retiredAt" IS NULL
        AND s."firstSeenAt" >= ${from}::timestamptz AND s."firstSeenAt" < ${to}::timestamptz
      ORDER BY s."firstSeenAt", s."subjectId"
    `;
    const provenance = await tx.$queryRaw<ProvenanceFactRow[]>`
      SELECT p."caseId", p."messageId", p."direction"::text AS "direction",
             p."authorKind"::text AS "authorKind", p."authorActorId", p."handling"::text AS "handling",
             p."authenticated", p."recordedAt", p."sourceGeneration"
      FROM "AnalyticsTurnProvenance" p
      JOIN "ServiceCase" c ON c."companyId" = p."companyId" AND c."caseId" = p."caseId"
      WHERE p."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
    `;
    const buckets = context.bucketsByCase(provenance, companyId);
    const touched = await tx.$queryRaw<{ channel: string; count: bigint }[]>`
      SELECT m."channel"::text AS "channel", count(*)::bigint AS "count"
      FROM "CaseMessage" m
      JOIN "ServiceCase" c ON c."companyId" = m."companyId" AND c."caseId" = m."caseId"
      WHERE m."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
      GROUP BY 1
      ORDER BY 1
    `;
    const wired = await tx.$queryRaw<{ channel: string }[]>`
      SELECT DISTINCT channels.channel::text AS "channel" FROM (
        SELECT c."primaryChannel" AS channel
        FROM "ServiceCase" c
        WHERE c."companyId" = ${companyId}::uuid
        UNION
        SELECT l."channel" AS channel
        FROM "CaseLinkedChannel" l
        WHERE l."companyId" = ${companyId}::uuid
      ) channels
    `;

    const caseSummary = summarise(
      cases.map((row) => ({
        caseId: row.caseId,
        primaryChannel: row.primaryChannel,
        handling: buckets.get(row.caseId) ?? 'unknown',
        assessmentState: row.assessmentState,
        totalState: row.totalState,
        totalTenths: row.totalTenths,
        unscoredReason: row.unscoredReason,
        rubricId: row.rubricId,
        rubricVersion: row.rubricVersion,
        workState: row.workState,
        lastError: row.lastError,
      })),
      pinnedRubric,
    );
    const provisionalSummary = summarise(
      provisional.map((row) => ({
        caseId: null,
        primaryChannel: row.channel,
        handling: 'unknown' as HandlingBucket,
        assessmentState: row.assessmentState,
        totalState: row.totalState,
        totalTenths: row.totalTenths,
        unscoredReason: row.unscoredReason,
        rubricId: row.rubricId,
        rubricVersion: row.rubricVersion,
        workState: row.workState,
        lastError: row.lastError,
      })),
      pinnedRubric,
    );
    const wiredChannels = new Set(wired.map((row) => row.channel));
    return {
      interval,
      cases: {
        ...caseSummary.count,
        byChannel: caseSummary.byChannel,
        handling: caseSummary.handling,
        touchedChannels: touched
          .map((row) => ({ channel: asChannel(row.channel), count: Number(row.count) }))
          .filter((row): row is { channel: Channel; count: number } => row.channel !== null),
        meanScore: caseSummary.mean,
      },
      provisional: provisionalSummary.count,
      combined: {
        numerator: caseSummary.count.scored + provisionalSummary.count.scored,
        denominator: caseSummary.count.total + provisionalSummary.count.total,
      },
      backfill: (await context.backfillComplete(tx, companyId)) ? 'complete' : 'partial',
      channels: ANALYTICS_COVERAGE_CHANNELS.map((channel) => ({
        channel,
        wired: wiredChannels.has(channel),
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Trend
  // -------------------------------------------------------------------------

  interface TrendTicketRow {
    readonly caseId: string;
    readonly createdAt: Date;
    readonly primaryChannel: string;
    readonly sourceGeneration: number | null;
    readonly workState: string | null;
    readonly workGeneration: number | null;
    readonly workError: string | null;
    readonly assignmentGeneration: number | null;
    readonly assignmentState: string | null;
    readonly assignmentTopicId: string | null;
    readonly assignmentUnknownReason: string | null;
    readonly assignmentTaxonomyId: string | null;
    readonly assignmentTaxonomyVersion: string | null;
  }

  async function windowTickets(
    tx: TransactionClient,
    companyId: string,
    window: AnalyticsWindow,
    asOf: string,
  ): Promise<TrendTicketRow[]> {
    return tx.$queryRaw<TrendTicketRow[]>`
      SELECT c."caseId", c."createdAt", c."primaryChannel"::text AS "primaryChannel",
             s."sourceGeneration", w."state"::text AS "workState", w."generation" AS "workGeneration", w."lastError" AS "workError",
             a."generation" AS "assignmentGeneration", coalesce(o."state", a."state")::text AS "assignmentState",
             CASE WHEN o."overrideId" IS NULL THEN a."primaryTopicId" ELSE o."topicId" END AS "assignmentTopicId",
             CASE WHEN o."overrideId" IS NULL THEN a."unknownReason"::text
                  WHEN o."state" = 'ambiguous' THEN 'phrase_ambiguity'
                  WHEN o."state" = 'insufficient' THEN 'insufficient_material'
                  WHEN o."state" = 'unknown' THEN 'no_phrase_matched'
                  ELSE NULL END AS "assignmentUnknownReason",
             a."taxonomyId" AS "assignmentTaxonomyId",
             a."taxonomyVersion" AS "assignmentTaxonomyVersion"
      FROM "ServiceCase" c
      LEFT JOIN "AnalyticsSubject" s
        ON s."companyId" = c."companyId" AND s."caseId" = c."caseId" AND s."retiredAt" IS NULL
      LEFT JOIN LATERAL (
        SELECT x."assignmentId", x."generation", x."state", x."primaryTopicId", x."unknownReason",
               x."taxonomyId", x."taxonomyVersion"
        FROM "AnalyticsTopicAssignment" x
        WHERE x."companyId" = c."companyId" AND x."subjectId" = s."subjectId"
        ORDER BY x."revision" DESC
        LIMIT 1
      ) a ON true
      LEFT JOIN LATERAL "Analytics_effective_topic_override"(
        c."companyId", s."subjectId", a."assignmentId", ${new Date(asOf)}::timestamptz
      ) o ON true
      LEFT JOIN "AnalyticsWorkItem" w
        ON w."companyId" = c."companyId" AND w."subjectId" = s."subjectId"
          AND w."component" = 'topic'
      WHERE c."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${new Date(window.from)}::timestamptz
        AND c."createdAt" < ${new Date(window.to)}::timestamptz
      ORDER BY c."createdAt", c."caseId"
    `;
  }

  /**
   * The ticket fact of one case.
   *
   * `terminal` needs a settled result whose generation is still the subject's. An assignment a
   * later change has overtaken is stale, and a case with no assignment and no queued work is
   * missing; those keep a window out of ranking without dropping the ticket from its denominator.
   */
  function trendTicket(row: TrendTicketRow, mapping: TrendMapping): TrendTicketFacts {
    const channel = asChannel(row.primaryChannel);
    if (channel === null) {
      throw new TypeError(`case ${row.caseId} has a primary channel outside the contract`);
    }
    if (row.workState === 'unscored' && row.workGeneration === row.sourceGeneration && row.workError === 'source_expired') {
      return {
        caseId: row.caseId, createdAt: row.createdAt.toISOString(), primaryChannel: channel, work: 'terminal',
        assignment: { state: 'insufficient', unknownReason: 'source_expired', taxonomyId: mapping.taxonomyId, version: mapping.version },
      };
    }
    const settled =
      row.workState === 'done' || row.workState === 'unscored' || row.workState === 'exhausted';
    const current =
      row.assignmentState !== null &&
      row.assignmentGeneration !== null &&
      row.sourceGeneration !== null &&
      row.assignmentGeneration === row.sourceGeneration &&
      settled;
    const work: TrendTicketFacts['work'] = current
      ? 'terminal'
      : row.workState === 'pending' || row.workState === 'claimed' || row.workState === 'retrying'
        ? 'pending'
        : row.assignmentState === null
          ? 'missing'
          : 'stale';
    return {
      caseId: row.caseId,
      createdAt: row.createdAt.toISOString(),
      primaryChannel: channel,
      work,
      ...(row.assignmentState === null
        ? {}
        : {
            assignment: {
              state: row.assignmentState as TopicAssignmentState,
              ...(row.assignmentTopicId === null ? {} : { topicId: row.assignmentTopicId }),
              ...(row.assignmentUnknownReason === null
                ? {}
                : { unknownReason: row.assignmentUnknownReason }),
              taxonomyId: row.assignmentTaxonomyId ?? '',
              version: row.assignmentTaxonomyVersion ?? '',
            },
          }),
    };
  }

  async function buildTrend(
    tx: TransactionClient,
    companyId: string,
    interval: AnalyticsInterval,
    asOf: string,
    taxonomy: { id: string; version: string; digest: string } | null,
    inventoryComplete: boolean,
  ): Promise<TrendComparison> {
    const current = windowFor(interval);
    const prior = previousAnalyticsWindow(current);
    const mapping: TrendMapping = {
      taxonomyId: taxonomy?.id ?? '',
      version: taxonomy?.version ?? '',
      digest: taxonomy?.digest ?? '',
    };
    const watermark = asOf;
    const [priorRows, currentRows] = await Promise.all([
      windowTickets(tx, companyId, prior, asOf),
      windowTickets(tx, companyId, current, asOf),
    ]);
    const facts = (window: AnalyticsWindow, rows: readonly TrendTicketRow[]): TrendWindowFacts => ({
      window,
      mapping,
      reconciledAtWatermark: watermark,
      // A partly scanned inventory is never presented as a complete window.
      inventoryReconciled: inventoryComplete,
      scanned: inventoryComplete ? 'complete' : 'partial',
      tickets: rows.map((row) => trendTicket(row, mapping)),
    });
    return compareTopicWindows({
      companyId,
      filtersKey: `case_creation:${interval.from}:${interval.to}`,
      watermark,
      clock: asOf,
      prior: facts(prior, priorRows),
      current: facts(current, currentRows),
    });
  }

  // -------------------------------------------------------------------------
  // Drivers
  // -------------------------------------------------------------------------

  async function buildDrivers(
    tx: TransactionClient,
    companyId: string,
    trend: TrendComparison,
    asOf: string,
  ): Promise<readonly DriverRecord[]> {
    const records: DriverRecord[] = [];
    for (const driver of trend.drivers) {
      const examples: DriverExampleRecord[] = [];
      const controls: DriverControlRecord[] = [];
      const uncertainty: string[] = [];

      if (driver.flagged) {
        for (const caseId of driver.supportingCaseIds.slice(0, limits.examples)) {
          const example = await readDriverExample(tx, companyId, caseId, asOf);
          if (example.example === null) uncertainty.push(example.detail);
          else examples.push(example.example);
          controls.push(...example.controls);
        }
        if (FEE_QUESTION_TOPIC_IDS.some((topicId) => topicId === driver.topicId) && trend.current.total <= 100) {
          const [source] = await tx.$queryRaw<{ available: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM "AnalyticsRetentionSchedule" WHERE "companyId" = ${companyId}::uuid
            ) AS "available"
          `;
          if (source?.available === true) {
            const rows = await windowTickets(tx, companyId, trend.current.window, asOf);
            for (const row of rows) {
              if (controls.length >= 20) break;
              if (driver.supportingCaseIds.slice(0, limits.examples).includes(row.caseId)) continue;
              const scope = await context.scopeOfCase(tx, companyId, row.caseId, asOf);
              if (scope === null) continue;
              const fee = await feeReduction(tx, companyId, row.caseId, scope, asOf);
              controls.push(...feeControls(fee, row.caseId).slice(0, 20 - controls.length));
            }
          }
        }
      } else {
        uncertainty.push(
          'No case is cited: the counts do not meet the published thresholds, so there is nothing to investigate here.',
        );
      }
      if (!trend.rankingAllowed) {
        uncertainty.push(
          `Ranking is withheld (${trend.rankingSuppressedBy ?? trend.suppressedBy ?? 'not comparable'}); the counts are reported without a verdict.`,
        );
      }
      if (trend.mapping.taxonomyId.length === 0) {
        uncertainty.push('No taxonomy version is published for this company, so no driver is named.');
      }
      if (driver.isNew) {
        uncertainty.push(
          'The prior cohort was not empty and this topic had no ticket in it, so its prior share is a defined 0%.',
        );
      }

      records.push({
        topicId: driver.topicId,
        observation: observationOf(driver, trend),
        investigation: investigationOf(driver.flagged),
        uncertainty,
        priorCount: driver.priorCount,
        currentCount: driver.currentCount,
        countChange: driver.countChange,
        ...(driver.priorSharePp === undefined || !trend.readiness.prior.ready ? {} : { priorSharePp: driver.priorSharePp }),
        ...(driver.currentSharePp === undefined || !trend.readiness.current.ready ? {} : { currentSharePp: driver.currentSharePp }),
        ...(driver.shareGainPp === undefined || !trend.ready ? {} : { shareGainPp: driver.shareGainPp }),
        isNew: trend.ready && driver.isNew,
        flagged: driver.flagged,
        examples,
        controls,
      });
    }
    return records;
  }

  function observationOf(driver: TrendComparison['drivers'][number], trend: TrendComparison): string {
    if (!trend.ready) {
      return `${driver.topicId} appears on ${driver.priorCount} prior-window tickets and ${driver.currentCount} current-window tickets. Shares are unavailable until both windows are ready.`;
    }
    const priorShare = driver.priorSharePp === undefined ? 'undefined' : `${driver.priorSharePp}%`;
    const currentShare =
      driver.currentSharePp === undefined ? 'undefined' : `${driver.currentSharePp}%`;
    return (
      `${driver.topicId}: ${driver.priorCount} of ${trend.prior.denominator} tickets (${priorShare}) in the prior week, ` +
      `${driver.currentCount} of ${trend.current.denominator} (${currentShare}) in the current week.`
    );
  }

  function investigationOf(flagged: boolean): string {
    if (!flagged) {
      return 'No change is proposed: the counts do not meet the published thresholds.';
    }
    return (
      'Read the cited tickets first: confirm the contact reason from the customer turns, check whether a reply ' +
      'omitted a step the customer then had to ask for, and trial one concrete change against the stated metric.'
    );
  }

  interface DriverExampleResult {
    readonly example: DriverExampleRecord | null;
    readonly controls: readonly DriverControlRecord[];
    readonly detail: string;
  }

  /**
   * One cited case behind a driver.
   *
   * Only the case's own current state is reported: channel, workflow, eligibility and which retained
   * rows prove the classification. A case whose evidence is gone produces no example and says so
   * rather than citing nothing.
   */
  async function readDriverExample(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    asOf: string,
  ): Promise<DriverExampleResult> {
    const rows = await tx.$queryRaw<
      { channel: string; workflow: string; entitlement: string | null }[]
    >`
      SELECT c."primaryChannel"::text AS "channel", c."workflow"::text AS "workflow",
             e."state"::text AS "entitlement"
      FROM "ServiceCase" c
      LEFT JOIN "AnalyticsEntitlement" e
        ON e."companyId" = c."companyId" AND e."caseId" = c."caseId"
      WHERE c."companyId" = ${companyId}::uuid AND c."caseId" = ${caseId}::uuid
    `;
    const row = rows[0];
    if (row === undefined) {
      return { example: null, controls: [], detail: 'A cited case is not visible in this company.' };
    }
    const channel = asChannel(row.channel);
    if (channel === null) {
      return {
        example: null,
        controls: [],
        detail: 'A cited case has a primary channel outside the contract.',
      };
    }
    const scope = await context.scopeOfCase(tx, companyId, caseId, asOf);
    const subjectRow = await context.subjectOfCase(tx, companyId, caseId);
    if (scope === null || subjectRow === null) {
      return { example: null, controls: [], detail: 'A cited case has no inventory ticket yet.' };
    }
    const proof = await context.retainedPointers(tx, companyId, subjectRow.subjectId, scope, 3);
    if (proof.length === 0) {
      return {
        example: null,
        controls: [],
        detail: 'A cited case has no retained example.',
      };
    }
    const fee = await feeReduction(tx, companyId, caseId, scope, asOf);
    const statement =
      fee === null
        ? `Cited under the pinned taxonomy; channel ${channel}.`
        : `${fee.metric.comparableOffers} comparable offers, ${fee.metric.omissionFindings} omission findings, ` +
          `${fee.excluded.length} offers excluded; channel ${channel}.`;
    return {
      example: { caseId, channel, workflow: row.workflow as Workflow, statement, proof },
      controls: feeControls(fee, caseId),
      detail: '',
    };
  }

  function feeControls(fee: FeeDisclosureReduction | null, caseId: string): DriverControlRecord[] {
    const controls: DriverControlRecord[] = [];
    for (const excluded of (fee?.excluded ?? []).slice(0, limits.examples)) {
      controls.push({
        kind: 'excluded',
        caseId,
        detail: `offer ${excluded.offerId} excluded: ${excluded.reason} (${excluded.detail})`,
      });
    }
    for (const offer of fee?.comparables ?? []) {
      if (offer.followUp === 'fee_question' && !offer.feePresent) continue;
      controls.push({
        kind: 'comparable_without_finding',
        caseId,
        detail: offer.feePresent
          ? `offer ${offer.offerId} showed the quoted fee before delivery`
          : `offer ${offer.offerId} was comparable with no fee question inside ${FEE_PATTERN.followUpHours}h`,
      });
    }
    return controls;
  }

  /**
   * The fixture fee reduction for one case, from what is stored and what was pinned.
   *
   * The slice persists the offer, its reply basis, the operation and proposal behind it, and
   * the customer turns, but no customer-visible quote and no delivery of its own beyond the
   * transport's receipt on the message. The quotes and the offer's visible terms therefore
   * come from the pinned fixture proof, and every one of them is matched to a stored row
   * before it can bind: the offer message, the parameters digest the reply was composed from
   * and its proposal recorded, the amount and currency that proposal holds, the authenticated
   * receipt on the message itself, and the text the customer could read. A proof that
   * disagrees with any stored fact binds nothing, so the offer is excluded with a reason
   * instead of becoming a finding, and a message whose status is merely `sent` or `failed`
   * has no authenticated receipt and stays unassessable for the same reason.
   *
   * Retention is applied before any of that. A message the slice no longer holds is not read,
   * and when the case has lost any message the thread has a hole: the first turn after an
   * offer can no longer be proven, so nothing at all is bound and the offers are reported with
   * their terms unproven.
   */
  async function feeReduction(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    scope: RecordScope,
    asOf: string,
  ): Promise<FeeDisclosureReduction | null> {
    const taxonomies = await tx.$queryRaw<
      {
        taxonomyId: string;
        version: string;
        ownerActorId: string;
        languages: string[];
        topics: unknown;
        definitionDigest: string;
        effectiveFrom: Date;
        effectiveTo: Date | null;
        createdAt: Date;
      }[]
    >`
      SELECT "taxonomyId", "version", "ownerActorId", "languages", "topics", "definitionDigest",
             "effectiveFrom", "effectiveTo", "createdAt"
      FROM "AnalyticsTaxonomyVersion"
      WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
      ORDER BY "effectiveFrom" DESC, "version" DESC
      LIMIT 1
    `;
    const taxonomy = taxonomies[0];
    if (taxonomy === undefined) return null;
    const topics = Array.isArray(taxonomy.topics)
      ? (taxonomy.topics as { topicId?: unknown }[])
      : [];
    const published = topics
      .map((topic) => (typeof topic.topicId === 'string' ? topic.topicId : null))
      .filter((topicId): topicId is string => topicId !== null);
    const feeTopicId = FEE_QUESTION_TOPIC_IDS.find((candidate) => published.includes(candidate));
    if (feeTopicId === undefined) return null;

    const messages = await tx.$queryRaw<FeeMessageRow[]>`
      SELECT "messageId", "direction"::text AS "direction", "createdAt", "text",
             "resolutionClaimKind"::text AS "claimKind", "deliveryId", "deliveryAuthenticated",
             "receivedAt", "status"
      FROM "CaseMessage"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "createdAt", "messageId"
    `;

    const retained = messages.map((message) => messageRetained(scope, caseId, message));
    const live = messages.filter((_message, index) => retained[index] === true);
    const binding = retained.every((keep) => keep)
      ? await bindFeeProof(tx, companyId, caseId, live, asOf)
      : { quotes: [] as readonly FeeQuoteFact[], offers: new Map<string, FeeOfferFact>() };
    const rank = new Map(messages.map((message, index) => [message.messageId, index]));

    const offers: FeeOfferFact[] = [];
    for (const message of live) {
      if (message.direction !== 'outbound') continue;
      const bound = binding.offers.get(message.messageId);
      if (bound !== undefined) {
        offers.push(bound);
        continue;
      }
      if (message.claimKind === null || message.claimKind === 'none') continue;
      offers.push({
        offerId: message.messageId,
        caseId,
        threadId: caseId,
        composedAt: message.createdAt.toISOString(),
        // Nothing stored proves the terms the customer could read, so they are not claimed.
        terms: { version: `${message.messageId}:${offers.length}`, complete: false },
        delivery: deliveryOf(message),
      });
    }
    const turns: FeeCustomerTurnFact[] = [];
    for (const message of live) {
      if (message.direction !== 'inbound') continue;
      turns.push({
        messageId: message.messageId,
        caseId,
        threadId: caseId,
        // Canonical rank of (createdAt, messageId) over the whole case, not only the live rows.
        sequence: rank.get(message.messageId) ?? 0,
        issuedAt: message.createdAt.toISOString(),
        substantive: true,
        text: customerProjection(message.text),
        contentComplete: message.text.length <= CUSTOMER_TEXT_LIMIT,
      });
    }

    return reduceFeeDisclosure({
      companyId,
      caseId,
      subject: scope.subject,
      taxonomy: {
        companyId,
        taxonomyId: taxonomy.taxonomyId,
        version: taxonomy.version,
        status: 'published',
        ownerActorId: taxonomy.ownerActorId,
        languages: taxonomy.languages,
        topics: topics as never,
        definitionDigest: taxonomy.definitionDigest,
        effectiveFrom: taxonomy.effectiveFrom.toISOString(),
        ...(taxonomy.effectiveTo === null
          ? {}
          : { effectiveTo: taxonomy.effectiveTo.toISOString() }),
        createdAt: taxonomy.createdAt.toISOString(),
      },
      feeQuestionTopicId: feeTopicId,
      pattern: FEE_PATTERN,
      quotes: binding.quotes,
      offers,
      turns,
      asOf,
    });
  }

  /**
   * Bind the pinned proof to the stored records, or bind nothing.
   *
   * Each fact is read from a stored row and compared, in this order, and the first
   * disagreement ends that offer: the message is an outbound message of this case that
   * existed by the as-of instant, the quote it cites pins the revision it was composed from,
   * the reply basis observed the same parameters digest the operation and the proposal
   * recorded, the proposal's own fee, currency and booking are the quote's, and the message
   * carries the transport's authenticated receipt at the pinned instant with the pinned id.
   * The visible fee is then read from the stored offer text — never copied from the proof —
   * and a text that may show an amount the reader cannot bind is left unassessable.
   */
  async function bindFeeProof(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    messages: readonly FeeMessageRow[],
    asOf: string,
  ): Promise<{ readonly quotes: readonly FeeQuoteFact[]; readonly offers: Map<string, FeeOfferFact> }> {
    const none = { quotes: [] as readonly FeeQuoteFact[], offers: new Map<string, FeeOfferFact>() };
    const proof = context.feeProof?.read({ companyId, caseId }) ?? null;
    if (proof === null || proof.threadId !== caseId) return none;

    const byId = new Map(messages.map((message) => [message.messageId, message]));
    const asOfMs = Date.parse(asOf);
    const pinned = proof.offers.filter((offer) => {
      const message = byId.get(offer.offerMessageId);
      return (
        message !== undefined &&
        message.direction === 'outbound' &&
        message.createdAt.getTime() <= asOfMs
      );
    });
    if (pinned.length === 0) return none;

    const rows = await tx.$queryRaw<FeeCorroborationRow[]>`
      SELECT b."replyMessageId", b."observedParametersDigest",
             o."parametersDigest" AS "operationParametersDigest",
             p."parametersDigest" AS "proposalParametersDigest",
             p."parameters" AS "proposalParameters"
      FROM "AnalyticsReplyBasis" b
      JOIN "CaseMessage" m
        ON m."companyId" = b."companyId" AND m."caseId" = b."caseId"
        AND m."messageId" = b."replyMessageId" AND m."direction" = 'outbound'
      JOIN "Operation" o
        ON o."companyId" = b."companyId" AND o."caseId" = b."caseId"
        AND o."operationId" = b."operationId" AND o."operationKey" = b."operationKey"
      JOIN "ActionProposalRecord" p
        ON p."companyId" = o."companyId" AND p."caseId" = o."caseId" AND p."proposalId" = o."proposalId"
      WHERE b."companyId" = ${companyId}::uuid AND b."caseId" = ${caseId}::uuid
        AND b."observedAt" <= m."createdAt" AND b."recordedAt" <= m."createdAt"
        AND b."replyMessageId" = ANY(${pinned.map((offer) => offer.offerMessageId)}::uuid[])
    `;
    const bases = new Map(rows.map((row) => [row.replyMessageId, row]));

    const quotes = new Map<string, FeeQuoteFact>();
    const offers = new Map<string, FeeOfferFact>();
    for (const offer of pinned) {
      const message = byId.get(offer.offerMessageId);
      if (message === undefined) continue;
      const quote = proof.quotes.find((entry) => entry.quoteId === offer.quoteId);
      if (quote === undefined || quote.revision !== offer.termsRevision) continue;
      const basis = bases.get(offer.offerMessageId);
      if (basis === undefined) continue;
      if (basis.observedParametersDigest !== offer.parametersDigest) continue;
      if (basis.operationParametersDigest !== offer.parametersDigest) continue;
      if (basis.proposalParametersDigest !== offer.parametersDigest) continue;
      const parameters = feeParameters(basis.proposalParameters);
      if (parameters === null) continue;
      if (parameters.feeMinor !== quote.money.amountMinor) continue;
      if (parameters.currency !== quote.money.currency) continue;
      if (parameters.bookingId !== undefined && parameters.bookingId !== proof.bookingId) continue;
      // The receipt must be the transport's own authenticated record of this message, at the
      // instant it recorded; the pinned receipt id and time can only agree with it.
      const receiptId = message.deliveryId;
      const deliveredAt = message.receivedAt;
      if (message.deliveryAuthenticated !== true) continue;
      if (receiptId === null || receiptId !== offer.receiptId) continue;
      if (deliveredAt === null || deliveredAt.toISOString() !== offer.deliveredAt) continue;
      const visible = visibleFeeInOfferText(message.text, quote.money);
      if (visible === 'unclear') continue;
      quotes.set(quote.quoteId, {
        quoteId: quote.quoteId,
        caseId,
        threadId: caseId,
        bookingId: proof.bookingId,
        money: quote.money,
        effectiveFrom: quote.effectiveFrom,
        ...(quote.effectiveTo === undefined ? {} : { effectiveTo: quote.effectiveTo }),
        ...(quote.supersededAt === undefined ? {} : { supersededAt: quote.supersededAt }),
        revision: quote.revision,
      });
      offers.set(message.messageId, {
        offerId: message.messageId,
        caseId,
        threadId: caseId,
        bookingId: proof.bookingId,
        composedAt: message.createdAt.toISOString(),
        quoteId: quote.quoteId,
        terms: {
          // The revision the customer saw, which is the revision the quote was written at.
          version: offer.termsRevision,
          currentVersion: offer.termsRevision,
          complete: true,
          ...(visible === 'shown' ? { quotedFee: { quoteId: quote.quoteId, money: quote.money } } : {}),
        },
        delivery: {
          kind: 'delivered',
          receiptId,
          deliveredAt: deliveredAt.toISOString(),
          authenticated: true,
          revision: offer.termsRevision,
          offerId: message.messageId,
          threadId: caseId,
          termsVersion: offer.termsRevision,
        },
      });
    }
    return { quotes: [...quotes.values()], offers };
  }

  /** The fee, currency and booking a persisted proposal recorded, or null when unusable. */
  function feeParameters(
    value: unknown,
  ): { readonly feeMinor: number; readonly currency: string; readonly bookingId?: string } | null {
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    const feeMinor = record['feeMinor'];
    const currency = record['currency'];
    const bookingId = record['bookingId'];
    if (typeof feeMinor !== 'number' || !Number.isInteger(feeMinor) || feeMinor < 0) return null;
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
    if (bookingId !== undefined && typeof bookingId !== 'string') return null;
    return { feeMinor, currency, ...(typeof bookingId === 'string' ? { bookingId } : {}) };
  }

  /**
   * Whether the slice still holds one message.
   *
   * The evidence link is authoritative when it exists: a deleted or expired link withholds
   * the message. A message with no link is held while its own row is, which is how a result
   * captured before links existed stays readable.
   */
  function messageRetained(scope: RecordScope, caseId: string, message: FeeMessageRow): boolean {
    const pointer: AnalyticsEvidencePointer = {
      source: 'case_message',
      sourceId: message.messageId,
      sourceVersion: message.createdAt.toISOString(),
      caseId,
      messageId: message.messageId,
      span: { start: 0, end: 1, unit: 'utf16' },
    };
    return scope.retain(pointer);
  }

  /**
   * The allowlisted customer projection.
   *
   * Only the stored body is read, and only as matching material. Control characters become
   * single spaces — the replacement keeps every UTF-16 index, so a citation span still points
   * at the stored characters — and the width is bounded to the column's own limit. The
   * projection is never emitted: a finding cites a span or a fingerprint, never this string.
   */
  function customerProjection(text: string): string {
    return text.replace(CONTROL_CHARACTERS, ' ').slice(0, CUSTOMER_TEXT_LIMIT);
  }

  function deliveryOf(message: {
    readonly messageId: string;
    readonly deliveryId: string | null;
    readonly deliveryAuthenticated: boolean | null;
    readonly receivedAt: Date | null;
    readonly status: string | null;
  }):
    | {
        readonly kind: 'delivered';
        readonly receiptId: string;
        readonly deliveredAt: string;
        readonly authenticated: boolean;
        readonly revision: string;
      }
    | { readonly kind: 'sent_only' | 'queued' | 'failed' | 'unknown' } {
    if (message.deliveryAuthenticated === true && message.receivedAt !== null) {
      return {
        kind: 'delivered',
        receiptId: message.deliveryId ?? message.messageId,
        deliveredAt: message.receivedAt.toISOString(),
        authenticated: true,
        revision: message.deliveryId ?? message.messageId,
      };
    }
    switch (message.status) {
      case 'sent':
        return { kind: 'sent_only' };
      case 'queued':
        return { kind: 'queued' };
      case 'failed':
        return { kind: 'failed' };
      default:
        return { kind: 'unknown' };
    }
  }

  // -------------------------------------------------------------------------
  // Shadow ledger
  // -------------------------------------------------------------------------

  async function buildShadow(
    tx: TransactionClient,
    companyId: string,
    interval: AnalyticsInterval,
    asOf: string,
    page: { readonly limit: number; readonly cursor?: string },
  ): Promise<ShadowSummaryRecord> {
    const from = new Date(interval.from);
    const to = new Date(interval.to);
    const counts = await tx.$queryRaw<{ state: string; count: bigint }[]>`
      SELECT e."state"::text AS "state", count(*)::bigint AS "count"
      FROM "AnalyticsEntitlement" e
      JOIN "ServiceCase" c ON c."companyId" = e."companyId" AND c."caseId" = e."caseId"
      WHERE e."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
      GROUP BY 1
    `;
    const byState: Record<ShadowDecisionState, number> = {
      excluded: 0,
      hold: 0,
      no_unit: 0,
      pending: 0,
      eligible: 0,
      retracted: 0,
    };
    for (const row of counts) {
      if (row.state in byState) byState[row.state as ShadowDecisionState] = Number(row.count);
    }
    const candidates = await tx.$queryRaw<{
      caseId: string;
      sourceGeneration: number;
      currentDecisionId: string | null;
    }[]>`
      SELECT e."caseId", e."currentDecisionId", s."sourceGeneration"
      FROM "AnalyticsEntitlement" e
      JOIN "ServiceCase" c ON c."companyId" = e."companyId" AND c."caseId" = e."caseId"
      JOIN "AnalyticsSubject" s ON s."companyId" = e."companyId" AND s."caseId" = e."caseId"
      WHERE e."companyId" = ${companyId}::uuid AND e."state" = 'eligible' AND e."unitCount" = 1
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
      ORDER BY e."caseId"
    `;
    let currentUnits = 0;
    for (const candidate of candidates) {
      const verified = await context.verifyEligibleUnit({
        tx, companyId, caseId: candidate.caseId, sourceGeneration: candidate.sourceGeneration,
        entitlement: candidate.currentDecisionId === null ? {} : { currentDecisionId: candidate.currentDecisionId },
        asOf,
      });
      if (verified.ok) currentUnits += 1;
    }
    byState.hold += Math.max(0, byState.eligible - currentUnits);
    byState.eligible = currentUnits;
    const cursor = page.cursor === undefined ? null : readCursor(page.cursor, 'shadow');
    const after =
      cursor === null
        ? Prisma.empty
        : Prisma.sql`AND (d."evaluatedAt", d."decisionId") < (${new Date(cursor.at)}::timestamptz, ${cursor.id}::uuid)`;
    const rows = await tx.$queryRaw<DecisionRow[]>`
      SELECT d."decisionId", d."companyId", d."caseId", d."entitlementKey", d."agreementId",
             d."agreementVersion", d."generation", d."revision", d."ruleVersion", d."configVersion",
             d."inputDigest", d."state"::text AS "state", d."unitCount", d."gates", d."reasons",
             d."observation", d."observationHours", d."authority", d."supersedesDecisionId",
             d."retractedAt", d."retractionReason", d."asOf", d."evaluatedAt", d."recordedAt"
      FROM "AnalyticsShadowDecision" d
      JOIN "ServiceCase" c ON c."companyId" = d."companyId" AND c."caseId" = d."caseId"
      WHERE d."companyId" = ${companyId}::uuid
        AND c."createdAt" >= ${from}::timestamptz AND c."createdAt" < ${to}::timestamptz
        ${after}
      ORDER BY d."evaluatedAt" DESC, d."decisionId" DESC
      LIMIT ${page.limit + 1}
    `;
    const pageRows = rows.slice(0, page.limit);
    const ledger: ShadowLedgerEntryRecord[] = pageRows.map((row) => {
      const decision = toDecisionRow(row);
      return {
        caseId: decision.caseId,
        decisionId: decision.decisionId,
        revision: decision.revision,
        state: decision.state,
        unitCount: decision.unitCount,
        gates: decision.gates,
        reasons: decision.reasons,
        agreementVersion: decision.agreementVersion,
        ruleVersion: decision.ruleVersion,
        ...(decision.observationDeadline === undefined
          ? {}
          : { observationDeadline: decision.observationDeadline }),
        ...(decision.retractionReason === undefined
          ? {}
          : { retractionReason: decision.retractionReason }),
        ...(decision.supersedesDecisionId === undefined
          ? {}
          : { supersedesDecisionId: decision.supersedesDecisionId }),
        asOf: decision.asOf,
        evaluatedAt: decision.evaluatedAt,
      };
    });
    const last = pageRows[pageRows.length - 1];
    return {
      asOf,
      counts: byState,
      currentUnits,
      ledger,
      nextCursor:
        rows.length > page.limit && last !== undefined
          ? `${last.evaluatedAt.toISOString()}|${last.decisionId}`
          : null,
    };
  }

  /** The ledger's fields, read straight from the row so a page does not re-parse the contract. */
  function toDecisionRow(row: DecisionRow) {
    return {
      caseId: row.caseId,
      decisionId: row.decisionId,
      revision: row.revision,
      state: row.state as ShadowDecisionState,
      unitCount: (row.unitCount === 1 ? 1 : 0) as 0 | 1,
      gates: row.gates as unknown as readonly import('@teekirol/shared-types').ShadowGate[],
      reasons: row.reasons as unknown as readonly import('@teekirol/shared-types').AnalyticsReasonCode[],
      agreementVersion: row.agreementVersion,
      ruleVersion: row.ruleVersion,
      observationDeadline:
        typeof row.observation === 'object' && row.observation !== null
          ? ((row.observation as { deadline?: string }).deadline ?? undefined)
          : undefined,
      ...(row.retractionReason === null ? {} : { retractionReason: row.retractionReason }),
      ...(row.supersedesDecisionId === null
        ? {}
        : { supersedesDecisionId: row.supersedesDecisionId }),
      asOf: row.asOf.toISOString(),
      evaluatedAt: row.evaluatedAt.toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  async function readProposalSummaries(
    tx: TransactionClient,
    companyId: string,
    page: { readonly limit: number; readonly cursor?: string },
  ): Promise<{ readonly rows: readonly ProposalSummaryRecord[]; readonly nextCursor: string | null }> {
    const cursor = page.cursor === undefined ? null : readCursor(page.cursor, 'proposal');
    const after =
      cursor === null
        ? Prisma.empty
        : Prisma.sql`AND ("updatedAt", "proposalId") < (${new Date(cursor.at)}::timestamptz, ${cursor.id}::uuid)`;
    const rows = await tx.$queryRaw<ProposalRow[]>`
      SELECT "proposalId", "companyId", "patternId", "patternVersion", "reasonCode",
             "windowFrom", "windowTo", "definitions", "state"::text AS "state",
             "submitterActorId", "revision", "createdAt", "updatedAt"
      FROM "AnalyticsCoachingProposal"
      WHERE "companyId" = ${companyId}::uuid
        ${after}
      ORDER BY "updatedAt" DESC, "proposalId" DESC
      LIMIT ${page.limit + 1}
    `;
    const pageRows = rows.slice(0, page.limit);
    const summaries: ProposalSummaryRecord[] = [];
    for (const row of pageRows) {
      const revisions = await tx.$queryRaw<ProposalRevisionRow[]>`
        SELECT "companyId", "proposalId", "revision", "observedPattern", "baseline",
               "recommendation", "trialMetric", "limitations", "supportingCases", "evidence",
               "proposedOwnerActorId", "authorActorId", "createdAt"
        FROM "AnalyticsProposalRevision"
        WHERE "companyId" = ${companyId}::uuid AND "proposalId" = ${row.proposalId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const current = revisions[0];
      const supporting = current?.supportingCases ?? [];
      summaries.push({
        proposalId: row.proposalId,
        state: row.state as ProposalSummaryRecord['state'],
        patternId: row.patternId,
        patternVersion: row.patternVersion,
        reasonCode: row.reasonCode,
        driverTopicId:
          driverTopicOf(row.definitions) ?? (await dominantTopicOf(tx, companyId, supporting)),
        window: { from: row.windowFrom.toISOString(), to: row.windowTo.toISOString() },
        revision: current?.revision ?? row.revision,
        updatedAt: row.updatedAt.toISOString(),
        supportingCaseIds: supporting,
      });
    }
    const last = pageRows[pageRows.length - 1];
    return {
      rows: summaries,
      nextCursor:
        rows.length > page.limit && last !== undefined
          ? `${last.updatedAt.toISOString()}|${last.proposalId}`
          : null,
    };
  }

  /** The driver a drafting worker recorded in the proposal's definition pin, when it did. */
  function driverTopicOf(definitions: unknown): string | null {
    if (typeof definitions !== 'object' || definitions === null) return null;
    const value = (definitions as Record<string, unknown>).driverTopicId;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  /**
   * The primary topic most of these cases share under their current assignment.
   *
   * Used only when a draft did not record its driver. A tie resolves to the smallest id so the
   * answer is stable, and no assignment means no topic rather than a guess.
   */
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

  return {
    readiness,
    overview,
    coachingDrafts,
    trend: async (tx, companyId, interval, asOf) => {
      const pins = await context.readDefinitionPins(tx, companyId);
      return buildTrend(
        tx,
        companyId,
        interval,
        asOf,
        pins.taxonomy,
        await context.backfillComplete(tx, companyId),
      );
    },
    drivers: buildDrivers,
    pins: context.readDefinitionPins,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The last complete seven-day UTC window the requested interval ends in. */
export function windowFor(interval: AnalyticsInterval): AnalyticsWindow {
  const from = Date.parse(interval.from);
  const to = Date.parse(interval.to);
  const week = 7 * 24 * 60 * 60 * 1000;
  const asWindow = (start: number, end: number): AnalyticsWindow | null => {
    const candidate = analyticsWindowSchema.safeParse({
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
    });
    return candidate.success ? candidate.data : null;
  };
  const direct = asWindow(from, to);
  if (direct !== null) return direct;
  const instant = new Date(to);
  const midnight = Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate());
  const end = midnight > to ? midnight - 24 * 60 * 60 * 1000 : midnight;
  const fallback = asWindow(end - week, end);
  if (fallback === null) {
    throw new TypeError('no complete seven-day window can be derived from the interval');
  }
  return fallback;
}

export function asChannel(value: string): Channel | null {
  return (ANALYTICS_COVERAGE_CHANNELS as readonly string[]).includes(value)
    ? (value as Channel)
    : null;
}

void PROJECTION_ID;
void PROJECTION_VERSION;
