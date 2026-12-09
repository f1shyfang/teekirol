/**
 * Platform guard store.
 *
 * Every method runs inside the caller's company-scoped transaction and compares the
 * company on its input with the transaction's company, so a cross-tenant guard row cannot
 * be written or read. The rule logic lives in `@teekirol/guardrails`; this module only
 * records exact documents and reports duplicate equality, conflicting reuse and conditional
 * claims.
 *
 * The decision ledger and the settings history are append-only at the database level. A
 * successful insert of this module is never by itself an authorization: the composition
 * writes the decision and the sanitized effect in one transaction.
 */
import { createHash } from 'node:crypto';

import { Prisma } from '@prisma/client';
import type {
  GuardDecisionRecord,
  GuardInboxCheckpoint,
  GuardOutboxIntent,
  GuardQuoteBinding as GuardQuoteBindingRow,
  GuardSettingsRevisionRecord,
} from '@prisma/client';
import type {
  GuardDecisionPage,
  GuardDecisionQuery,
  GuardInboxCheckpointInput,
  GuardIntentRecord,
  GuardIntakeRecord,
  GuardOutboxIntentInput,
  GuardOutboxQuery,
  GuardScope,
} from '@teekirol/guardrails';
import {
  GUARD_RULESET_RELEASE,
  guardDecisionSchema,
  guardInboundDeliveryFactsSchema,
  guardOutboxFieldsSchema,
  guardQuoteBindingSchema,
  guardSanitizedFieldsSchema,
  guardSettingsRevisionSchema,
  guardSlotSchema,
  type GuardDecision,
  type GuardInboundDeliveryFacts,
  type GuardOutboxFields,
  type GuardQuoteBinding,
  type GuardSanitizedFields,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import { actionKindFromDb, actionKindToDb, parseContract, toDate, toIso } from '../contract.js';
import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation } from '../errors.js';
import { jsonInput } from '../serialize.js';

/**
 * A stable UUID for the decision that records one settings publication.
 *
 * It is derived from the company and revision, so a replayed publication names the same logical
 * event and a second row cannot be appended for the same revision, while a different company or
 * revision is a different decision.
 */
function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function publicationDecisionId(companyId: string, revision: number): string {
  return stableUuid(`guard-settings-publication:${companyId}:${revision}`);
}

