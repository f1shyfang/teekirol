/**
 * Append-only audit history.
 *
 * An event can only be appended to a case of the same company, and replaying the
 * same event id is a no-op, so a retried workflow step does not duplicate the
 * history an operator reads.
 *
 * `appendExact` is the same write with an answer: an effect that derives its event id from the facts
 * of the effect needs to know whether the row standing under that id is *its own*. The comparison it
 * makes is over every fact of the event — company, case, kind, actor, operation, instant and the
 * bounded details — so a different verification, a different completion or a different channel can
 * never be read as a replay of this one.
 */
import type { AuditEvent, AuditExactAppend, AuditRepository } from '@teekirol/shared-types';
import { auditEventSchema } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract } from '../contract.js';
import { notFound } from '../errors.js';
import { readCaseRow } from '../read.js';
import { toAuditEvent } from '../serialize.js';

export function createAuditRepository(context: RepositoryContext): AuditRepository {
  const { tx, companyId } = context;

  /** One event row as it stands, or `null`. */
  async function standingEvent(eventId: string): Promise<AuditEvent | null> {
    const existing = await tx.auditEventRecord.findUnique({ where: { eventId } });
    return existing === null ? null : toAuditEvent(existing);
  }

  /**
   * Whether a standing row carries exactly the facts this event would have written.
   *
   * The details are compared as canonical JSON — keys ordered, so two spellings of the same object
   * are one value — because a jsonb round trip may return the keys in another order. The instant is
   * compared at millisecond precision, which is the precision the column stores.
   */
  function sameEvent(standing: AuditEvent, candidate: AuditEvent): boolean {
    return (
      standing.companyId === candidate.companyId &&
      standing.caseId === candidate.caseId &&
      standing.kind === candidate.kind &&
      (standing.actorId ?? null) === (candidate.actorId ?? null) &&
      (standing.operationId ?? null) === (candidate.operationId ?? null) &&
      Date.parse(standing.occurredAt) === Date.parse(candidate.occurredAt) &&
      canonicalJson(standing.details) === canonicalJson(candidate.details)
    );
  }

  return {
    async append(input: AuditEvent): Promise<void> {
      const event = parseContract(auditEventSchema, input, 'audit event');
      assertCompany(context, event.companyId);

      const inserted = await tx.$queryRaw<{ eventId: string }[]>`
        INSERT INTO "AuditEventRecord" (
          "eventId", "companyId", "caseId", "occurredAt", "kind", "actorId", "operationId", "details"
        )
        SELECT ${event.eventId}::uuid, c."companyId", c."caseId", ${event.occurredAt}::timestamptz,
               ${event.kind}::"AuditEventKind", ${event.actorId ?? null}::uuid,
               ${event.operationId ?? null}::uuid,
               ${event.details === undefined ? null : JSON.stringify(event.details)}::jsonb
        FROM "ServiceCase" c
        WHERE c."companyId" = ${companyId}::uuid AND c."caseId" = ${event.caseId}::uuid
        ON CONFLICT ("eventId") DO NOTHING
        RETURNING "eventId"
      `;

      if (inserted.length === 0) {
        const existing = await tx.auditEventRecord.findUnique({ where: { eventId: event.eventId } });
        if (existing !== null) {
          return;
        }
        const serviceCase = await readCaseRow(tx, companyId, event.caseId);
        if (serviceCase === null) {
          throw notFound('the case does not exist in this company', { caseId: event.caseId });
        }
      }
    },

    async appendExact(input: AuditEvent): Promise<AuditExactAppend> {
      const event = parseContract(auditEventSchema, input, 'audit event');
      assertCompany(context, event.companyId);

      const inserted = await tx.$queryRaw<{ eventId: string }[]>`
        INSERT INTO "AuditEventRecord" (
          "eventId", "companyId", "caseId", "occurredAt", "kind", "actorId", "operationId", "details"
        )
        SELECT ${event.eventId}::uuid, c."companyId", c."caseId", ${event.occurredAt}::timestamptz,
               ${event.kind}::"AuditEventKind", ${event.actorId ?? null}::uuid,
               ${event.operationId ?? null}::uuid,
               ${event.details === undefined ? null : JSON.stringify(event.details)}::jsonb
        FROM "ServiceCase" c
        WHERE c."companyId" = ${companyId}::uuid AND c."caseId" = ${event.caseId}::uuid
        ON CONFLICT ("eventId") DO NOTHING
        RETURNING "eventId"
      `;
      if (inserted.length === 1) return { kind: 'appended' };

      const standing = await standingEvent(event.eventId);
      if (standing !== null) {
        return sameEvent(standing, event) ? { kind: 'replayed' } : { kind: 'conflict' };
      }
      // Nothing was inserted and nothing stands under the id: the case this event names is not one
      // of this company's, which is a refusal rather than a replay.
      const serviceCase = await readCaseRow(tx, companyId, event.caseId);
      if (serviceCase === null) {
        throw notFound('the case does not exist in this company', { caseId: event.caseId });
      }
      return { kind: 'conflict' };
    },

    async listForCase(callCompanyId: string, caseId: string): Promise<AuditEvent[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.auditEventRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
      });
      if (rows.length === 0) return [];
      // A legacy event whose unstructured detail was withheld by the sanitation pass keeps its
      // row, its order and its kind, and is served without the detail. The history stays
      // append-only: nothing is deleted and nothing is rewritten, and the quarantine record
      // holds the reason rather than the content.
      const quarantined = await tx.legacyContentQuarantine.findMany({
        where: {
          companyId,
          entity: 'audit_event',
          targetId: { in: rows.map((row) => row.eventId) },
        },
        select: { targetId: true },
      });
      const withheld = new Set(quarantined.map((row) => row.targetId));
      return rows.map((row) =>
        toAuditEvent(withheld.has(row.eventId) ? { ...row, details: null } : row),
      );
    },
  };
}

/**
 * One JSON document with its keys in a fixed order, so equality is about the value.
 *
 * Audit details are a bounded record of scalars and arrays of scalars; ordering the keys of every
 * object makes two spellings of the same document identical strings, and the whole point of the
 * comparison above is that the *facts* agree rather than their spelling.
 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return '';
  return JSON.stringify(canonical(value));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const ordered: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      ordered[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return ordered;
  }
  return value;
}
