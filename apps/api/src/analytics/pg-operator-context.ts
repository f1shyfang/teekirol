/**
 * Shared plumbing for the PostgreSQL analytics operator port.
 *
 * Three things live here because more than one module needs them and a second copy would drift:
 *
 * 1. **One company transaction.** The port opens its own transaction, binds the repositories the
 *    worker already owns to that client and clock, and hands the caller both the client and the
 *    repositories. A review therefore runs the store's own compare-and-swap instead of a second
 *    implementation of it.
 * 2. **Retention.** A citation is mapped only when the source row it names is still held. The
 *    index is read inside the same transaction as the record it filters, so evidence that expires
 *    while a report is being built cannot slip into it.
 * 3. **Failure mapping.** A persistence refusal becomes `stale`, `conflict` or `not_independent`,
 *    which are the only branches the routes can render, and never becomes `committed`.
 */
import type {
  AnalyticsEntitlement,
  AnalyticsEvidencePointer,
  AnalyticsSubject,
  HandlingBucket,
  TurnProvenance,
} from '@teekirol/shared-types';
import { handlingBucket, parametersDigest, turnProvenanceSchema } from '@teekirol/shared-types';
import {
  DEFAULT_CLAIM_LEASE_MS,
  Prisma,
  type AnalyticsRepositories,
  type ConciergeStore,
  type RepositoryContext,
  type TransactionClient,
  createAnalyticsRepositories,
  createCoordinationRepositories,
  isConciergePersistenceError,
  readInventoryReconciliation,
} from '@teekirol/db';

import type { FeeProofPort } from './fee-proof-fixture.js';
import { COACH_FIXTURE_EVALUATOR } from './reply-issuance.js';
import type { OverviewPage, ReviewOutcome } from './http/ports.js';
import type {
  AnalyticsReadinessReason,
  AnalyticsReadinessRecord,
  ReviewReceiptRecord,
  VersionPinRecord,
} from './http/read-models.js';
import type { RecordScope, RetainEvidence, SubjectRow } from './pg-operator-rows.js';
import { toSubject } from './pg-operator-rows.js';

export const DEFAULT_PAGE = 25;
export const MAX_PAGE = 100;

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

/** The projection this port reads, pinned on every report and record it answers. */
export const PROJECTION_ID = 'analytics-projection';
export const PROJECTION_VERSION = COACH_FIXTURE_EVALUATOR.projectionVersion;

/** The columns of one inventory ticket, so every subject read selects the same shape. */
export const SUBJECT_COLUMNS = `"subjectId", "companyId", "subjectKind"::text AS "subjectKind",
  "caseId", "messageId", "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt",
  "discoveredBy"::text AS "discoveredBy", "sourceGeneration", "deletionEpoch", "retiredAt",
  "retiredIntoSubjectId", "lastChangedAt"`;

/** One recorded turn, reduced to the fields the handling bucket needs. */
export interface ProvenanceFactRow {
  readonly caseId: string | null;
  readonly messageId: string;
  readonly direction: string;
  readonly authorKind: string;
  readonly authorActorId: string | null;
  readonly handling: string;
  readonly authenticated: boolean;
  readonly recordedAt: Date;
  readonly sourceGeneration: number;
}

/** The tenant definitions a report is pinned to, with their version records. */
export interface DefinitionPins {
  readonly rubric: { id: string; version: string; digest: string; effectiveFrom: string } | null;
  readonly taxonomy: { id: string; version: string; digest: string; effectiveFrom: string } | null;
  readonly agreement: { id: string; version: string; digest: string; effectiveFrom: string } | null;
  readonly versions: readonly VersionPinRecord[];
}

/**
 * The fixture ledger's answer about one applied effect.
 *
 * The worker's positive decision cites the connector's own record; this port re-reads it before it
 * shows a current unit, because a unit whose proof has become unavailable or no longer matches is not
 * a unit anyone may bill for. The composition hands in the read-only booking-proof adapter.
 */
export interface EffectProofPort {
  read(input: {
    readonly tx: TransactionClient;
    readonly operationId: string;
    readonly parametersDigest: string;
    readonly companyId: string;
    readonly caseId: string;
    readonly operationKey: string;
    readonly reference: string;
  }): Promise<'verified' | 'unavailable' | 'mismatched'>;
}

/** Why a current eligible unit may not be shown. */
export interface UnitVerification {
  readonly ok: boolean;
  readonly detail: string;
  /**
   * True when this check withdrew the unit, so the caller knows the ledger moved rather than the
   * view merely declining to show it.
   */
  readonly retracted?: boolean;
}

export interface PgAnalyticsContextOptions {
  readonly store: ConciergeStore;
  /** The read-only proof adapter. Without it no unit is shown: an unproved unit is withheld. */
  readonly effectProof?: EffectProofPort;
  /**
   * The read-only fee proof the fixture rehearsal pinned, if any.
   *
   * It answers one question — the quotes and offers pinned for this company and case — and
   * offers no write, send, charge or billing capability. Without it, fee evidence is reduced
   * over the stored offers alone, with their visible terms and delivery unproven, so no
   * omission is ever claimed.
   */
  readonly feeProof?: FeeProofPort;
  /** The fixture analytics option; an off deployment reports readiness as paused. */
  readonly enabled: boolean;
  readonly clock?: () => Date;
  readonly limits?: {
    readonly examples?: number;
    readonly ledger?: number;
  };
}

export interface ScopeRepositories {
  readonly tx: TransactionClient;
  readonly analytics: AnalyticsRepositories;
  readonly coordination: ReturnType<typeof createCoordinationRepositories>;
}