function publicationRequestId(companyId: string, revision: number): string {
  return stableUuid(`guard-settings-request:${companyId}:${revision}`);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function parseFields(value: unknown): GuardSanitizedFields {
  return parseContract(guardSanitizedFieldsSchema, value, 'guard sanitized fields');
}

/**
 * The restricted outbox document of one send intent.
 *
 * It is the sanitized projection plus, when the transport needs it, the exact provider route the
 * effect is dispatched with. The document is validated strictly in both directions — a route the
 * contract does not define, a route outside its bounds or an unknown member is a contract
 * violation rather than a value a claim would later dispatch — and the route stays in this
 * restricted column rather than in the admitted content a projection or an audit reader sees.
 */
function parseOutboxFields(value: unknown): GuardOutboxFields {
  return parseContract(guardOutboxFieldsSchema, value, 'guard outbox fields');
}

/**
 * The restricted delivery facts of one checkpoint.
 *
 * The document is routing metadata, not customer content: it is validated strictly on the way
 * in and out so a writer that bypasses the guard cannot leave an unbounded value in a column
 * that is read when a retry resumes a delivery.
 */
function parseDeliveryFacts(value: unknown): GuardInboundDeliveryFacts {
  return parseContract(guardInboundDeliveryFactsSchema, value, 'guard inbound delivery facts');
}

function equalJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function toSettingsRevision(row: GuardSettingsRevisionRecord): GuardSettingsRevision {
  return parseContract(
    guardSettingsRevisionSchema,
    {
      contractVersion: row.contractVersion,
      companyId: row.companyId,
      revision: row.revision,
      publishedAt: toIso(row.publishedAt),
      publishedBy: {
        kind: row.publishedByKind,
        ...(row.publishedByActorId === null ? {} : { actorId: row.publishedByActorId }),
      },
      previousRevision: row.previousRevision,
      limits: row.limits,
      pii: row.pii,
      detectorRelease: row.detectorRelease,
    },
    'guard settings revision',
  );
}

function toDecision(row: GuardDecisionRecord): GuardDecision {
  return parseContract(
    guardDecisionSchema,
    {
      contractVersion: '1.0',
      schemaVersion: 1,
      decisionId: row.decisionId,
      companyId: row.companyId,
      logicalRequestId: row.logicalRequestId,
      evaluationSequence: row.evaluationSequence,
      stage: row.stage,
      ...(row.direction === null ? {} : { direction: row.direction }),
      ...(row.action === null ? {} : { action: actionKindFromDb(row.action) }),
      ...(row.channel === null ? {} : { channel: row.channel }),
      actor: {
        kind: row.actorKind,
        ...(row.actorId === null ? {} : { actorId: row.actorId }),
      },
      ...(row.caseId === null ? {} : { caseId: row.caseId }),
      ...(row.messageId === null ? {} : { messageId: row.messageId }),
      ...(row.proposalId === null ? {} : { proposalId: row.proposalId }),
      ...(row.operationId === null ? {} : { operationId: row.operationId }),
      ...(row.previousDecisionId === null ? {} : { previousDecisionId: row.previousDecisionId }),
      settingsRevision: row.settingsRevision,
      rulesetRelease: row.rulesetRelease,
      ...(row.detectorRelease === null ? {} : { detectorRelease: row.detectorRelease }),
      ...(row.businessDecisionId === null ? {} : { businessDecisionId: row.businessDecisionId }),
      outcome: row.outcome,
      ...(row.winningRule === null ? {} : { winningRule: row.winningRule }),
      reasonCodes: row.reasonCodes,
      checkedRules: row.checkedRules,
      matchCounts: row.matchCounts,
      ...(row.ruleUnit === null ? {} : { ruleUnit: row.ruleUnit }),
      occurredAt: toIso(row.occurredAt),
    },
    'guard decision',
  );
}

/** The stored checkpoint document, without its intake life cycle. */
function toCheckpointDocument(row: GuardInboxCheckpoint): GuardInboxCheckpointInput {
  return {
    checkpointId: row.checkpointId,
    companyId: row.companyId,
    logicalRequestId: row.logicalRequestId,
    channel: row.channel,
    deliveryRef: row.deliveryRef,
    ...(row.messageId === null ? {} : { messageId: row.messageId }),
    settingsRevision: row.settingsRevision,
    decisionId: row.decisionId,
    fields: parseFields(row.fields),
    bindingDigest: row.bindingDigest,
    ...(row.deliveryFacts === null ? {} : { deliveryFacts: parseDeliveryFacts(row.deliveryFacts) }),
    createdAt: toIso(row.createdAt),
  };
}

function toCheckpoint(row: GuardInboxCheckpoint): GuardIntakeRecord {
  return {
    ...toCheckpointDocument(row),
    status: row.intakeStatus,
    ...(row.completedAt === null ? {} : { completedAt: toIso(row.completedAt) }),
    ...(row.completionToken === null ? {} : { completionToken: row.completionToken }),
  };
}

function toIntent(row: GuardOutboxIntent): GuardIntentRecord {
  return {
    intentId: row.intentId,
    companyId: row.companyId,
    logicalRequestId: row.logicalRequestId,
    channel: row.channel,
    recipient: { channel: row.recipientChannel, address: row.recipientAddress },
    settingsRevision: row.settingsRevision,
    decisionId: row.decisionId,
    fields: parseOutboxFields(row.fields),
    bindingDigest: row.bindingDigest,
    createdAt: toIso(row.createdAt),
    status: row.status,
    ...(row.claimToken === null ? {} : { claimToken: row.claimToken }),
    ...(row.claimedAt === null ? {} : { claimedAt: toIso(row.claimedAt) }),
    ...(row.claimExpiresAt === null ? {} : { claimExpiresAt: toIso(row.claimExpiresAt) }),
  };
}

function toQuoteBinding(row: GuardQuoteBindingRow): GuardQuoteBinding {
  return parseContract(
    guardQuoteBindingSchema,
    {
      companyId: row.companyId,
      proposalId: row.proposalId,
      parametersDigest: row.parametersDigest,
      bookingId: row.bookingId,
      quoteId: row.quoteId,
      ...(row.serviceId === null ? {} : { serviceId: row.serviceId }),
      fromSlot: parseContract(guardSlotSchema, row.fromSlot, 'guard quote from slot'),
      toSlot: parseContract(guardSlotSchema, row.toSlot, 'guard quote to slot'),
      feeMinor: row.feeMinor,
      currency: row.currency,
      bookingRevision: row.bookingRevision,
      availabilityRevision: row.availabilityRevision,
      issuedAt: toIso(row.issuedAt),
      expiresAt: toIso(row.expiresAt),
      recordedAt: toIso(row.recordedAt),
    },
    'guard quote binding',
  );
}

function cursorParts(cursor: string): { occurredAt: string; decisionId: string } | null {
  const separator = cursor.lastIndexOf('~');
  if (separator < 0) return null;
  return { occurredAt: cursor.slice(0, separator), decisionId: cursor.slice(separator + 1) };
}

export function createGuardRepository(context: RepositoryContext): GuardScope {
  const { tx, companyId } = context;

  async function currentRevision(): Promise<number | null> {
    const row = await tx.guardSettingsCurrent.findUnique({ where: { companyId } });
    return row === null ? null : row.revision;
  }

  const settings: GuardScope['settings'] = {
    async readActive(callCompanyId) {
      assertCompany(context, callCompanyId);
      const revision = await currentRevision();
      if (revision === null) return null;
      const row = await tx.guardSettingsRevisionRecord.findUnique({
        where: { companyId_revision: { companyId, revision } },
      });
      if (row === null) {
        throw contractViolation('the active guard settings revision is missing', { revision });
      }
      return toSettingsRevision(row);
    },

    async fence(callCompanyId) {
      assertCompany(context, callCompanyId);
      // The same per-company lock `publish` takes, so an authority read inside this
      // transaction cannot be overtaken by a revision committed concurrently: the publisher
      // either ran before the read or waits for this transaction to end.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}::text, 0))`;
    },

    async readRevision(callCompanyId, revision) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardSettingsRevisionRecord.findUnique({
        where: { companyId_revision: { companyId, revision } },
      });
      return row === null ? null : toSettingsRevision(row);
    },

    async listRevisions(callCompanyId, limit = 50) {
      assertCompany(context, callCompanyId);
      const rows = await tx.guardSettingsRevisionRecord.findMany({
        where: { companyId },
        orderBy: [{ revision: 'desc' }],
        take: Math.min(Math.max(limit, 1), 200),
      });
      return rows.map(toSettingsRevision);
    },

    async publish(input) {
      const revision = parseContract(guardSettingsRevisionSchema, input.revision, 'guard settings revision');
      assertCompany(context, revision.companyId);

      // Serialize publication for this company inside the transaction. Without this lock two
      // concurrent first publications both observe "no active revision"; the loser would meet
      // a unique violation, which aborts the PostgreSQL transaction so every later statement
      // fails — including the read that reports the current revision.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}::text, 0))`;

      const current = await currentRevision();

      const existing = await tx.guardSettingsRevisionRecord.findUnique({
        where: { companyId_revision: { companyId, revision: revision.revision } },
      });
      if (existing !== null) {
        return equalJson(toSettingsRevision(existing), revision)
          ? { kind: 'duplicate', revision }
          : { kind: 'conflict', currentRevision: current };
      }
      if (revision.previousRevision !== input.expectedRevision) {
        return { kind: 'conflict', currentRevision: current };
      }
      if (current !== input.expectedRevision) return { kind: 'conflict', currentRevision: current };
      if (revision.revision !== (current ?? 0) + 1) {
        return { kind: 'conflict', currentRevision: current };
      }

      // Move the active pointer with a compare-and-swap first. A loser writes nothing, and
      // `ON CONFLICT DO NOTHING` reports the loss without aborting the transaction.
      if (current === null) {
        const inserted = await tx.$executeRaw`
          INSERT INTO "GuardSettingsCurrent" ("companyId", "revision", "updatedAt")
          VALUES (${companyId}::uuid, ${revision.revision}, NOW())
          ON CONFLICT ("companyId") DO NOTHING`;
        if (inserted === 0) return { kind: 'conflict', currentRevision: await currentRevision() };
      } else {
        const moved = await tx.guardSettingsCurrent.updateMany({
          where: { companyId, revision: current },
          data: { revision: revision.revision },
        });
        if (moved.count === 0) return { kind: 'conflict', currentRevision: await currentRevision() };
      }

      // The revision keeps database time: `publishedAt` is the instant the row was written,
      // not a timestamp chosen by the caller or by this process's clock.
      //
      // The JSON columns are bound as JSON *text* and cast in SQL. A raw query binds a JS array
      // as a PostgreSQL array, so `pii` (a list of rules) would arrive as `jsonb[]` and the
      // `::jsonb` cast would fail with 42846. `JSON.stringify` puts the document on the wire as
      // one text parameter, which the cast then validates as JSON.
      const stored = await tx.$queryRaw<GuardSettingsRevisionRecord[]>`
        INSERT INTO "GuardSettingsRevisionRecord" (
          "companyId", "revision", "contractVersion", "publishedAt", "publishedByKind",
          "publishedByActorId", "previousRevision", "limits", "pii", "detectorRelease",
          "rulesetRelease"
        )
        VALUES (
          ${companyId}::uuid, ${revision.revision}, ${revision.contractVersion}, NOW(),
          ${revision.publishedBy.kind}, ${revision.publishedBy.actorId ?? null}::uuid,
          ${revision.previousRevision}, ${JSON.stringify(revision.limits)}::jsonb,
          ${JSON.stringify(revision.pii)}::jsonb, ${revision.detectorRelease}, ${GUARD_RULESET_RELEASE}
        )
        ON CONFLICT ("companyId", "revision") DO NOTHING
        RETURNING *`;
      const row = stored[0];
      if (row === undefined) {
        // The pointer moved but this revision already existed: abort so the pointer move rolls
        // back rather than leaving an active revision that was never written.
        throw conflict('the guard settings revision was recorded concurrently', {
          revision: revision.revision,
        });
      }
      // The publication is attributed in the same transaction as the winning compare-and-swap,
      // so a revision cannot exist without the record of who activated it. The instant is the
      // row's own database timestamp, not this process's clock.
      await tx.$executeRaw`
        INSERT INTO "GuardDecisionRecord" (
          "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
          "direction", "action", "channel", "actorKind", "actorId", "caseId", "messageId",
          "proposalId", "operationId", "previousDecisionId", "settingsRevision",
          "rulesetRelease", "detectorRelease", "businessDecisionId", "outcome", "winningRule",
          "reasonCodes", "checkedRules", "matchCounts", "ruleUnit", "occurredAt"
        )
        VALUES (
          ${publicationDecisionId(companyId, revision.revision)}::uuid, ${companyId}::uuid,
          ${publicationRequestId(companyId, revision.revision)}::uuid, 1, 'preparation',
          NULL, NULL, NULL, 'operator', ${revision.publishedBy.actorId ?? null}::uuid,
          NULL, NULL, NULL, NULL, NULL, ${revision.revision}, ${GUARD_RULESET_RELEASE},
          ${revision.detectorRelease}, NULL, 'allow', 'allowed',
          ARRAY['allowed']::"GuardReasonCode"[], ARRAY['allowed']::"GuardReasonCode"[],
          '[]'::jsonb, NULL, ${row.publishedAt}
        )
        ON CONFLICT ("companyId", "decisionId") DO NOTHING`;
      return { kind: 'published', revision: toSettingsRevision(row) };
    },
  };

  const decisions: GuardScope['decisions'] = {
    async append(input) {
      const decision = parseContract(guardDecisionSchema, input, 'guard decision');
      assertCompany(context, decision.companyId);

      const byDecisionId = await tx.guardDecisionRecord.findUnique({
        where: { companyId_decisionId: { companyId, decisionId: decision.decisionId } },
      });
      if (byDecisionId !== null) {
        return equalJson(toDecision(byDecisionId), decision)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing: toDecision(byDecisionId) };
      }

      const bySequence = await tx.guardDecisionRecord.findUnique({
        where: {
          companyId_logicalRequestId_stage_evaluationSequence: {
            companyId,
            logicalRequestId: decision.logicalRequestId,
            stage: decision.stage,
            evaluationSequence: decision.evaluationSequence,
          },
        },
      });
      if (bySequence !== null) {
        // Equality is the recorded facts, never the derived identifier alone.
        return equalJson(toDecision(bySequence), decision)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing: toDecision(bySequence) };
      }

      try {
        await tx.guardDecisionRecord.create({
          data: {
            decisionId: decision.decisionId,
            companyId,
            logicalRequestId: decision.logicalRequestId,
            evaluationSequence: decision.evaluationSequence,
            stage: decision.stage,
            direction: decision.direction ?? null,
            action: decision.action === undefined ? null : actionKindToDb(decision.action),
            channel: decision.channel ?? null,
            actorKind: decision.actor.kind,
            actorId: decision.actor.actorId ?? null,
            caseId: decision.caseId ?? null,
            messageId: decision.messageId ?? null,
            proposalId: decision.proposalId ?? null,
            operationId: decision.operationId ?? null,
            previousDecisionId: decision.previousDecisionId ?? null,
            settingsRevision: decision.settingsRevision,
            rulesetRelease: decision.rulesetRelease,
            detectorRelease: decision.detectorRelease ?? null,
            businessDecisionId: decision.businessDecisionId ?? null,
            outcome: decision.outcome,
            winningRule: decision.winningRule ?? null,
            reasonCodes: [...decision.reasonCodes],
            checkedRules: [...decision.checkedRules],
            matchCounts: jsonInput(decision.matchCounts),
            // SQL NULL, not JSON `null`: a nullable Json column written with Prisma's
            // `JsonNull` stores the four-byte JSON literal, which the typed audit check
            // refuses (it is not an object with the required keys).
            ruleUnit:
              decision.ruleUnit === undefined || decision.ruleUnit === null
                ? Prisma.DbNull
                : jsonInput(decision.ruleUnit),
            occurredAt: toDate(decision.occurredAt),
          },
        });
        return { kind: 'appended' };
      } catch (error) {
        if (isUniqueViolation(error)) {
          const existing = await tx.guardDecisionRecord.findUnique({
            where: {
              companyId_logicalRequestId_stage_evaluationSequence: {
                companyId,
                logicalRequestId: decision.logicalRequestId,
                stage: decision.stage,
                evaluationSequence: decision.evaluationSequence,
              },
            },
          });
          if (existing !== null) {
            return equalJson(toDecision(existing), decision)
              ? { kind: 'duplicate' }
              : { kind: 'conflict', existing: toDecision(existing) };
          }
        }
        throw error;
      }
    },

    async find(callCompanyId, logicalRequestId, stage, evaluationSequence) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardDecisionRecord.findUnique({
        where: {
          companyId_logicalRequestId_stage_evaluationSequence: {
            companyId,
            logicalRequestId,
            stage,
            evaluationSequence,
          },
        },
      });
      return row === null ? null : toDecision(row);
    },

    async findById(callCompanyId, decisionId) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardDecisionRecord.findUnique({
        where: { companyId_decisionId: { companyId, decisionId } },
      });
      return row === null ? null : toDecision(row);
    },

    async latest(callCompanyId, logicalRequestId, stage) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardDecisionRecord.findFirst({
        where: { companyId, logicalRequestId, stage },
        orderBy: [{ evaluationSequence: 'desc' }],
      });
      return row === null ? null : toDecision(row);
    },

    async list(callCompanyId, query: GuardDecisionQuery = {}): Promise<GuardDecisionPage> {
      assertCompany(context, callCompanyId);
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
      const cursor = query.cursor === undefined ? null : cursorParts(query.cursor);
      const rows = await tx.guardDecisionRecord.findMany({
        where: {
          companyId,
          ...(query.caseId === undefined ? {} : { caseId: query.caseId }),
          ...(query.stage === undefined ? {} : { stage: query.stage }),
          ...(cursor === null
            ? {}
            : {
                OR: [
                  { occurredAt: { gt: toDate(cursor.occurredAt) } },
                  {
                    occurredAt: toDate(cursor.occurredAt),
                    decisionId: { gt: cursor.decisionId },
                  },
                ],
              }),
        },
        orderBy: [{ occurredAt: 'asc' }, { decisionId: 'asc' }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit).map(toDecision);
      if (rows.length <= limit) return { decisions: page };
      const last = rows[limit - 1];
      return {
        decisions: page,
        nextCursor: `${toIso(last.occurredAt)}~${last.decisionId}`,
      };
    },
  };

  const inbox: GuardScope['inbox'] = {
    async put(input) {
      assertCompany(context, input.companyId);
      const fields = parseFields(input.fields);
      const existing = await tx.guardInboxCheckpoint.findUnique({
        where: {
          companyId_channel_deliveryRef: {
            companyId,
            channel: input.channel,
            deliveryRef: input.deliveryRef,
          },
        },
      });
      if (existing !== null) {
        const stored = toCheckpointDocument(existing);
        return equalJson(stored, { ...input, fields }) ? { kind: 'duplicate' } : { kind: 'conflict', existing: stored };
      }
      try {
        await tx.guardInboxCheckpoint.create({
          data: {
            checkpointId: input.checkpointId,
            companyId,
            logicalRequestId: input.logicalRequestId,
            channel: input.channel,
            deliveryRef: input.deliveryRef,
            messageId: input.messageId ?? null,
            settingsRevision: input.settingsRevision,
            decisionId: input.decisionId,
            fields: jsonInput(fields),
            bindingDigest: input.bindingDigest,
            deliveryFacts:
              input.deliveryFacts === undefined
                ? Prisma.DbNull
                : jsonInput(parseDeliveryFacts(input.deliveryFacts)),
            createdAt: toDate(input.createdAt),
          },
        });
        return { kind: 'stored' };
      } catch (error) {
        if (isUniqueViolation(error)) {
          const stored = await tx.guardInboxCheckpoint.findUnique({
            where: {
              companyId_channel_deliveryRef: {
                companyId,
                channel: input.channel,
                deliveryRef: input.deliveryRef,
              },
            },
          });
          if (stored === null) throw error;
          return { kind: 'conflict', existing: toCheckpointDocument(stored) };
        }
        throw error;
      }
    },

    async find(callCompanyId, channel, deliveryRef) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardInboxCheckpoint.findUnique({
        where: { companyId_channel_deliveryRef: { companyId, channel, deliveryRef } },
      });
      return row === null ? null : toCheckpoint(row);
    },

    async findByLogicalRequest(callCompanyId, logicalRequestId) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardInboxCheckpoint.findFirst({
        where: { companyId, logicalRequestId },
        orderBy: [{ createdAt: 'desc' }],
      });
      return row === null ? null : toCheckpoint(row);
    },

    async complete(input) {
      assertCompany(context, input.companyId);
      // One conditional update: only a pending intake can be taken to completed, so two
      // attempts racing to finish the same delivery produce exactly one completion and the
      // other reads the outcome that already stands. A completed intake is never returned to
      // pending, so a retry cannot re-run work whose result is durable.
      const updated = await tx.guardInboxCheckpoint.updateMany({
        where: {
          companyId,
          channel: input.channel,
          deliveryRef: input.deliveryRef,
          intakeStatus: 'pending',
        },
        data: {
          intakeStatus: 'completed',
          completedAt: toDate(input.completedAt),
          completionToken: input.completionToken,
        },
      });
      const current = await tx.guardInboxCheckpoint.findUnique({
        where: { companyId_channel_deliveryRef: { companyId, channel: input.channel, deliveryRef: input.deliveryRef } },
      });
      if (current === null) return { kind: 'not_found' };
      const record = toCheckpoint(current);
      // The winner is the attempt whose conditional update matched, not the one whose derived
      // token happens to equal the stored one. Two attempts finishing the same delivery usually
      // name the same completion reference, so comparing tokens would let both report a
      // completion and a caller could run the downstream work twice.
      return updated.count === 1 ? { kind: 'completed', record } : { kind: 'already_completed', record };
    },
  };

  const outbox: GuardScope['outbox'] = {
    async put(input) {
      assertCompany(context, input.companyId);
      const fields = parseOutboxFields(input.fields);
      const existing = await tx.guardOutboxIntent.findUnique({
        where: { companyId_logicalRequestId: { companyId, logicalRequestId: input.logicalRequestId } },
      });
      if (existing !== null) {
        const stored = toIntent(existing);
        const comparable = (row: GuardOutboxIntentInput) => ({
          intentId: row.intentId,
          channel: row.channel,
          recipient: row.recipient,
          fields: row.fields,
          bindingDigest: row.bindingDigest,
          decisionId: row.decisionId,
          settingsRevision: row.settingsRevision,
        });
        return equalJson(comparable(stored), comparable({ ...input, fields }))
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing: stored };
      }
      try {
        await tx.guardOutboxIntent.create({
          data: {
            intentId: input.intentId,
            companyId,
            logicalRequestId: input.logicalRequestId,
            channel: input.channel,
            recipientChannel: input.recipient.channel,
            recipientAddress: input.recipient.address,
            settingsRevision: input.settingsRevision,
            decisionId: input.decisionId,
            fields: jsonInput(fields),
            bindingDigest: input.bindingDigest,
            status: 'pending',
            createdAt: toDate(input.createdAt),
          },
        });
        return { kind: 'stored' };
      } catch (error) {
        if (isUniqueViolation(error)) {
          const stored = await tx.guardOutboxIntent.findUnique({
            where: { companyId_logicalRequestId: { companyId, logicalRequestId: input.logicalRequestId } },
          });
          if (stored === null) throw error;
          return { kind: 'conflict', existing: toIntent(stored) };
        }
        throw error;
      }
    },

    async find(callCompanyId, logicalRequestId) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardOutboxIntent.findUnique({
        where: { companyId_logicalRequestId: { companyId, logicalRequestId } },
      });
      return row === null ? null : toIntent(row);
    },

    async list(callCompanyId, query: GuardOutboxQuery = {}) {
      assertCompany(context, callCompanyId);
      const rows = await tx.guardOutboxIntent.findMany({
        where: {
          companyId,
          ...(query.channel === undefined ? {} : { channel: query.channel }),
          ...(query.status === undefined ? {} : { status: query.status }),
        },
        orderBy: [{ claimedAt: 'asc' }, { intentId: 'asc' }],
        take: Math.min(Math.max(query.limit ?? 50, 1), 200),
      });
      return rows.map(toIntent);
    },

    async claim(input) {
      assertCompany(context, input.companyId);
      // Only a pending intent can be won, so the transition is exactly `pending -> claimed`.
      // A claimed intent is fenced whether its lease is live or expired: a provider may already
      // hold the message and an expired lease is not evidence of a safe retry, so those intents
      // go to lookup or operator reconciliation rather than a resend.
      const updated = await tx.guardOutboxIntent.updateMany({
        where: {
          companyId,
          logicalRequestId: input.logicalRequestId,
          status: 'pending',
        },
        data: {
          status: 'claimed',
          claimToken: input.claimToken,
          claimedAt: toDate(input.claimedAt),
          claimExpiresAt: toDate(input.leaseExpiresAt),
        },
      });
      const current = await tx.guardOutboxIntent.findUnique({
        where: { companyId_logicalRequestId: { companyId, logicalRequestId: input.logicalRequestId } },
      });
      if (current === null) return { kind: 'not_found' };
      return updated.count === 0
        ? { kind: 'already_claimed', intent: toIntent(current) }
        : { kind: 'claimed', intent: toIntent(current) };
    },

    async settle(input) {
      assertCompany(context, input.companyId);
      // The claim token is part of the condition, so the definitive outcome can only be written
      // by the attempt that was granted the claim: a stale lease, a second attempt or an already
      // settled scope matches no row and is reported as fenced.
      const updated = await tx.guardOutboxIntent.updateMany({
        where: {
          companyId,
          logicalRequestId: input.logicalRequestId,
          status: 'claimed',
          claimToken: input.claimToken,
        },
        data: { status: input.status },
      });
      const current = await tx.guardOutboxIntent.findUnique({
        where: { companyId_logicalRequestId: { companyId, logicalRequestId: input.logicalRequestId } },
      });
      if (current === null) return { kind: 'not_found' };
      return updated.count === 1
        ? { kind: 'settled', intent: toIntent(current) }
        : { kind: 'fenced', intent: toIntent(current) };
    },
  };

  const fingerprints: GuardScope['fingerprints'] = {
    async claim(input) {
      assertCompany(context, input.companyId);
      if (input.candidate.length > 80 || input.scope.length > 64) {
        throw contractViolation('the replay candidate or scope is too long');
      }
      // The row is identified by the stable logical scope, not by the content, so the same
      // delivery resubmitted with different text lands on this row and is reported as a
      // conflict instead of creating a second, non-conflicting key.
      const rows = await tx.$queryRaw<
        {
          logicalRequestId: string;
          stage: string;
          evaluationSequence: number;
          keyVersion: string;
          candidate: string;
          expiresAt: Date;
        }[]
      >`
        INSERT INTO "GuardReplayFingerprint" (
          "companyId", "scope", "candidate", "keyVersion", "logicalRequestId",
          "stage", "evaluationSequence", "expiresAt", "createdAt"
        )
        VALUES (
          ${companyId}::uuid, ${input.scope}, ${input.candidate}, ${input.keyVersion},
          ${input.logicalRequestId}::uuid, ${input.stage}::"GuardStage", ${input.evaluationSequence},
          ${toDate(input.expiresAt)}::timestamptz, ${toDate(input.now)}::timestamptz
        )
        ON CONFLICT ("companyId", "scope") DO UPDATE
          SET "candidate" = EXCLUDED."candidate",
              "keyVersion" = EXCLUDED."keyVersion",
              "logicalRequestId" = EXCLUDED."logicalRequestId",
              "stage" = EXCLUDED."stage",
              "evaluationSequence" = EXCLUDED."evaluationSequence",
              "expiresAt" = EXCLUDED."expiresAt",
              "createdAt" = EXCLUDED."createdAt"
          WHERE "GuardReplayFingerprint"."expiresAt" <= ${toDate(input.now)}::timestamptz
        RETURNING "logicalRequestId", "stage", "evaluationSequence", "keyVersion", "candidate", "expiresAt"
      `;
      if (rows.length > 0) return { kind: 'new' };

      const existing = await tx.guardReplayFingerprint.findUnique({
        where: { companyId_scope: { companyId, scope: input.scope } },
      });
      if (existing === null) return { kind: 'new' };
      const row = {
        logicalRequestId: existing.logicalRequestId,
        stage: existing.stage,
        evaluationSequence: existing.evaluationSequence,
        keyVersion: existing.keyVersion,
        candidate: existing.candidate,
        expiresAt: toIso(existing.expiresAt),
      };
      // A digest recorded under another key version cannot prove this candidate equal: the two
      // were derived with different keys, so the claim is a conflict rather than a match.
      return existing.candidate === input.candidate && existing.keyVersion === input.keyVersion
        ? { kind: 'equal', row }
        : { kind: 'conflict', row };
    },

    async find(callCompanyId, scope) {
      assertCompany(context, callCompanyId);
      const existing = await tx.guardReplayFingerprint.findUnique({
        where: { companyId_scope: { companyId, scope } },
      });
      if (existing === null) return null;
      return {
        logicalRequestId: existing.logicalRequestId,
        stage: existing.stage,
        evaluationSequence: existing.evaluationSequence,
        keyVersion: existing.keyVersion,
        candidate: existing.candidate,
        expiresAt: toIso(existing.expiresAt),
      };
    },
  };

  const quotes: GuardScope['quotes'] = {
    async put(binding) {
      const parsed = parseContract(guardQuoteBindingSchema, binding, 'guard quote binding');
      assertCompany(context, parsed.companyId);
      const existing = await tx.guardQuoteBinding.findUnique({
        where: { companyId_proposalId: { companyId, proposalId: parsed.proposalId } },
      });
      if (existing !== null) {
        return equalJson(toQuoteBinding(existing), parsed)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing: toQuoteBinding(existing) };
      }
      try {
        await tx.guardQuoteBinding.create({
          data: {
            companyId,
            proposalId: parsed.proposalId,
            parametersDigest: parsed.parametersDigest,
            bookingId: parsed.bookingId,
            quoteId: parsed.quoteId,
            serviceId: parsed.serviceId ?? null,
            fromSlot: jsonInput(parsed.fromSlot),
            toSlot: jsonInput(parsed.toSlot),
            feeMinor: parsed.feeMinor,
            currency: parsed.currency,
            bookingRevision: parsed.bookingRevision,
            availabilityRevision: parsed.availabilityRevision,
            issuedAt: toDate(parsed.issuedAt),
            expiresAt: toDate(parsed.expiresAt),
            recordedAt: toDate(parsed.recordedAt),
          },
        });
        return { kind: 'stored' };
      } catch (error) {
        if (isUniqueViolation(error)) {
          const stored = await tx.guardQuoteBinding.findUnique({
            where: { companyId_proposalId: { companyId, proposalId: parsed.proposalId } },
          });
          if (stored === null) throw error;
          return equalJson(toQuoteBinding(stored), parsed)
            ? { kind: 'duplicate' }
            : { kind: 'conflict', existing: toQuoteBinding(stored) };
        }
        throw error;
      }
    },

    async find(callCompanyId, proposalId) {
      assertCompany(context, callCompanyId);
      const row = await tx.guardQuoteBinding.findUnique({
        where: { companyId_proposalId: { companyId, proposalId } },
      });
      return row === null ? null : toQuoteBinding(row);
    },
  };

  /**
   * Stable outward aliases for prior content-derived identifiers.
   *
   * A mapping exists only for a decision the earlier web projection path recorded, and it is
   * written once by the sanitation entry point. Both directions are company-scoped; a stored
   * identifier with no mapping is its own public identifier.
   */
  const aliases: GuardScope['aliases'] = {
    async publicIds(callCompanyId, kind, storedIds) {
      assertCompany(context, callCompanyId);
      if (storedIds.length === 0) return new Map();
      const rows = await tx.legacyIdAlias.findMany({
        where: { companyId, kind, storedId: { in: [...new Set(storedIds)] } },
        select: { storedId: true, publicId: true },
      });
      return new Map(rows.map((row) => [row.storedId, row.publicId]));
    },

    async storedIds(callCompanyId, kind, publicIds) {
      assertCompany(context, callCompanyId);
      if (publicIds.length === 0) return new Map();
      const rows = await tx.legacyIdAlias.findMany({
        where: { companyId, kind, publicId: { in: [...new Set(publicIds)] } },
        select: { storedId: true, publicId: true },
      });
      return new Map(rows.map((row) => [row.publicId, row.storedId]));
    },
  };

  return { settings, decisions, inbox, outbox, fingerprints, quotes, aliases };
}
