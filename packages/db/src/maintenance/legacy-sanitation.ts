import { randomUUID } from 'node:crypto';

import { Prisma, PrismaClient, type $Enums } from '@prisma/client';
import {
  buildGuardDecision,
  decideLegacyField,
  legacyFieldLogicalRequestId,
  resolveGuardSettings,
  LEGACY_FIELDS,
  type LegacyEntityKind,
  type LegacyFieldKind,
  type ResolvedGuardSettings,
} from '@teekirol/guardrails';
import {
  GUARD_DETECTOR_RELEASE,
  LEGACY_GUARD_RULESET_RELEASES,
  guardSettingsRevisionSchema,
  type GuardDecision,
  type GuardDirection,
  type GuardReasonCode,
  type GuardStage,
} from '@teekirol/shared-types';

/**
 * The resumable sanitation pass over legacy content.
 *
 * One pass is one company and one table. It reads a bounded batch of primary keys past a stored
 * cursor, decides each stored field under the current strict settings, and commits three things
 * together: the rewritten or withheld value, the typed migration-time decision that describes
 * the disposition, and the moved cursor. Nothing else is written, and nothing from a value
 * leaves this module in a return value, a counter or a log line.
 *
 * Two properties matter for a real cut-over:
 *
 * - **Continuation.** The cursor row carries the last primary key whose batch committed and a
 *   compare-and-swap version. Every move is `WHERE "stateVersion" = $expected AND
 *   "leaseOwner" = $owner`, so a second operator, a killed process and a retried batch cannot
 *   both own the same slice: one writer wins and the other reports that it did not.
 * - **Idempotent retry.** A migration-time decision is named by the company, the table, the row
 *   and the field — never by the value — so re-deciding a field after a crash produces the same
 *   identifier and inserts nothing. A rewritten value is judged clean on the next pass, so the
 *   second pass reports it as unchanged rather than sanitizing it again.
 *
 * Three more protect a run against work recorded elsewhere:
 *
 * - **Original-value compare and swap.** Each field is written only when the column still holds
 *   the value this batch read. A concurrent ordinary update therefore wins: the batch rolls back
 *   and the cursor does not move past it, so a later run re-reads the row instead of overwriting
 *   what the application just stored.
 * - **Settings fence.** The revision a batch decides under is re-read inside the batch
 *   transaction, under the same row lock a publication takes. A revision that moved while the
 *   batch was being decided rolls the batch back rather than recording decisions under a
 *   revision that is no longer current.
 * - **Bounded write.** The lease is taken before any row is read, so two writers cannot decide
 *   the same slice from different reads, and a contended or interrupted run releases its lease
 *   and leaves the position it must resume from.
 */

/** The tables a pass may touch, with the primary key it pages by. */
export const LEGACY_ENTITIES: Readonly<
  Record<LegacyEntityKind, { readonly table: string; readonly pk: string }>
> = Object.freeze({
  case_message: { table: 'CaseMessage', pk: 'messageId' },
  service_case: { table: 'ServiceCase', pk: 'caseId' },
  handoff: { table: 'HandoffRecord', pk: 'handoffId' },
  audit_event: { table: 'AuditEventRecord', pk: 'eventId' },
});

/**
 * Rule-set releases written before the guard derived a web projection's request from text.
 *
 * A prior web projection is recognised by facts that need no content: the release that produced
 * it, the stage it was recorded at, and its having been recorded before the cut-over instant the
 * operator names. This build writes a newer release, so the release alone already separates a
 * historical row from one recorded since; the cut-over instant narrows the selection further and
 * is supplied rather than inferred, because guessing the boundary from a clock inside this
 * process could either leave a historical identifier unprojected or alias a new one.
 *
 * Migration-time decisions written by this pass are excluded by actor kind: they are
 * dispositions about stored content rather than decisions a projection took, and their
 * identifiers are content-free by construction.
 */
export const PRIOR_PROJECTION_RELEASES: readonly string[] = [...LEGACY_GUARD_RULESET_RELEASES];

/** The two stages the prior web path recorded, and therefore the two an alias may cover. */
export const PRIOR_PROJECTION_STAGES: readonly GuardStage[] = ['legacy_projection', 'preparation'];

/** The bounded batch a pass may take. A caller cannot ask for an unbounded slice. */
export const MAX_SANITATION_BATCH = 500;