/** A cursor is the sort key of the last row a page returned, and nothing else. */
export interface ListCursor {
  readonly at: string;
  readonly id: string;
}

export interface PgAnalyticsContext {
  readonly store: ConciergeStore;
  readonly enabled: boolean;
  readonly clock: () => Date;
  readonly limits: { readonly examples: number; readonly ledger: number };
  /** The typed, scoped proof a fee reducer may bind, or null when nothing was pinned. */
  readonly feeProof: FeeProofPort | null;
  withCompany<T>(companyId: string, work: (scope: ScopeRepositories) => Promise<T>): Promise<T>;
  withCompanySnapshot<T>(companyId: string, work: (scope: ScopeRepositories) => Promise<T>): Promise<T>;
  /** Every table this port reads an evidence pointer out of, filtered to what is still held. */
  retainerFor(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
    asOf: string,
  ): Promise<RetainEvidence>;
  /**
   * Whether copied turn detail — a topic candidate's phrase and span — may still be shown for a
   * subject. False once any of its message citations is gone.
   */
  detailRetained(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
    asOf: string,
  ): Promise<boolean>;
  retainedPointers(
    tx: TransactionClient,
    companyId: string,
    subjectId: string,
    scope: RecordScope,
    limit: number,
  ): Promise<AnalyticsEvidencePointer[]>;
  proposalRetainer(
    tx: TransactionClient,
    companyId: string,
    caseIds: readonly string[],
    asOf: string,
  ): Promise<RetainEvidence>;
  subjectOfCase(tx: TransactionClient, companyId: string, caseId: string): Promise<SubjectRow | null>;
  scopeOfCase(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    asOf: string,
  ): Promise<RecordScope | null>;
  enqueueComponent(
    tx: TransactionClient,
    companyId: string,
    subjectId: string,
    component: 'qa' | 'topic' | 'eligibility',
    generation: number,
  ): Promise<void>;
  staleOutcome(currentRevision: number, detail: string): ReviewOutcome<ReviewReceiptRecord>;
  mapPersistenceFailure(
    error: unknown,
    currentRevision: number,
    operation?: 'review' | 'publish',
  ): ReviewOutcome<ReviewReceiptRecord>;
  /** Ready, stale, incomplete or paused at one source watermark. */
  readReadiness(tx: TransactionClient, companyId: string, asOf: string): Promise<AnalyticsReadinessRecord>;
  /** The one published version of each tenant definition a report is read under. */
  readDefinitionPins(tx: TransactionClient, companyId: string): Promise<DefinitionPins>;
  /** True when the latest durable scan reached the end of both sources. */
  backfillComplete(tx: TransactionClient, companyId: string): Promise<boolean>;
  /** The handling bucket of each case, from recorded provenance and nothing else. */
  bucketsByCase(
    rows: readonly ProvenanceFactRow[],
    companyId: string,
  ): Map<string, HandlingBucket>;
  /** The handling bucket of one case, or unknown when nothing proves it. */
  bucketOfCase(tx: TransactionClient, companyId: string, caseId: string | null): Promise<HandlingBucket>;
  /**
   * Re-check a current eligible unit under the case lock before showing it.
   *
   * It takes the same `ServiceCase` row lock the coordination writers take, then re-reads the latest
   * source generation, the open holds and the decision's proof, and re-reads the fixture ledger. Any
   * doubt withdraws the unit from the view; the decision history stays visible in the ledger.
   */
  readIndependentEffect(input: Parameters<EffectProofPort['read']>[0]): Promise<boolean>;
  verifyEligibleUnit(input: {
    readonly tx: TransactionClient;
    readonly companyId: string;
    readonly caseId: string;
    readonly sourceGeneration: number;
    readonly entitlement: Pick<AnalyticsEntitlement, 'currentDecisionId'>;
    readonly asOf?: string;
  }): Promise<UnitVerification>;
}

export interface ProposalSourceVersion {
  readonly caseId: string;
  readonly subjectId: string;
  readonly sourceGeneration: number;
  readonly deletionEpoch: number;
}

export async function proposalSourceVersions(
  tx: TransactionClient, companyId: string, caseIds: readonly string[], lock = false,
): Promise<readonly ProposalSourceVersion[] | null> {
  const ids = [...new Set(caseIds)].sort();
  if (ids.length === 0 || ids.length !== caseIds.length) return null;
  const rows = await tx.$queryRaw<ProposalSourceVersion[]>`
    SELECT "caseId", "subjectId", "sourceGeneration", "deletionEpoch"
    FROM "AnalyticsSubject"
    WHERE "companyId" = ${companyId}::uuid AND "caseId" = ANY(${ids}::uuid[]) AND "retiredAt" IS NULL
    ORDER BY "caseId"
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
  `;
  return rows.length === ids.length && rows.every((row, index) => row.caseId === ids[index]) ? rows : null;
}

export function proposalEvidenceRevision(
  proposalId: string, revision: number, manifest: readonly ProposalSourceVersion[], evidence: unknown,
): string {
  return parametersDigest({ proposalId, revision, manifest, evidence });
}

export function historicalReviewCases(manifest: unknown): readonly string[] {
  if (!Array.isArray(manifest) || manifest.length === 0) return [];
  const caseIds: string[] = [];
  for (const entry of manifest) {
    if (typeof entry !== 'object' || entry === null || typeof entry.caseId !== 'string' ||
        typeof entry.subjectId !== 'string' || !Number.isInteger(entry.sourceGeneration) ||
        !Number.isInteger(entry.deletionEpoch) || caseIds.includes(entry.caseId)) return [];
    caseIds.push(entry.caseId);
  }
  return caseIds;
}

