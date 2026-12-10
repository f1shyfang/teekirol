/**
 * Inbound evidence, publication and the append-only coordination audit.
 *
 * The intake rules live here because they are decided in one transaction:
 *
 * - a provider event is deduplicated on (companyId, providerAccountRef, eventId), so a
 *   replayed callback cannot produce a second answer;
 * - evidence is deduplicated on (companyId, dedupeKey) and its initial state is derived
 *   from the delivery's current state: if the send has not been acknowledged the answer
 *   is held `pending_acknowledgement`, never dropped;
 * - a second, different answer for the run is recorded as `conflicting` instead of
 *   overwriting the first;
 * - accepting the run's answer opens its evidence step in the same transaction, whether the
 *   answer arrived after the acknowledgement or was held until the receipt caught up;
 * - publication is once per run and once per result id, so a retried join cannot post a
 *   second customer update;
 * - the audit table has no update and no delete (enforced by a database trigger).
 */
import type {
  CoordinationAuditEvent,
  CoordinationAuditRepository,
  OutreachEvidence,
  OutreachEvidenceRepository,
  OutreachInboxEvent,
  OutreachInboxOutcome,
  OutreachPublication,
  OutreachPublicationRepository,
  PublicationOutcome,
  RecordOutreachEvidenceInput,
  RecordOutreachEvidenceOutcome,
} from '@teekirol/shared-types';
import {
  CONTRACT_VERSION,
  coordinationAuditEventSchema,
  deliveryMayHoldReply,
  outreachEvidenceSchema,
  outreachPublicationSchema,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract, toDate } from '../contract.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import { jsonInput } from '../serialize.js';
import { toAuditEvent, toDelivery, toEvidence, toInboxEvent, toPublication } from './rows.js';

/** Evidence states that already count as an answer for conflict detection. */
const ANSWER_STATES = ['pending_acknowledgement', 'accepted'] as const;

