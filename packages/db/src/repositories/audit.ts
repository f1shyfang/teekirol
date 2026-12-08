/**
 * Append-only audit history.
 *
 * An event can only be appended to a case of the same company, and replaying the
 * same event id is a no-op, so a retried workflow step does not duplicate the
 * history an operator reads.
 */
import type { AuditEvent, AuditRepository } from '@teekirol/shared-types';
import { auditEventSchema } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract } from '../contract.js';
import { notFound } from '../errors.js';
import { readCaseRow } from '../read.js';
import { toAuditEvent } from '../serialize.js';

export function createAuditRepository(context: RepositoryContext): AuditRepository {
  const { tx, companyId } = context;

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

    async listForCase(callCompanyId: string, caseId: string): Promise<AuditEvent[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.auditEventRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
      });
      return rows.map(toAuditEvent);
    },
  };
}