interface RetentionIndex {
  readonly links: Map<string, boolean>;
  readonly sourceIds: Set<string>;
  readonly liveMessages: Map<string, string>;
}

export function createPgAnalyticsContext(options: PgAnalyticsContextOptions): PgAnalyticsContext {
  const { store, enabled, effectProof } = options;
  const feeProof = options.feeProof ?? null;
  const clock = options.clock ?? ((): Date => new Date());
  const limits = {
    examples: clamp(options.limits?.examples ?? 3, 1, 10),
    ledger: clamp(options.limits?.ledger ?? DEFAULT_PAGE, 1, MAX_PAGE),
  };

  function withCompany<T>(
    companyId: string,
    work: (scope: ScopeRepositories) => Promise<T>,
    isolationLevel?: Prisma.TransactionIsolationLevel,
  ): Promise<T> {
    if (typeof companyId !== 'string' || companyId.length === 0) {
      return Promise.reject(new TypeError('a company id is required for every analytics call'));
    }
    return store.prisma.$transaction(async (tx) => {
      const context: RepositoryContext = {
        tx,
        companyId,
        clock,
        claimLeaseMs: DEFAULT_CLAIM_LEASE_MS,
      };
      return work({
        tx,
        analytics: createAnalyticsRepositories(context),
        coordination: createCoordinationRepositories(context),
      });
    }, { ...TRANSACTION_OPTIONS, ...(isolationLevel === undefined ? {} : { isolationLevel }) });
  }

  async function withCompanySnapshot<T>(companyId: string, work: (scope: ScopeRepositories) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await withCompany(companyId, work, Prisma.TransactionIsolationLevel.RepeatableRead);
      } catch (error) {
        const retryable = error instanceof Prisma.PrismaClientKnownRequestError &&
          (error.code === 'P2034' || (error.code === 'P2010' && error.meta?.code === '40001'));
        if (!retryable || attempt >= 2) throw error;
      }
    }
  }

  /**
   * What a subject still holds at `asOf`.
   *
   * A link is live while it is neither deleted nor past its expiry. A `case_message` citation with
   * no link is live only while the message row itself is, which keeps a legacy result readable
   * while its text exists and hides it the moment it does not. Anything else is withheld: the port
   * cannot prove it is retained, and an unprovable citation is not evidence.
   */
  async function retentionIndex(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
    asOf: string,
  ): Promise<RetentionIndex> {
    const links = await tx.$queryRaw<
      { source: string; sourceId: string; sourceVersion: string; expiresAt: Date | null; deletedAt: Date | null }[]
    >`
      SELECT "source", "sourceId", "sourceVersion", "expiresAt", "deletedAt"
      FROM "AnalyticsEvidenceLink"
      WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
    `;
    const index = new Map<string, boolean>();
    const sourceIds = new Set<string>();
    const expiry = Date.parse(asOf);
    for (const row of links) {
      const live = row.deletedAt === null && (row.expiresAt === null || row.expiresAt.getTime() > expiry);
      const source = `${row.source}:${row.sourceId}`;
      sourceIds.add(source);
      const key = `${source}:${row.sourceVersion}`;
      index.set(key, live && index.get(key) !== false);
    }
    const [schedule] = await tx.$queryRaw<{ sourceDays: number }[]>`
      SELECT "sourceDays" FROM "AnalyticsRetentionSchedule" WHERE "companyId" = ${companyId}::uuid
    `;
    const cutoff = new Date(expiry - (schedule?.sourceDays ?? 0) * 86_400_000);
    const messages =
      subjectRow.caseId === null
        ? await tx.$queryRaw<{ messageId: string; createdAt: Date }[]>`
            SELECT "messageId", "createdAt" FROM "CaseMessage"
            WHERE "companyId" = ${companyId}::uuid AND "messageId" = ${subjectRow.messageId}::uuid
              AND "createdAt" > ${cutoff}::timestamptz
          `
        : await tx.$queryRaw<{ messageId: string; createdAt: Date }[]>`
            SELECT "messageId", "createdAt" FROM "CaseMessage"
            WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${subjectRow.caseId}::uuid
              AND "createdAt" > ${cutoff}::timestamptz
          `;
    return {
      links: index,
      sourceIds,
      liveMessages: new Map(messages.map((row) => [row.messageId, row.createdAt.toISOString()])),
    };
  }

  async function retainerFor(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
    asOf: string,
  ): Promise<RetainEvidence> {
    const index = await retentionIndex(tx, companyId, subjectRow, asOf);
    return (pointer) => {
      const source = `${pointer.source}:${pointer.sourceId}`;
      const linked = index.links.get(`${source}:${pointer.sourceVersion}`);
      if (pointer.source === 'case_message') {
        const message = pointer.messageId ?? pointer.sourceId;
        return message === pointer.sourceId && (linked === true || (linked === undefined && !index.sourceIds.has(source))) &&
          index.liveMessages.get(message) === pointer.sourceVersion;
      }
      if (linked !== undefined) return linked;
      // The restriction marker this port itself writes is not a source claim.
      if (pointer.source === 'audit_event' && pointer.sourceVersion === 'restricted') return true;
      return false;
    };
  }

  /**
   * Whether the turn detail a record copied out of a message may still be shown.
   *
   * A topic assignment stores the phrase it matched and the span of it, which is the customer's own
   * text and a pointer into it. When any of the subject's message citations has expired or been
   * deleted, that copy cannot be shown any more, so the read keeps the topic ids and the counts and
   * drops the phrase and the span. One cheap statement, evaluated in the same transaction as the
   * record it filters.
   */
  async function detailRetained(
    tx: TransactionClient,
    companyId: string,
    subjectRow: SubjectRow,
    asOf: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ lost: number }[]>`
      SELECT count(*)::int AS "lost"
      FROM "AnalyticsEvidenceLink"
      WHERE "companyId" = ${companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
        AND "source" = 'case_message'
        AND (
          "deletedAt" IS NOT NULL
          OR ("expiresAt" IS NOT NULL AND "expiresAt" <= ${asOf}::timestamptz)
        )
    `;
    return (rows[0]?.lost ?? 0) === 0;
  }

  async function retainedPointers(
    tx: TransactionClient,
    companyId: string,
    subjectId: string,
    scope: RecordScope,
    limit: number,
  ): Promise<AnalyticsEvidencePointer[]> {
    const rows = await tx.$queryRaw<
      {
        source: string;
        sourceId: string;
        sourceVersion: string;
        digest: string | null;
        spanStart: number | null;
        spanEnd: number | null;
        caseId: string | null;
        messageId: string | null;
        expiresAt: Date | null;
      }[]
    >`
      SELECT l."source", l."sourceId", l."sourceVersion", l."digest", l."spanStart", l."spanEnd",
             s."caseId", s."messageId", l."expiresAt"
      FROM "AnalyticsEvidenceLink" l
      JOIN "AnalyticsSubject" s ON s."companyId" = l."companyId" AND s."subjectId" = l."subjectId"
      WHERE l."companyId" = ${companyId}::uuid AND l."subjectId" = ${subjectId}::uuid
        AND l."deletedAt" IS NULL
      ORDER BY l."createdAt", l."evidenceId"
      LIMIT 50
    `;
    const pointers: AnalyticsEvidencePointer[] = [];
    for (const row of rows) {
      const pointer = linkPointer(row, scope);
      if (pointer === null || !scope.retain(pointer)) continue;
      pointers.push(pointer);
      if (pointers.length >= limit) break;
    }
    return pointers;
  }

  /**
   * One stored link as a bounded citation.
   *
   * The span is capped at the contract's limit and a row with no span is cited by the structured
   * field the link names, so a citation always says exactly what was compared. A case citation is
   * dropped when it is not this subject's own case, and a provisional subject never carries one.
   */
  function linkPointer(
    row: {
      readonly source: string;
      readonly sourceId: string;
      readonly sourceVersion: string;
      readonly digest: string | null;
      readonly spanStart: number | null;
      readonly spanEnd: number | null;
      readonly caseId: string | null;
      readonly messageId: string | null;
    },
    scope: RecordScope,
  ): AnalyticsEvidencePointer | null {
    if (scope.subject.kind === 'provisional' && row.caseId !== null) return null;
    if (scope.subject.kind === 'case' && row.caseId !== scope.subject.caseId) return null;
    const bounded =
      row.spanStart !== null && row.spanEnd !== null && row.spanEnd > row.spanStart
        ? {
            span: {
              start: row.spanStart,
              end: Math.min(row.spanEnd, row.spanStart + 2_000),
              unit: 'utf16' as const,
            },
          }
        : { structured: { source_row: row.sourceId.slice(0, 60) } };
    return {
      source: row.source as AnalyticsEvidencePointer['source'],
      sourceId: row.sourceId,
      sourceVersion: row.sourceVersion,
      ...(row.digest === null ? {} : { digest: row.digest }),
      ...(scope.subject.kind === 'case' && row.caseId !== null ? { caseId: row.caseId } : {}),
      ...(row.messageId === null ? {} : { messageId: row.messageId }),
      ...bounded,
    } as AnalyticsEvidencePointer;
  }

  async function proposalRetainer(
    tx: TransactionClient,
    companyId: string,
    caseIds: readonly string[],
    asOf: string,
  ): Promise<RetainEvidence> {
    const live = new Map<string, boolean>();
    for (const caseId of new Set(caseIds)) {
      const rows = await tx.$queryRaw<SubjectRow[]>`
        SELECT "subjectId", "companyId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
               "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt",
               "discoveredBy"::text AS "discoveredBy", "sourceGeneration", "deletionEpoch",
               "retiredAt", "retiredIntoSubjectId", "lastChangedAt"
        FROM "AnalyticsSubject"
        WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      `;
      const subjectRow = rows[0];
      if (subjectRow === undefined) {
        live.set(caseId, false);
        continue;
      }
      const index = await retentionIndex(tx, companyId, subjectRow, asOf);
      for (const [key, value] of index.links) live.set(`${caseId}|${key}`, value);
      for (const [message, revision] of index.liveMessages) live.set(`${caseId}|message|${message}:${revision}`, true);
    }
    return (pointer) => {
      // The restriction marker this port writes in place of a lost citation is not a source claim,
      // so it survives the filter that removed the pointer it replaced.
      if (pointer.source === 'audit_event' && pointer.sourceVersion === 'restricted') return true;
      if (pointer.caseId === undefined) return false;
      if (live.get(pointer.caseId) === false) return false;
      const linked = live.get(`${pointer.caseId}|${pointer.source}:${pointer.sourceId}:${pointer.sourceVersion}`) === true;
      return linked && (pointer.source !== 'case_message' ||
        live.get(`${pointer.caseId}|message|${pointer.sourceId}:${pointer.sourceVersion}`) === true);
    };
  }

  async function subjectOfCase(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
  ): Promise<SubjectRow | null> {
    const rows = await tx.$queryRaw<SubjectRow[]>`
      SELECT "subjectId", "companyId", "subjectKind"::text AS "subjectKind", "caseId", "messageId",
             "channel"::text AS "channel", "caseCreatedAt", "firstSeenAt",
             "discoveredBy"::text AS "discoveredBy", "sourceGeneration", "deletionEpoch",
             "retiredAt", "retiredIntoSubjectId", "lastChangedAt"
      FROM "AnalyticsSubject"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
    `;
    return rows[0] ?? null;
  }

  async function scopeOfCase(
    tx: TransactionClient,
    companyId: string,
    caseId: string,
    asOf: string,
  ): Promise<RecordScope | null> {
    const subjectRow = await subjectOfCase(tx, companyId, caseId);
    if (subjectRow === null) return null;
    const subject: AnalyticsSubject = toSubject(subjectRow);
    return {
      companyId,
      subject,
      retain: await retainerFor(tx, companyId, subjectRow, asOf),
      retainsDetail: await detailRetained(tx, companyId, subjectRow, asOf),
    };
  }

  /**
   * Make one component due, keeping the generation the work must still hold.
   *
   * This is how the port asks for a result it is not allowed to compute: a correction, a cleared
   * hold and a fresh eligibility read all become queued work, and the worker publishes the answer
   * or publishes nothing.
   */
  async function enqueueComponent(
    tx: TransactionClient,
    companyId: string,
    subjectId: string,
    component: 'qa' | 'topic' | 'eligibility',
    generation: number,
  ): Promise<void> {
    const now = clock();
    await tx.$queryRaw`
      INSERT INTO "AnalyticsWorkItem" (
        "workItemId", "companyId", "subjectId", "component", "state", "generation",
        "attemptCount", "maxAttempts", "nextEligibleAt", "createdAt", "updatedAt"
      ) VALUES (
        ${randomId()}::uuid, ${companyId}::uuid, ${subjectId}::uuid,
        ${component}::"AnalyticsComponent", 'pending', ${generation}, 0, 5,
        ${now}::timestamptz, ${now}::timestamptz, ${now}::timestamptz
      )
      ON CONFLICT ("companyId", "subjectId", "component") DO UPDATE
        SET "state" = 'pending',
            "generation" = EXCLUDED."generation",
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "claimedBy" = NULL,
            "nextEligibleAt" = EXCLUDED."nextEligibleAt",
            "completedAt" = NULL,
            "updatedAt" = EXCLUDED."updatedAt"
    `;
  }

  function staleOutcome(currentRevision: number, detail: string): ReviewOutcome<ReviewReceiptRecord> {
    return { kind: 'stale', currentRevision, detail };
  }

  function mapPersistenceFailure(
    error: unknown,
    currentRevision: number,
    operation: 'review' | 'publish' = 'review',
  ): ReviewOutcome<ReviewReceiptRecord> {
    if (isConciergePersistenceError(error)) {
      switch (error.code) {
        case 'conflict':
          return { kind: 'conflict', detail: error.message };
        case 'stale':
        case 'claim_lost':
        case 'not_found':
          return staleOutcome(currentRevision, error.message);
        case 'forbidden':
          return { kind: 'not_independent', detail: error.message };
        default:
          // A malformed record is not a decision the caller may retry as if nothing happened.
          return {
            kind: 'not_independent',
            detail:
              operation === 'publish'
                ? `the definition could not be published: ${error.message}`
                : `the decision cannot be recorded from the stored records: ${error.message}`,
          };
      }
    }
    const text = error instanceof Error ? error.message : String(error);
    if (/23P01|exclusion constraint/.test(text)) {
      return { kind: 'conflict', detail: 'another version already covers that effective interval' };
    }
    if (/23505|duplicate key/.test(text)) {
      return { kind: 'conflict', detail: 'that decision or request key already exists' };
    }
    throw error;
  }

  // -------------------------------------------------------------------------
  // Shared reads
  // -------------------------------------------------------------------------

  /**
   * Ready, stale, incomplete or paused at one source watermark.
   *
   * The inventory is complete only when the latest durable scan reached the end of both sources,
   * so a partly indexed inventory is never reported as complete. Pending work makes the report
   * stale, not ready: counts exist, the results behind them are still catching up.
   */
  async function readReadiness(
    tx: TransactionClient,
    companyId: string,
    asOf: string,
  ): Promise<AnalyticsReadinessRecord> {
    const counts = await tx.$queryRaw<
      { cases: bigint; provisional: bigint; pendingWork: bigint; changes: bigint }[]
    >`
      SELECT
        (SELECT count(*) FROM "ServiceCase" c
          WHERE c."companyId" = ${companyId}::uuid)::bigint AS "cases",
        (SELECT count(*) FROM "AnalyticsSubject" s
          WHERE s."companyId" = ${companyId}::uuid AND s."subjectKind" = 'provisional'
            AND s."retiredAt" IS NULL)::bigint AS "provisional",
        (SELECT count(*) FROM "AnalyticsWorkItem" w
          WHERE w."companyId" = ${companyId}::uuid
            AND w."state" IN ('pending', 'claimed', 'retrying'))::bigint AS "pendingWork",
        (SELECT count(*) FROM "AnalyticsChangeEvent" e
          WHERE e."companyId" = ${companyId}::uuid AND e."consumedAt" IS NULL)::bigint AS "changes"
    `;
    const row = counts[0];
    const schedule = await tx.$queryRaw<{ sourceDays: number }[]>`
      SELECT "sourceDays" FROM "AnalyticsRetentionSchedule" WHERE "companyId" = ${companyId}::uuid
    `;
    const inventoryComplete = await backfillComplete(tx, companyId);
    const reasons: AnalyticsReadinessReason[] = [];
    if (!enabled) reasons.push('worker_paused');
    if (!inventoryComplete) reasons.push('backfill_incomplete');
    if (Number(row?.changes ?? 0n) > 0) reasons.push('unconsumed_changes');
    if (Number(row?.pendingWork ?? 0n) > 0) reasons.push('pending_work');
    // A tenant without a retention schedule keeps nothing by design, so its evidence is treated as
    // not retainable and the report says so instead of implying an unlimited lifetime.
    if (schedule[0] === undefined) reasons.push('source_expired');
    const state: AnalyticsReadinessRecord['state'] = !enabled
      ? 'paused'
      : !inventoryComplete
        ? 'incomplete'
        : reasons.length === 0
          ? 'ready'
          : 'stale';
    return {
      companyId,
      asOf,
      state,
      reasons,
      inventoryComplete,
      counts: {
        cases: Number(row?.cases ?? 0n),
        provisional: Number(row?.provisional ?? 0n),
        pendingWork: Number(row?.pendingWork ?? 0n),
        unconsumedChanges: Number(row?.changes ?? 0n),
      },
    };
  }

  /**
   * The one published version of each tenant definition a report is read under.
   *
   * Each is the latest published version by effective time, so both trend windows, the rubric
   * average and the agreement name the same instants. A definition that was never published is
   * absent rather than defaulted from another company.
   */
  async function readDefinitionPins(
    tx: TransactionClient,
    companyId: string,
  ): Promise<DefinitionPins> {
    const rubrics = await tx.$queryRaw<
      { definitionId: string; version: string; definitionDigest: string; effectiveFrom: Date }[]
    >`
      SELECT "rubricId" AS "definitionId", "version", "definitionDigest", "effectiveFrom"
      FROM "AnalyticsRubricVersion"
      WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
      ORDER BY "effectiveFrom" DESC, "version" DESC
      LIMIT 1
    `;
    const taxonomies = await tx.$queryRaw<
      { definitionId: string; version: string; definitionDigest: string; effectiveFrom: Date }[]
    >`
      SELECT "taxonomyId" AS "definitionId", "version", "definitionDigest", "effectiveFrom"
      FROM "AnalyticsTaxonomyVersion"
      WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
      ORDER BY "effectiveFrom" DESC, "version" DESC
      LIMIT 1
    `;
    const agreements = await tx.$queryRaw<
      { definitionId: string; version: string; definitionDigest: string; effectiveFrom: Date }[]
    >`
      SELECT "agreementId" AS "definitionId", "version", "definitionDigest", "effectiveFrom"
      FROM "AnalyticsAgreementVersion"
      WHERE "companyId" = ${companyId}::uuid AND "status" = 'published'
      ORDER BY "effectiveFrom" DESC, "version" DESC
      LIMIT 1
    `;
    const toPin = (
      row: { definitionId: string; version: string; definitionDigest: string; effectiveFrom: Date } | undefined,
    ): { id: string; version: string; digest: string; effectiveFrom: string } | null =>
      row === undefined
        ? null
        : {
            id: row.definitionId,
            version: row.version,
            digest: row.definitionDigest,
            effectiveFrom: row.effectiveFrom.toISOString(),
          };
    const rubric = toPin(rubrics[0]);
    const taxonomy = toPin(taxonomies[0]);
    const agreement = toPin(agreements[0]);
    const versions: VersionPinRecord[] = [];
    if (rubric !== null) {
      versions.push({ kind: 'rubric', id: rubric.id, version: rubric.version, effectiveFrom: rubric.effectiveFrom, digest: rubric.digest });
    }
    if (taxonomy !== null) {
      versions.push({ kind: 'taxonomy', id: taxonomy.id, version: taxonomy.version, effectiveFrom: taxonomy.effectiveFrom, digest: taxonomy.digest });
    }
    if (agreement !== null) {
      versions.push({ kind: 'agreement', id: agreement.id, version: agreement.version, effectiveFrom: agreement.effectiveFrom, digest: agreement.digest });
    }
    versions.push({
      kind: 'projection',
      id: PROJECTION_ID,
      version: PROJECTION_VERSION,
      effectiveFrom: new Date(0).toISOString(),
    });
    return { rubric, taxonomy, agreement, versions };
  }

  async function backfillComplete(tx: TransactionClient, companyId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<
      { state: string; casesComplete: boolean; messagesComplete: boolean }[]
    >`
      SELECT "state"::text AS "state", "casesComplete", "messagesComplete"
      FROM "AnalyticsBackfillRun"
      WHERE "companyId" = ${companyId}::uuid
      ORDER BY "startedAt" DESC
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.state !== 'completed' || !row.casesComplete || !row.messagesComplete) return false;
    const scan = await readInventoryReconciliation(tx, companyId);
    return !scan.missingCases && !scan.missingProvisionals;
  }

  /**
   * Handling bucket per case, from recorded provenance and nothing else.
   *
   * A row that does not satisfy the provenance contract makes its case `unknown`: authorship that
   * cannot be read is never guessed, and the ticket stays in the denominator as unknown.
   */
  function bucketsByCase(
    rows: readonly ProvenanceFactRow[],
    companyId: string,
  ): Map<string, HandlingBucket> {
    const grouped = new Map<string, { records: TurnProvenance[]; broken: boolean }>();
    for (const row of rows) {
      if (row.caseId === null) continue;
      const entry = grouped.get(row.caseId) ?? { records: [], broken: false };
      const parsed = turnProvenanceSchema.safeParse({
        companyId,
        messageId: row.messageId,
        caseId: row.caseId,
        direction: row.direction,
        authorKind: row.authorKind,
        ...(row.authorActorId === null ? {} : { authorActorId: row.authorActorId }),
        handling: row.handling,
        authenticated: row.authenticated,
        recordedAt: row.recordedAt.toISOString(),
        sourceGeneration: row.sourceGeneration,
      });
      if (parsed.success) entry.records.push(parsed.data);
      else entry.broken = true;
      grouped.set(row.caseId, entry);
    }
    const buckets = new Map<string, HandlingBucket>();
    for (const [caseId, entry] of grouped) {
      buckets.set(caseId, entry.broken ? 'unknown' : handlingBucket(entry.records));
    }
    return buckets;
  }

  async function bucketOfCase(
    tx: TransactionClient,
    companyId: string,
    caseId: string | null,
  ): Promise<HandlingBucket> {
    if (caseId === null) return 'unknown';
    const rows = await tx.$queryRaw<ProvenanceFactRow[]>`
      SELECT "caseId", "messageId", "direction"::text AS "direction",
             "authorKind"::text AS "authorKind", "authorActorId", "handling"::text AS "handling",
             "authenticated", "recordedAt", "sourceGeneration"
      FROM "AnalyticsTurnProvenance"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      ORDER BY "recordedAt", "messageId"
    `;
    return bucketsByCase(rows, companyId).get(caseId) ?? 'unknown';
  }

  /**
   * Re-check a current eligible unit before the console shows it.
   *
   * Everything a unit rests on is re-read here, inside the caller's transaction and under the case
   * lock the coordination writers take: the subject generation the decision was evaluated at, the
   * absence of an undisposed post-resolution hold, the retention of the proof the decision cites, and
   * the fixture ledger's own record of the effect. A unit that fails any of those is withdrawn from
   * the view rather than shown with a caveat, and the decision itself stays in the history.
   */
  async function verifyEligibleUnit(input: {
    readonly tx: TransactionClient;
    readonly companyId: string;
    readonly caseId: string;
    readonly sourceGeneration: number;
    readonly entitlement: Pick<AnalyticsEntitlement, 'currentDecisionId'>;
    readonly asOf?: string;
  }): Promise<UnitVerification> {
    const { tx, companyId, caseId, entitlement } = input;
    const at = input.asOf === undefined ? clock() : new Date(input.asOf);
    const coordination = createCoordinationRepositories({
      tx,
      companyId,
      clock,
      claimLeaseMs: DEFAULT_CLAIM_LEASE_MS,
    });
    const gate = await coordination.cases.lock(companyId, caseId);
    if (gate === null) return { ok: false, detail: 'the case is not visible in this company' };
    const [current] = await tx.$queryRaw<{ decisionId: string | null }[]>`
      SELECT "currentDecisionId" AS "decisionId"
      FROM "AnalyticsEntitlement"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
        AND "state" = 'eligible' AND "unitCount" = 1
      FOR SHARE
    `;
    if (current === undefined || current.decisionId === null || current.decisionId !== entitlement.currentDecisionId) {
      return { ok: false, detail: 'the case has no matching current unit' };
    }
    const [deleted] = await tx.$queryRaw<{ fenced: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM "AnalyticsDeletionFence" f
        JOIN "AnalyticsSubject" s ON s."companyId" = f."companyId" AND s."caseId" = ${caseId}::uuid
        WHERE f."companyId" = ${companyId}::uuid AND (
          f."scope" = 'company' OR
          (f."scope" = 'case' AND f."scopeId" = lower(s."caseId"::text)) OR
          (f."scope" = 'subject' AND f."scopeId" = lower(s."subjectId"::text))
        )
      ) AS "fenced"
    `;
    if (deleted?.fenced !== false) return { ok: false, detail: 'the source has a deletion fence' };
    const unresolved = await coordination.deliveries.listOutstandingForCase(companyId, caseId);
    if (unresolved.length > 0) return { ok: false, detail: 'an outstanding merchant delivery is unresolved' };


    // The generation may have moved between the entitlement read and the lock.
    const generations = await tx.$queryRaw<{ sourceGeneration: number }[]>`
      SELECT "sourceGeneration" FROM "AnalyticsSubject"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
    `;
    const generation = generations[0]?.sourceGeneration;
    if (generation === undefined || generation !== input.sourceGeneration) {
      return { ok: false, detail: 'the input moved after the decision was published' };
    }

    const holds = await tx.$queryRaw<{ holdId: string }[]>`
      SELECT "holdId" FROM "AnalyticsResolutionHold"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid AND "state" = 'open'
      LIMIT 1
    `;
    if (holds.length > 0) {
      return { ok: false, detail: 'a post-resolution customer turn is still undisposed' };
    }

    const decisions = await tx.$queryRaw<
      {
        decisionId: string;
        state: string;
        unitCount: number;
        generation: number;
        authority: unknown;
        evaluatedAt: Date;
      }[]
    >`
      SELECT d."decisionId", d."state"::text AS "state", d."unitCount", d."generation",
             d."authority", d."evaluatedAt"
      FROM "AnalyticsShadowDecision" d
      WHERE d."companyId" = ${companyId}::uuid
        AND d."caseId" = ${caseId}::uuid
        AND d."decisionId" = ${current.decisionId}::uuid
        AND d."asOf" <= ${at}::timestamptz AND d."recordedAt" <= ${at}::timestamptz
    `;
    const decision = decisions[0];
    if (decision === undefined || decision.state !== 'eligible' || decision.unitCount !== 1) {
      return { ok: false, detail: 'the decision the entitlement points at is not a current unit' };
    }

    const authority = decision.authority as
      | {
          dispatchAuthorizationId?: unknown;
          confirmationId?: unknown;
          operationId?: unknown;
          parametersDigest?: unknown;
          operationKey?: unknown;
          reference?: unknown;
        }
      | null;
    if (authority === null || typeof authority !== 'object') {
      return { ok: false, detail: 'the decision cites no dispatch authority' };
    }
    /*
     * The proof the decision itself cites, by the source that holds it: the dispatch that authorised
     * the write, the operation that applied it and the confirmation that bound the parameters. These
     * are read from the decision, not from the QA or Topic results beside it — a unit whose own proof
     * is intact does not depend on a finding that cited the same case for its own reasons.
     */
    const proof: { readonly source: string; readonly sourceId: string }[] = [];
    const addProof = (source: string, value: unknown): void => {
      if (typeof value !== 'string' || value.length === 0) return;
      const key = `${source}:${value.toLowerCase()}`;
      if (proof.some((entry) => `${entry.source}:${entry.sourceId}` === key)) return;
      proof.push({ source, sourceId: value.toLowerCase() });
    };
    addProof('dispatch_authorization', authority.dispatchAuthorizationId);
    addProof('operation', authority.operationId);
    addProof('confirmation', authority.confirmationId);
    if (proof.length !== 3) {
      return { ok: false, detail: 'the decision cites no confirmation or dispatch record' };
    }
    const links = await tx.$queryRaw<
      { source: string; sourceId: string; expiresAt: Date | null; deletedAt: Date | null }[]
    >`
      SELECT l."source", lower(l."sourceId") AS "sourceId", l."expiresAt", l."deletedAt"
      FROM "AnalyticsEvidenceLink" l
      JOIN "AnalyticsSubject" s
        ON s."companyId" = l."companyId" AND s."subjectId" = l."subjectId"
      WHERE l."companyId" = ${companyId}::uuid AND s."caseId" = ${caseId}::uuid
        AND lower(l."sourceId") = ANY(${proof.map((entry) => entry.sourceId)}::text[])
    `;
    const live = new Map<string, boolean>();
    for (const row of links) {
      const key = `${row.source}:${row.sourceId}`;
      const retained = row.deletedAt === null && row.expiresAt !== null && row.expiresAt > at;
      live.set(key, retained && live.get(key) !== false);
    }
    for (const entry of proof) {
      if (live.get(`${entry.source}:${entry.sourceId}`) === true) continue;
      // The maintenance sweep records a new versioned retraction. This read withholds the
      // current unit immediately, including during the interval before that transaction.
      return {
        ok: false,
        detail: 'the proof this unit rests on is no longer retained',
      };
    }

    if (decision.generation !== generation) {
      return { ok: false, detail: 'the decision was evaluated against an older input generation' };
    }

    if (effectProof === undefined) {
      return { ok: false, detail: 'no fixture ledger adapter is bound, so the effect cannot be re-read' };
    }
    const operationKey = typeof authority.operationKey === 'string' ? authority.operationKey : '';
    const reference = typeof authority.reference === 'string' ? authority.reference : '';
    if (operationKey.length === 0 || reference.length === 0) {
      return { ok: false, detail: 'the decision names no operation key and reference to re-read' };
    }
    if (typeof authority.operationId !== 'string' || typeof authority.parametersDigest !== 'string') {
      return { ok: false, detail: 'the decision does not pin the operation parameters' };
    }
    const currentEffect = await effectProof.read({
      tx, companyId, caseId, operationKey, reference,
      operationId: authority.operationId,
      parametersDigest: authority.parametersDigest,
    });
    if (currentEffect !== 'verified') {
      return {
        ok: false,
        detail:
          currentEffect === 'mismatched'
            ? 'the fixture ledger no longer records the effect this unit rests on'
            : 'the fixture ledger could not be read, so the effect is unproved',
      };
    }
    return { ok: true, detail: 'the unit still passes its gates under the case lock' };
  }

  return {
    store,
    enabled,
    clock,
    limits,
    feeProof,
    withCompany,
    withCompanySnapshot,
    readIndependentEffect: async (input) => effectProof !== undefined && await effectProof.read(input) === 'verified',
    verifyEligibleUnit,
    readReadiness,
    readDefinitionPins,
    backfillComplete,
    bucketsByCase,
    bucketOfCase,
    retainerFor,
    detailRetained,
    retainedPointers,
    proposalRetainer,
    subjectOfCase,
    scopeOfCase,
    enqueueComponent,
    staleOutcome,
    mapPersistenceFailure,
  };
}