export function createOutreachEvidenceRepository(context: RepositoryContext): OutreachEvidenceRepository {
  const { tx, companyId } = context;

  async function readEvidence(evidenceId: string): Promise<OutreachEvidence | null> {
    const row = await tx.outreachEvidence.findFirst({ where: { companyId, evidenceId } });
    return row === null ? null : toEvidence(row);
  }

  /**
   * Open the run's evidence step once its matching answer is accepted.
   *
   * The evidence step is created `pending` and holds no lease, so an accepted answer that
   * never opens it leaves the run waiting with no worker able to claim the interpretation.
   * This is one conditional UPDATE, decided in the same transaction as the acceptance: it
   * matches only the evidence step of the answer's own company, run and task, with the
   * declared evidence capability and projection, on a run that has not decided its outcome,
   * while the step has not started and the answer has not expired. A late, cancelled,
   * conflicting or expired answer therefore matches nothing, and a step with a live claimant
   * or one already completed is left exactly as it is.
   *
   * A run in review is included. That state is not final: an operator may resume it, and the
   * answer held for it has already been accepted. Opening the step now is inert — no claim
   * matches a run in review — and it means a deliberate resume finds its evidence dependency
   * ready instead of a step nothing would ever open.
   */
  async function wakeEvidenceTask(input: {
    readonly runId: string;
    readonly taskId: string;
    readonly expiresAt: string;
    readonly at: string;
  }): Promise<number> {
    return tx.$executeRaw`
      UPDATE "CoordinationTask" t
      SET "state" = 'ready',
          "updatedAt" = ${toDate(input.at)}::timestamptz
      FROM "CoordinationRun" r
      WHERE t."companyId" = ${companyId}::uuid
        AND t."runId" = ${input.runId}::uuid
        AND t."taskId" = ${input.taskId}::uuid
        AND t."role" = 'evidence'::"CoordinationRole"
        AND t."capability" = 'evidence.interpret'::"CoordinationCapability"
        AND t."projection" = 'task.evidence'::"CoordinationProjection"
        AND t."state" = 'pending'
        AND r."companyId" = t."companyId"
        AND r."runId" = t."runId"
        AND r."status" IN ('running', 'waiting', 'needs_review')
        AND ${toDate(input.expiresAt)}::timestamptz > ${toDate(input.at)}::timestamptz
    `;
  }

  return {
    async recordInboxEvent(input): Promise<OutreachInboxOutcome> {
      assertCompany(context, input.companyId);
      const event: OutreachInboxEvent = { ...input.event, contractVersion: CONTRACT_VERSION };
      const inserted = await tx.$queryRaw<{ eventId: string }[]>`
        INSERT INTO "OutreachInboxEvent" (
          "companyId", "providerAccountRef", "eventId", "receivedAt", "payloadDigest",
          "replyHandleDigest", "merchantPrincipalRef", "threadRef", "state", "recordedAt",
          "intentId", "evidenceId"
        ) VALUES (
          ${companyId}::uuid, ${event.providerAccountRef}, ${event.eventId},
          ${toDate(event.receivedAt)}::timestamptz, ${event.payloadDigest},
          ${event.replyHandleDigest}, ${event.merchantPrincipalRef}, ${event.threadRef},
          ${event.state}::"OutreachInboxState", ${toDate(event.recordedAt)}::timestamptz,
          ${event.intentId ?? null}::uuid, ${event.evidenceId ?? null}::uuid
        )
        ON CONFLICT ("companyId", "providerAccountRef", "eventId") DO NOTHING
        RETURNING "eventId"
      `;
      const row = await tx.outreachInboxEvent.findUnique({
        where: {
          companyId_providerAccountRef_eventId: {
            companyId,
            providerAccountRef: event.providerAccountRef,
            eventId: event.eventId,
          },
        },
      });
      if (row === null) throw notFound('the inbox event disappeared after intake', { eventId: event.eventId });
      const stored = toInboxEvent(row);
      if (inserted.length === 1) return { kind: 'recorded', event: stored };
      // A replay of the same event is a duplicate. A replay that carries another payload,
      // handle, principal, thread, instant or bound send is an altered event and cannot ride
      // the dedupe record.
      //
      // The bound send is compared only when the redelivery names one: the row may have been
      // linked to its intent after the event was first recorded, so an unchanged replay of the
      // original unbound callback asserts no binding and is still a duplicate. An explicitly
      // different intent is an altered event.
      // The timestamp is compared as the instant it denotes, not as the string it arrived in:
      // providers redeliver the same `at` value with another offset or without fractional
      // seconds, and the stored column is normalised, so string equality would read an
      // ordinary redelivery as a changed event.
      if (
        stored.payloadDigest !== event.payloadDigest ||
        stored.replyHandleDigest !== event.replyHandleDigest ||
        stored.merchantPrincipalRef !== event.merchantPrincipalRef ||
        stored.threadRef !== event.threadRef ||
        Date.parse(stored.receivedAt) !== Date.parse(event.receivedAt) ||
        (event.intentId !== undefined && (stored.intentId ?? null) !== event.intentId)
      ) {
        throw conflict('the provider event id is already recorded with different parameters', {
          eventId: event.eventId,
        });
      }
      return { kind: 'duplicate', event: stored };
    },

    async linkInboxEvent(input): Promise<void> {
      assertCompany(context, input.companyId);
      await tx.outreachInboxEvent.update({
        where: {
          companyId_providerAccountRef_eventId: {
            companyId,
            providerAccountRef: input.providerAccountRef,
            eventId: input.eventId,
          },
        },
        data: {
          intentId: input.intentId,
          state: input.state,
          ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
        },
      });
    },

    async recordEvidence(input: RecordOutreachEvidenceInput): Promise<RecordOutreachEvidenceOutcome> {
      assertCompany(context, input.companyId);
      const evidence = parseContract(
        outreachEvidenceSchema,
        { ...input.evidence, contractVersion: CONTRACT_VERSION },
        'outreach evidence',
      );
      if (evidence.companyId !== companyId) {
        throw conflict('the evidence belongs to another company', { evidenceId: evidence.evidenceId });
      }

      // One run, one critical section: locking the run row serializes intake, so two
      // conflicting answers cannot both be recorded as the accepted answer.
      const run = await tx.$queryRaw<{ runId: string }[]>`
        SELECT "runId" FROM "CoordinationRun"
        WHERE "companyId" = ${companyId}::uuid AND "runId" = ${evidence.runId}::uuid
        FOR NO KEY UPDATE
      `;
      if (run.length === 0) {
        throw notFound('the evidence names a run that does not exist', { runId: evidence.runId });
      }

      const delivery = await tx.outreachDelivery.findFirst({
        where: { companyId, intentId: evidence.intentId },
      });
      if (delivery === null) {
        throw notFound('the evidence names a send intent that does not exist', { intentId: evidence.intentId });
      }

      const prior = await tx.outreachEvidence.findFirst({
        where: { companyId, runId: evidence.runId, state: { in: [...ANSWER_STATES] } },
        orderBy: [{ recordedAt: 'asc' }, { evidenceId: 'asc' }],
      });

      // A reply that beats the send acknowledgement is held, never dropped. A reply for a
      // run that already decided its outcome is quarantined: a late message cannot reopen
      // a closed inquiry or replace its answer.
      const acknowledged = delivery.state === 'accepted';
      let state: 'accepted' | 'pending_acknowledgement' | 'conflicting' | 'quarantined' = acknowledged
        ? 'accepted'
        : 'pending_acknowledgement';
      if (prior !== null && prior.answer !== evidence.answer) state = 'conflicting';
      const runStatus = await tx.coordinationRun.findFirst({
        where: { companyId, runId: evidence.runId },
        select: { status: true, caseId: true, grantId: true },
      });
      if (runStatus === null) {
        throw notFound('the evidence names a run that does not exist', { runId: evidence.runId });
      }
      // A run in review has stopped work, so a reply for it is quarantined — unless the intake
      // asked for the one narrow exception, under the case lock, after reading the run's own
      // review cause. The opt-in is a boolean and nothing more: the remaining conditions are read
      // here, so it cannot widen into a run that moved on. It keeps an answer only while the run
      // is still held in review, for this run's own case, with no result published for it, and
      // only for the send this run really dispatched — the same run, case and grant, at a
      // generation the claim moved, in a state a reply can still answer. A refusal, a proved
      // absence and a prepared intent that never left keep the quarantine, and so do a conflict,
      // a closed run and a published result.
      const heldForReceipt =
        input.allowRunInReview === true &&
        runStatus.status === 'needs_review' &&
        runStatus.caseId === evidence.caseId &&
        deliveryMayHoldReply(toDelivery(delivery), {
          companyId,
          caseId: runStatus.caseId,
          runId: evidence.runId,
          ...(runStatus.grantId === null ? {} : { grantId: runStatus.grantId }),
        }) &&
        (await tx.outreachPublication.findFirst({
          where: { companyId, runId: evidence.runId },
          select: { publicationId: true },
        })) === null;
      if (runStatus.status !== 'running' && runStatus.status !== 'waiting' && !heldForReceipt) {
        state = 'quarantined';
      }

      const inserted = await tx.$queryRaw<{ evidenceId: string }[]>`
        INSERT INTO "OutreachEvidence" (
          "evidenceId", "companyId", "caseId", "runId", "taskId", "intentId", "answer",
          "sourceKind", "providerAccountRef", "providerEventId", "directoryId",
          "directoryVersion", "merchantRef", "merchantDisplayName", "merchantPrincipalRef",
          "replyHandleDigest", "threadRef", "dedupeKey", "receivedAt", "recordedAt",
          "expiresAt", "state"
        ) VALUES (
          ${evidence.evidenceId}::uuid, ${companyId}::uuid, ${evidence.caseId}::uuid,
          ${evidence.runId}::uuid, ${evidence.taskId}::uuid, ${evidence.intentId}::uuid,
          ${evidence.answer}::"OutreachAnswer", ${evidence.source.kind},
          ${evidence.source.providerAccountRef}, ${evidence.source.providerEventId},
          ${evidence.source.directoryId}, ${evidence.source.directoryVersion},
          ${evidence.source.merchantRef}, ${evidence.source.merchantDisplayName},
          ${evidence.source.merchantPrincipalRef}, ${evidence.source.replyHandleDigest},
          ${evidence.source.threadRef}, ${evidence.dedupeKey},
          ${toDate(evidence.receivedAt)}::timestamptz, ${toDate(evidence.recordedAt)}::timestamptz,
          ${toDate(evidence.expiresAt)}::timestamptz, ${state}::"OutreachEvidenceState"
        )
        ON CONFLICT ("companyId", "dedupeKey") DO NOTHING
        RETURNING "evidenceId"
      `;

      const stored = await tx.outreachEvidence.findFirst({ where: { companyId, dedupeKey: evidence.dedupeKey } });
      if (stored === null) throw notFound('the evidence disappeared after intake', { dedupeKey: evidence.dedupeKey });
      if (inserted.length === 0) return { kind: 'duplicate', evidence: toEvidence(stored) };
      const recorded = toEvidence(stored);
      if (recorded.state === 'conflicting') return { kind: 'conflict', evidence: recorded };
      // The send was acknowledged before the answer arrived, so this answer is the one the
      // evidence step waits for: open it in this same transaction.
      if (recorded.state === 'accepted') {
        await wakeEvidenceTask({
          runId: recorded.runId,
          taskId: recorded.taskId,
          expiresAt: recorded.expiresAt,
          at: recorded.recordedAt,
        });
      }
      return { kind: 'recorded', evidence: recorded };
    },

    async findById(callCompanyId: string, evidenceId: string): Promise<OutreachEvidence | null> {
      assertCompany(context, callCompanyId);
      return readEvidence(evidenceId);
    },

    async listForRun(callCompanyId: string, runId: string): Promise<readonly OutreachEvidence[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.outreachEvidence.findMany({
        where: { companyId, runId },
        orderBy: [{ recordedAt: 'asc' }, { evidenceId: 'asc' }],
      });
      return rows.map(toEvidence);
    },

    async acceptPending(input): Promise<OutreachEvidence | null> {
      assertCompany(context, input.companyId);
      const row = await tx.outreachEvidence.findFirst({ where: { companyId, evidenceId: input.evidenceId } });
      if (row === null) return null;
      const intent = await tx.outreachDelivery.findFirst({ where: { companyId, intentId: row.intentId } });
      if (intent === null || intent.state !== 'accepted') return null;
      const accepted = await tx.outreachEvidence.updateMany({
        where: { companyId, evidenceId: input.evidenceId, state: 'pending_acknowledgement' },
        data: { state: 'accepted' },
      });
      const stored = await readEvidence(input.evidenceId);
      // The acknowledgement (or its reconciliation) arrived after the answer: the held
      // answer becomes the accepted one and opens the evidence step in this transaction.
      if (accepted.count === 1 && stored !== null) {
        await wakeEvidenceTask({
          runId: stored.runId,
          taskId: stored.taskId,
          expiresAt: stored.expiresAt,
          at: input.acceptedAt,
        });
      }
      return stored;
    },

    async markState(input): Promise<OutreachEvidence | null> {
      assertCompany(context, input.companyId);
      await tx.outreachEvidence.updateMany({
        where: { companyId, evidenceId: input.evidenceId },
        data: { state: input.state },
      });
      return readEvidence(input.evidenceId);
    },

    async listPending(callCompanyId: string, limit = 50): Promise<readonly OutreachEvidence[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.outreachEvidence.findMany({
        where: { companyId, state: 'pending_acknowledgement' },
        orderBy: [{ recordedAt: 'asc' }, { evidenceId: 'asc' }],
        take: Math.min(limit, 200),
      });
      return rows.map(toEvidence);
    },

    async listPendingForIntent(
      callCompanyId: string,
      intentId: string,
      limit = 50,
    ): Promise<readonly OutreachEvidence[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.outreachEvidence.findMany({
        where: { companyId, intentId, state: 'pending_acknowledgement' },
        orderBy: [{ recordedAt: 'asc' }, { evidenceId: 'asc' }],
        take: Math.min(limit, 200),
      });
      return rows.map(toEvidence);
    },

    async hasAttachedEvent(callCompanyId: string, intentId: string): Promise<boolean> {
      assertCompany(context, callCompanyId);
      // An existence probe on the durable disposition: the event row survives retention, and
      // only an `attached` one is an answer. The tenant's quarantined events are never read
      // to decide this.
      const row = await tx.outreachInboxEvent.findFirst({
        where: { companyId, intentId, state: 'attached' },
        select: { eventId: true },
      });
      return row !== null;
    },

    async purgeExpired(input): Promise<number> {
      assertCompany(context, input.companyId);
      const limit = Math.min(input.limit ?? 100, 200);
      const rows = await tx.outreachEvidence.findMany({
        where: { companyId, expiresAt: { lte: toDate(input.now) } },
        orderBy: [{ expiresAt: 'asc' }, { evidenceId: 'asc' }],
        take: limit,
        select: { evidenceId: true, runId: true },
      });
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => row.evidenceId);
      // The publication keeps the attributed answer and the time it was received; only the
      // reference to the purged evidence goes. The inbox keeps its dedupe record.
      await tx.outreachPublication.updateMany({
        where: { companyId, evidenceId: { in: ids } },
        data: { evidenceId: null },
      });
      await tx.outreachInboxEvent.updateMany({
        where: { companyId, evidenceId: { in: ids } },
        data: { evidenceId: null },
      });
      const deleted = await tx.outreachEvidence.deleteMany({
        where: { companyId, evidenceId: { in: ids } },
      });
      return deleted.count;
    },

    async listExpired(callCompanyId: string, now: string, limit = 50): Promise<readonly OutreachEvidence[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.outreachEvidence.findMany({
        where: { companyId, expiresAt: { lte: toDate(now) }, state: { not: 'expired' } },
        orderBy: [{ expiresAt: 'asc' }, { evidenceId: 'asc' }],
        take: Math.min(limit, 200),
      });
      return rows.map(toEvidence);
    },
  };
}