export type SanitationEntity = LegacyEntityKind;

export interface SanitationOptions {
  readonly companyId: string;
  readonly entity: SanitationEntity;
  /** Rows per committed batch. Capped at `MAX_SANITATION_BATCH`. */
  readonly batchSize: number;
  /** Stop after this many batches, so a caller can rehearse an interruption. */
  readonly maxBatches?: number;
  /** Opaque label of the writer holding the lease. Never a name, an address or a host. */
  readonly leaseOwner: string;
  /** How long one batch may hold the lease. */
  readonly leaseSeconds?: number;
  /** Decide and report, but write nothing. */
  readonly dryRun?: boolean;
  /**
   * Exact synthetic proof values that must never be published.
   *
   * They are matched literally and reported only as a blocking class: a stored value that carries
   * one is withheld, and the value itself never enters a decision, a counter or a log line. The
   * caller supplies them in memory; nothing about them is persisted by this module.
   */
  readonly configuredProofs?: readonly string[];
  /** Only act on a database that carries this synthetic-fixture marker. */
  readonly dataset: string;
  readonly now?: () => string;
}

/** Only counters and the pass position. No value, identifier or company is included. */
export interface SanitationProgress {
  readonly entity: SanitationEntity;
  readonly batches: number;
  readonly scanned: number;
  readonly sanitized: number;
  readonly quarantined: number;
  readonly unchanged: number;
  readonly skipped: number;
  readonly done: boolean;
  /**
   * `leased` means another writer holds this company and table. `contended` means this batch
   * found a row the application had changed since the read, and `settings_moved` that the active
   * revision changed while the batch was being decided: both rolled the batch back and left the
   * position to resume from.
   */
  readonly outcome:
    | 'advanced'
    | 'completed'
    | 'leased'
    | 'contended'
    | 'settings_moved'
    | 'already_completed'
    | 'dry_run';
}

export interface SanitationDeps {
  readonly now: () => string;
}

export function createLegacySanitationClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ datasources: { db: { url: databaseUrl } } });
}

/**
 * Refuse to run outside an explicitly marked synthetic fixture dataset.
 *
 * The marker is a row, not an environment variable: a database that has never been written as a
 * fixture cannot be sanitized by this entry point at all, and no application code path inserts
 * the marker.
 */
export async function assertFixtureDataset(client: PrismaClient, dataset: string): Promise<void> {
  const marker = await client.legacySanitationFixture.findUnique({ where: { dataset } });
  if (marker === null) {
    throw new LayerRefusal('fixture_dataset_required');
  }
}

/** A refusal this module raises instead of acting. */
export class LayerRefusal extends Error {
  constructor(
    readonly code:
      | 'fixture_dataset_required'
      | 'lease_held'
      | 'cursor_missing'
      | 'write_conflict'
      | 'settings_moved',
  ) {
    super(code);
    this.name = 'LayerRefusal';
  }
}

function iso(instant: string | Date): string {
  return typeof instant === 'string' ? instant : instant.toISOString();
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1000).toISOString();
}

/** The settings revision in force for a company, or the code default when none is published. */
async function readSettings(
  client: PrismaClient,
  companyId: string,
): Promise<ResolvedGuardSettings> {
  const current = await client.guardSettingsCurrent.findUnique({ where: { companyId } });
  if (current === null) return resolveGuardSettings(null);
  const row = await client.guardSettingsRevisionRecord.findUnique({
    where: { companyId_revision: { companyId, revision: current.revision } },
  });
  if (row === null) throw new LayerRefusal('cursor_missing');
  return resolveGuardSettings(
    guardSettingsRevisionSchema.parse({
      contractVersion: row.contractVersion,
      companyId: row.companyId,
      revision: row.revision,
      publishedAt: iso(row.publishedAt),
      publishedBy: {
        kind: row.publishedByKind as 'operator' | 'system',
        ...(row.publishedByActorId === null ? {} : { actorId: row.publishedByActorId }),
      },
      previousRevision: row.previousRevision,
      limits: row.limits,
      pii: row.pii,
      detectorRelease: row.detectorRelease,
    }),
  );
}

interface CursorState {
  readonly cursor: string | null;
  readonly stateVersion: number;
  readonly completed: boolean;
}

/**
 * Read the pass position, creating it when this is the first pass over the table.
 *
 * A dry run must not leave state behind, so it peeks: an absent position reads as the start of
 * the table and no cursor row is created.
 */