// ---------------------------------------------------------------------------
// Exported utilities
// ---------------------------------------------------------------------------

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function pageOf(page: OverviewPage): { readonly limit: number; readonly cursor?: string } {
  const limit = clamp(Number.isFinite(page.limit) ? page.limit : DEFAULT_PAGE, 1, MAX_PAGE);
  if (page.cursor === undefined || page.cursor.length === 0) return { limit };
  return { limit, cursor: page.cursor };
}

export function readCursor(cursor: string, kind: 'shadow' | 'proposal'): ListCursor {
  const separator = cursor.lastIndexOf('|');
  if (separator <= 0) throw new TypeError(`the ${kind} cursor is not a (timestamp, id) pair`);
  const at = cursor.slice(0, separator);
  const id = cursor.slice(separator + 1);
  if (Number.isNaN(Date.parse(at)) || id.length === 0) {
    throw new TypeError(`the ${kind} cursor is not a (timestamp, id) pair`);
  }
  return { at, id };
}

/** A bounded review reason; an empty one is refused rather than recorded as silence. */
export function boundedReason(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) throw new TypeError('a review reason is required');
  return trimmed.slice(0, 500);
}

export function randomId(): string {
  return globalThis.crypto.randomUUID();
}

/** The all-zero uuid, used only where a contract needs a value the record never reads. */
export const NIL_UUID = '00000000-0000-4000-8000-000000000000';