export function createOutreachPublicationRepository(context: RepositoryContext): OutreachPublicationRepository {
  const { tx, companyId } = context;

  async function readForRun(runId: string): Promise<OutreachPublication | null> {
    const row = await tx.outreachPublication.findFirst({ where: { companyId, runId } });
    return row === null ? null : toPublication(row);
  }

  return {
    async publish(input): Promise<PublicationOutcome> {
      const publication = parseContract(outreachPublicationSchema, input, 'outreach publication');
      assertCompany(context, publication.companyId);
      const inserted = await tx.$executeRaw`
        INSERT INTO "OutreachPublication" (
          "publicationId", "resultId", "companyId", "caseId", "runId", "outcome", "answer",
          "attributionMerchantRef", "attributionDirectoryVersion", "attributionDisplayName",
          "evidenceId", "answeredAt", "reason", "publishedAt"
        ) VALUES (
          ${publication.publicationId}::uuid, ${publication.resultId}, ${companyId}::uuid,
          ${publication.caseId}::uuid, ${publication.runId}::uuid,
          ${publication.outcome}::"OutreachPublicationOutcome",
          ${publication.answer ?? null}::"OutreachAnswer",
          ${publication.attribution?.merchantRef ?? null},
          ${publication.attribution?.directoryVersion ?? null},
          ${publication.attribution?.displayName ?? null},
          ${publication.evidenceId ?? null}::uuid,
          ${publication.answeredAt === undefined ? null : toDate(publication.answeredAt)}::timestamptz,
          ${publication.reason ?? null},
          ${toDate(publication.publishedAt)}::timestamptz
        )
        ON CONFLICT DO NOTHING
      `;
      if (inserted === 0) {
        const existing = await readForRun(publication.runId);
        if (existing !== null && existing.publicationId === publication.publicationId && existing.resultId === publication.resultId) {
          return { kind: 'already_published' as const, publication: existing };
        }
        if (existing !== null) {
          throw conflict('the run already published a different result', {
            runId: publication.runId,
            publicationId: existing.publicationId,
          });
        }
        throw conflict('the publication id or result id is already used', { publicationId: publication.publicationId });
      }
      const stored = await readForRun(publication.runId);
      if (stored === null) throw notFound('the publication disappeared after it was written', { runId: publication.runId });
      return { kind: 'published', publication: stored };
    },

    async findForRun(callCompanyId: string, runId: string): Promise<OutreachPublication | null> {
      assertCompany(context, callCompanyId);
      return readForRun(runId);
    },
  };
}