async function readCursor(
  client: PrismaClient,
  companyId: string,
  entity: SanitationEntity,
  create: boolean,
): Promise<CursorState> {
  const existing = await client.legacySanitationCursor.findUnique({
    where: { companyId_entity: { companyId, entity } },
  });
  if (existing !== null) {
    return {
      cursor: existing.cursor,
      stateVersion: existing.stateVersion,
      completed: existing.completedAt !== null,
    };
  }
  if (!create) return { cursor: null, stateVersion: 0, completed: false };
  await client.legacySanitationCursor.create({
    data: { companyId, entity, stateVersion: 1 },
  });
  return { cursor: null, stateVersion: 1, completed: false };
}

/**
 * Take the lease for one company and table.
 *
 * The conditional update is the whole fence: a live lease held by another owner, or a cursor
 * that has already advanced past the version this caller read, both leave the row untouched and
 * the caller reports that it did no work.
 */
async function acquireLease(
  client: PrismaClient,
  options: SanitationOptions,
  state: CursorState,
  now: string,
): Promise<boolean> {
  const leaseUntil = addSeconds(now, options.leaseSeconds ?? 120);
  const claimed = await client.$executeRaw`
    UPDATE "LegacySanitationCursor"
    SET "leaseOwner" = ${options.leaseOwner},
        "leaseExpiresAt" = ${new Date(leaseUntil)},
        "stateVersion" = "stateVersion" + 1,
        "updatedAt" = NOW()
    WHERE "companyId" = ${options.companyId}::uuid
      AND "entity" = ${options.entity}
      AND "stateVersion" = ${state.stateVersion}
      AND "completedAt" IS NULL
      AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < NOW())`;
  return claimed === 1;
}

/**
 * Give the lease back without moving the cursor.
 *
 * A batch that could not commit has made no progress, so the position it read stays the position
 * the next run resumes from. Releasing the lease here is what makes contention a retry rather
 * than a wait for the lease to lapse.
 */
async function releaseLease(
  client: PrismaClient,
  options: SanitationOptions,
  state: CursorState,
): Promise<void> {
  await client.$executeRaw`
    UPDATE "LegacySanitationCursor"
    SET "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "stateVersion" = "stateVersion" + 1,
        "updatedAt" = NOW()
    WHERE "companyId" = ${options.companyId}::uuid
      AND "entity" = ${options.entity}
      AND "stateVersion" = ${state.stateVersion + 1}
      AND "leaseOwner" = ${options.leaseOwner}`;
}

/**
 * Re-read the active settings revision inside the batch transaction, under the company lock a
 * publication takes.
 *
 * The advisory lock is the same one `GuardSettingsStore.fence` and a publication take, so a
 * revision that is being activated concurrently either commits before this batch reads it or
 * waits for this batch to end. The comparison then decides: a revision that already moved rolls
 * the batch back with nothing recorded.
 */
async function fenceSettingsRevision(
  tx: Prisma.TransactionClient,
  companyId: string,
  expected: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}::text, 0))`;
  const rows = await tx.$queryRaw<{ revision: number }[]>`
    SELECT "revision" FROM "GuardSettingsCurrent"
    WHERE "companyId" = ${companyId}::uuid`;
  const current = rows[0]?.revision ?? 0;
  if (current !== expected) throw new LayerRefusal('settings_moved');
}

interface TargetRow {
  readonly id: string;
  readonly caseId: string | null;
  readonly direction: string | null;
  readonly fields: Record<string, unknown>;
}

/** One batch of rows past the cursor, read by primary key. */
async function readBatch(
  client: PrismaClient,
  options: SanitationOptions,
  cursor: string | null,
  limit: number,
): Promise<TargetRow[]> {
  const spec = LEGACY_ENTITIES[options.entity];
  const columns = LEGACY_FIELDS[options.entity];
  const select = [
    `${quoted(spec.pk)}::text AS "id"`,
    '"caseId"::text AS "caseId"',
    options.entity === 'case_message' ? '"direction"::text AS "direction"' : 'NULL::text AS "direction"',
    ...columns.map((column) => `${quoted(column.field)} AS ${quoted(column.field)}`),
  ].join(', ');
  // Two statements rather than one with a nullable cursor: with the predicate always present
  // the planner keeps the primary-key index for every page, not only the first.
  const rows =
    cursor === null
      ? await client.$queryRawUnsafe<Record<string, unknown>[]>(
          `SELECT ${select} FROM ${quoted(spec.table)}
            WHERE "companyId" = $1::uuid
            ORDER BY ${quoted(spec.pk)} ASC
            LIMIT $2`,
          options.companyId,
          limit,
        )
      : await client.$queryRawUnsafe<Record<string, unknown>[]>(
          `SELECT ${select} FROM ${quoted(spec.table)}
            WHERE "companyId" = $1::uuid AND ${quoted(spec.pk)} > $3::uuid
            ORDER BY ${quoted(spec.pk)} ASC
            LIMIT $2`,
          options.companyId,
          limit,
          cursor,
        );
  return rows.map((row) => ({
    id: String(row.id),
    caseId: row.caseId === null || row.caseId === undefined ? null : String(row.caseId),
    direction:
      row.direction === null || row.direction === undefined ? null : String(row.direction),
    fields: Object.fromEntries(columns.map((column) => [column.field, row[column.field] ?? null])),
  }));
}

/**
 * Quote a PostgreSQL identifier that came from this module's own allowlist.
 *
 * Every caller passes a constant from `LEGACY_ENTITIES` or `LEGACY_FIELDS`, so no value from a
 * row, a request or a configuration file can reach an identifier position.
 */
function quoted(identifier: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(identifier)) {
    throw new TypeError('a sanitation identifier must be a plain column or table name');
  }
  return `"${identifier}"`;
}

interface FieldDisposition {
  readonly field: string;
  readonly kind: LegacyFieldKind;
  /** `absent` means the column held no value, so there is nothing to decide or count. */
  readonly action: 'keep' | 'sanitize' | 'quarantine' | 'absent';
  readonly value: unknown;
  readonly decision: GuardDecision;
  readonly reason: GuardReasonCode;
}

/** Decide every field of one row under the current settings. */
function decideRow(
  options: SanitationOptions,
  row: TargetRow,
  settings: ResolvedGuardSettings,
  now: string,
): FieldDisposition[] {
  const direction: GuardDirection =
    row.direction === 'inbound' || row.direction === 'outbound' ? row.direction : 'outbound';
  return LEGACY_FIELDS[options.entity].map((column) => {
    const value = row.fields[column.field];
    const decided = decideLegacyField({
      settings,
      direction,
      kind: column.kind,
      value: value ?? (column.kind === 'structured' ? null : ''),
      ...(options.configuredProofs === undefined
        ? {}
        : { configuredProofs: options.configuredProofs }),
    });
    // A value that is absent stays absent: nothing is invented for it and nothing is counted.
    const action =
      value === null || value === undefined ? ('absent' as const) : decided.disposition;
    const decision = buildGuardDecision({
      companyId: options.companyId,
      logicalRequestId: legacyFieldLogicalRequestId(
        options.companyId,
        options.entity,
        row.id,
        column.field,
      ),
      evaluationSequence: 1,
      stage: 'legacy_projection',
      direction,
      actor: { kind: 'system' },
      ...(row.caseId === null ? {} : { caseId: row.caseId }),
      ...(options.entity === 'case_message' ? { messageId: row.id } : {}),
      settingsRevision: settings.revision,
      detectorRelease: GUARD_DETECTOR_RELEASE,
      outcome: decided.outcome,
      winningRule: decided.winningRule,
      reasonCodes: decided.reasonCodes,
      checkedRules: decided.checkedRules,
      matchCounts: decided.matchCounts.map((count) => ({ ...count })),
      ...(decided.ruleUnit === undefined ? {} : { ruleUnit: decided.ruleUnit }),
      occurredAt: now,
    });
    return {
      field: column.field,
      kind: column.kind,
      action,
      value: decided.value,
      decision,
      reason: decided.winningRule,
    };
  });
}

/**
 * Whether this field's disposition withholds the value from the ordinary read.
 *
 * A rewritten value can be published once it is sanitized. An append-only audit row cannot be
 * rewritten, so a detail that needed any change is withheld from the read projection instead of
 * being served in its original form — which is the bounded safe result for a historic record.
 */
function withholding(
  entity: SanitationEntity,
  field: { readonly action: 'keep' | 'sanitize' | 'quarantine' | 'absent' },
): boolean {
  if (field.action === 'quarantine') return true;
  return entity === 'audit_event' && field.action === 'sanitize';
}

/**
 * Run one pass, one batch at a time, until the table is finished or `maxBatches` is reached.
 *
 * Every batch is its own transaction: the field updates, the decision rows, the quarantine rows
 * and the cursor move commit together, so an interrupted run leaves a consistent position rather
 * than a half-rewritten row. The next call resumes from the committed cursor.
 *
 * The lease is taken before the batch reads anything, so no second writer can decide the same
 * slice from a different read. A batch that cannot commit — a field changed by the application, a
 * settings revision that moved — rolls back, releases the lease and reports `contended`; the
 * cursor still names the row before the conflict, so the same rows are decided again on the next
 * run.
 */
export async function runSanitation(
  client: PrismaClient,
  options: SanitationOptions,
): Promise<SanitationProgress> {
  const deps: SanitationDeps = { now: options.now ?? (() => new Date().toISOString()) };
  await assertFixtureDataset(client, options.dataset);
  const limit = Math.min(Math.max(options.batchSize, 1), MAX_SANITATION_BATCH);
  const dryRun = options.dryRun === true;

  const counters = {
    batches: 0,
    scanned: 0,
    sanitized: 0,
    quarantined: 0,
    unchanged: 0,
    skipped: 0,
  };

  for (let batch = 0; batch < (options.maxBatches ?? Number.MAX_SAFE_INTEGER); batch += 1) {
    // A dry run reads the position without creating one: deciding and counting must leave no
    // cursor row, no lease and no marker behind.
    const state = await readCursor(client, options.companyId, options.entity, !dryRun);
    if (state.completed) {
      return { ...counters, entity: options.entity, done: true, outcome: 'already_completed' };
    }

    const now = deps.now();
    if (!dryRun && !(await acquireLease(client, options, state, now))) {
      return {
        ...counters,
        entity: options.entity,
        done: false,
        outcome: 'leased',
      };
    }

    let committed = false;
    try {
      const settings = await readSettings(client, options.companyId);
      const rows = await readBatch(client, options, state.cursor, limit);
      const dispositions = rows.map((row) => ({
        row,
        fields: decideRow(options, row, settings, now),
      }));

      // Counters are accumulated per batch and added only once the batch has committed, so a
      // rolled-back or refused batch reports no progress it did not make.
      const delta = { scanned: 0, sanitized: 0, quarantined: 0, unchanged: 0, skipped: 0 };
      for (const { fields } of dispositions) {
        delta.scanned += 1;
        for (const field of fields) {
          if (field.action === 'absent') continue;
          if (field.action === 'keep') delta.unchanged += 1;
          else if (withholding(options.entity, field)) delta.quarantined += 1;
          else delta.sanitized += 1;
        }
      }

      if (dryRun) {
        return {
          ...counters,
          ...delta,
          batches: counters.batches + 1,
          entity: options.entity,
          done: rows.length < limit,
          outcome: 'dry_run',
        };
      }

      let nextCursor = state.cursor;
      await client.$transaction(async (tx) => {
        // The revision the decisions were made under must still be the current one when they
        // commit, or the batch records dispositions under a revision the tenant has replaced.
        await fenceSettingsRevision(tx, options.companyId, settings.revision);

        for (const { row, fields } of dispositions) {
          for (const field of fields) {
            if (field.action === 'keep' || field.action === 'absent') continue;
            const inserted = await tx.guardDecisionRecord.createMany({
              data: [decisionRow(field.decision)],
              skipDuplicates: true,
            });
            if (inserted.count === 0) {
              // The identical decision is already recorded: a retried batch, not a new
              // disposition. Nothing is appended twice, and the write below compares against
              // the value this batch read, so it changes nothing either.
              delta.skipped += 1;
            }
            if (withholding(options.entity, field)) {
              await tx.legacyContentQuarantine.createMany({
                data: [
                  {
                    companyId: options.companyId,
                    entity: options.entity,
                    targetId: row.id,
                    field: field.field,
                    reason: field.reason as $Enums.GuardReasonCode,
                    settingsRevision: field.decision.settingsRevision,
                    decisionId: field.decision.decisionId,
                    quarantinedAt: new Date(field.decision.occurredAt),
                  },
                ],
                skipDuplicates: true,
              });
            }
            // A legacy audit row is never rewritten: its details are withheld from the ordinary
            // read projection instead, which keeps the append-only history intact.
            if (options.entity !== 'audit_event') {
              await writeField(tx, options, row, field);
            }
          }
          nextCursor = row.id;
        }

        const moved = await tx.legacySanitationCursor.updateMany({
          where: {
            companyId: options.companyId,
            entity: options.entity,
            stateVersion: state.stateVersion + 1,
            leaseOwner: options.leaseOwner,
          },
          data: {
            cursor: nextCursor,
            stateVersion: { increment: 1 },
            leaseOwner: null,
            leaseExpiresAt: null,
            batches: { increment: 1 },
            scanned: { increment: delta.scanned },
            sanitized: { increment: delta.sanitized },
            quarantined: { increment: delta.quarantined },
            unchanged: { increment: delta.unchanged },
            skipped: { increment: delta.skipped },
            ...(rows.length < limit ? { completedAt: new Date(now) } : {}),
          },
        });
        if (moved.count !== 1) {
          // The lease was taken over or the cursor moved: roll the whole batch back rather than
          // commit work against a position someone else now owns.
          throw new LayerRefusal('lease_held');
        }
      });
      committed = true;

      counters.batches += 1;
      counters.scanned += delta.scanned;
      counters.sanitized += delta.sanitized;
      counters.quarantined += delta.quarantined;
      counters.unchanged += delta.unchanged;
      counters.skipped += delta.skipped;
      if (rows.length < limit) {
        return { ...counters, entity: options.entity, done: true, outcome: 'completed' };
      }
    } catch (error) {
      // A rolled-back batch has made no progress. The lease is handed back so the next run can
      // take the same slice immediately, and the cursor still names the last committed row.
      await releaseLease(client, options, state);
      if (error instanceof LayerRefusal) {
        return {
          ...counters,
          entity: options.entity,
          done: false,
          outcome: error.code === 'settings_moved' ? 'settings_moved' : 'contended',
        };
      }
      throw error;
    }
    if (!committed) break;
  }

  return { ...counters, entity: options.entity, done: false, outcome: 'advanced' };
}


/** The stored document for one migration-time decision. */
function decisionRow(decision: GuardDecision) {
  return {
    decisionId: decision.decisionId,
    companyId: decision.companyId,
    logicalRequestId: decision.logicalRequestId,
    evaluationSequence: decision.evaluationSequence,
    stage: decision.stage,
    direction: decision.direction ?? null,
    action: null,
    channel: decision.channel ?? null,
    actorKind: decision.actor.kind,
    actorId: decision.actor.actorId ?? null,
    caseId: decision.caseId ?? null,
    messageId: decision.messageId ?? null,
    proposalId: null,
    operationId: null,
    previousDecisionId: decision.previousDecisionId ?? null,
    settingsRevision: decision.settingsRevision,
    rulesetRelease: decision.rulesetRelease,
    detectorRelease: decision.detectorRelease ?? null,
    businessDecisionId: decision.businessDecisionId ?? null,
    outcome: decision.outcome,
    winningRule: decision.winningRule ?? null,
    reasonCodes: [...decision.reasonCodes],
    checkedRules: [...decision.checkedRules],
    matchCounts: decision.matchCounts.map((count) => ({ ...count })),
    ruleUnit: decision.ruleUnit === undefined ? Prisma.DbNull : (decision.ruleUnit as never),
    occurredAt: new Date(decision.occurredAt),
  };
}

/**
 * Persist one disposition, but only over the value this batch read.
 *
 * The condition is the compare-and-swap: `IS NOT DISTINCT FROM` the original stored value means a
 * row the application has updated since the batch read it is left alone. The update then matches
 * nothing, which is reported as contention and rolls the batch back, so the next run decides the
 * row again from what the application actually stored instead of overwriting it.
 */
async function writeField(
  tx: Prisma.TransactionClient,
  options: SanitationOptions,
  row: TargetRow,
  field: FieldDisposition,
): Promise<void> {
  const spec = LEGACY_ENTITIES[options.entity];
  const column = quoted(field.field);
  const value =
    field.kind === 'structured' ? JSON.stringify(field.value) : String(field.value ?? '');
  const original = row.fields[field.field];
  const cast = field.kind === 'structured' ? '::jsonb' : '::text';
  const originalValue =
    field.kind === 'structured'
      ? original === null || original === undefined
        ? null
        : JSON.stringify(original)
      : ((original ?? null) as string | null);
  const updated = await tx.$executeRawUnsafe(
    `UPDATE ${quoted(spec.table)} SET ${column} = $1${cast}
      WHERE "companyId" = $2::uuid AND ${quoted(spec.pk)} = $3::uuid
        AND ${column} IS NOT DISTINCT FROM $4${cast}
        AND ${column} IS DISTINCT FROM $1${cast}`,
    value,
    options.companyId,
    row.id,
    originalValue,
  );
  if (updated === 0) {
    // Either the stored value already equals the disposition — a retried batch — or it changed
    // underneath this batch. The second case must not be written over, so it is reported and the
    // transaction rolls back; the cursor keeps the position so the row is decided again.
    const current = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT ${column} AS "value" FROM ${quoted(spec.table)}
        WHERE "companyId" = $1::uuid AND ${quoted(spec.pk)} = $2::uuid`,
      options.companyId,
      row.id,
    );
    const stored = current[0]?.value ?? null;
    const unchanged =
      field.kind === 'structured'
        ? JSON.stringify(stored) === JSON.stringify(field.value)
        : (stored ?? '') === String(field.value ?? '');
    if (unchanged) return;
    throw new LayerRefusal('write_conflict');
  }
}