export function createCoordinationAuditRepository(context: RepositoryContext): CoordinationAuditRepository {
  const { tx, companyId } = context;

  return {
    async append(event: CoordinationAuditEvent): Promise<void> {
      const record = parseContract(coordinationAuditEventSchema, event, 'coordination audit event');
      assertCompany(context, record.companyId);
      if (record.kind === 'run_created' && record.runId === undefined) {
        throw contractViolation('a run audit event must name its run', { eventId: record.eventId });
      }
      await tx.coordinationAuditEvent.create({
        data: {
          eventId: record.eventId,
          companyId,
          caseId: record.caseId,
          runId: record.runId ?? null,
          taskId: record.taskId ?? null,
          occurredAt: toDate(record.occurredAt),
          kind: record.kind,
          actorId: record.actorId ?? null,
          actorKind: record.actorKind,
          consentDigest: record.consentDigest ?? null,
          sendKey: record.sendKey ?? null,
          reason: record.reason,
          detail: record.detail === undefined ? undefined : jsonInput(record.detail),
        },
      });
    },

    async listForRun(callCompanyId: string, runId: string): Promise<CoordinationAuditEvent[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.coordinationAuditEvent.findMany({
        where: { companyId, runId },
        orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
      });
      return rows.map(toAuditEvent);
    },
  };
}