/**
 * Write the stable outward aliases for a company's prior web projection identifiers.
 *
 * Both stages the prior web path recorded are covered: the re-check of stored content
 * (`legacy_projection`) and the reply-field preparation check (`preparation`). Both identifier
 * spaces are mapped: the logical request and the decision. Every public value is generated
 * independently of the stored one and is inserted once, so the mapping is stable across runs,
 * `previousDecisionId` references resolve to the same public decision, and a pagination cursor
 * built from a public decision id can be translated back.
 *
 * Selection is by the ruleset release written before this build: no current writer emits it, so a
 * repeated run cannot reach a decision recorded since, and a row that is missing a mapping is
 * reported rather than guessed at. A dry run counts what it would map and writes nothing.
 */
export async function projectLegacyIdentifiers(
  client: PrismaClient,
  options: {
    readonly companyId: string;
    readonly dataset: string;
    /** The instant guard-aware readers and writers were deployed for this company. */
    readonly before: string;
    /** Count the identifiers a real run would map, and write nothing. */
    readonly dryRun?: boolean;
    readonly now?: () => string;
  },
): Promise<{ readonly mapped: number; readonly existing: number; readonly applied: boolean }> {
  await assertFixtureDataset(client, options.dataset);
  const now = new Date(options.now?.() ?? new Date().toISOString());
  const rows = await client.guardDecisionRecord.findMany({
    where: {
      companyId: options.companyId,
      stage: { in: [...PRIOR_PROJECTION_STAGES] },
      rulesetRelease: { in: [...PRIOR_PROJECTION_RELEASES] },
      occurredAt: { lt: new Date(options.before) },
      actorKind: { not: 'system' },
    },
    select: { decisionId: true, logicalRequestId: true },
  });

  const entries = [
    ...new Map(
      rows.flatMap((row) => [
        { kind: 'decision', storedId: row.decisionId },
        { kind: 'logical_request', storedId: row.logicalRequestId },
      ]).map((entry) => [`${entry.kind}:${entry.storedId}`, entry] as const),
    ).values(),
  ];
  const existingRows = await client.legacyIdAlias.findMany({
    where: {
      companyId: options.companyId,
      storedId: { in: entries.map((entry) => entry.storedId) },
    },
    select: { kind: true, storedId: true },
  });
  const existingKeys = new Set(existingRows.map((row) => `${row.kind}:${row.storedId}`));
  const missing = entries.filter((entry) => !existingKeys.has(`${entry.kind}:${entry.storedId}`));

  if (options.dryRun === true) {
    return { mapped: missing.length, existing: existingKeys.size, applied: false };
  }

  let mapped = 0;
  for (const entry of missing) {
    const inserted = await client.legacyIdAlias.createMany({
      data: [
        {
          companyId: options.companyId,
          kind: entry.kind,
          storedId: entry.storedId,
          publicId: randomUUID(),
          mappingVersion: 'alias.v1',
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 1) mapped += 1;
  }
  return { mapped, existing: existingKeys.size, applied: true };
}
