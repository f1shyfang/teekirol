/**
 * The case origin and booking-capability fence.
 *
 * This is the one place that decides whether work may mutate a booking through a case. It is
 * deliberately a repository inside the caller's transaction rather than a service above it:
 * preparation, confirmation, approval, dispatch, reconciliation and manual outcome each call it
 * under their own locks, so an old entry point cannot act on a case it never resolved.
 *
 * Two rules shape the code:
 *
 * - The decision reads the durable row, never a flag, a channel label, the current owner or the
 *   caller's identity. A case with no origin is refused (`missing_origin`), not admitted.
 * - A refusal is committed, not thrown. `authorizeBookingMutation` writes the quarantine row and
 *   returns; the caller returns too, so the refusal and its evidence survive the transaction. A
 *   throw would roll the quarantine back and leave no record that the attempt happened.
 */
import { randomUUID } from 'node:crypto';

import {
  capabilityForOrigin,
  caseOriginEvidenceKindSchema,
  caseOriginPurposeSchema,
  caseOriginRecordSchema,
  caseOriginRefusalSchema,
  newCaseOriginSchema,
  type AuthorizeBookingMutationInput,
  type BookingMutationAuthority,
  type CaseOriginOperationBinding,
  type CaseOriginRecord,
  type CaseOriginRefusal,
  type CaseOriginRepository,
  type NewCaseOrigin,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, notFound } from '../errors.js';

export interface ConciergeCaseOriginRepository extends CaseOriginRepository {
  /**
   * Record the origin of a case this transaction is creating.
   *
   * The capability is derived from the origin, never supplied: a caller cannot create a case
   * with a ceiling higher than its own origin implies, and every new case is `proven`.
   */
  recordNewCase(input: {
    readonly caseId: string;
    readonly origin: NewCaseOrigin;
    readonly classifiedAt: string;
  }): Promise<CaseOriginRecord>;
}

interface OriginRow {
  readonly caseId: string;
  readonly origin: CaseOriginRecord['origin'];
  readonly capability: CaseOriginRecord['capability'];
  readonly classification: CaseOriginRecord['classification'];
  readonly writerGeneration: number;
  readonly classifiedAt: Date;
}

/** An operation an operation-to-case binding was resolved for, and its case's origin row. */
interface LockedOperation {
  readonly operationId: string;
  readonly caseId: string;
  readonly row: OriginRow | null;
}

export function createCaseOriginRepository(context: RepositoryContext): ConciergeCaseOriginRepository {
  const { tx, companyId } = context;

  async function readEvidence(caseId: string): Promise<CaseOriginRecord['evidence']> {
    const rows = await tx.caseOriginEvidence.findMany({
      where: { companyId, caseId },
      orderBy: [{ kind: 'asc' }, { reference: 'asc' }],
      select: { kind: true, reference: true, observedAt: true },
    });
    return rows.map((row) => ({
      kind: row.kind,
      reference: row.reference,
      ...(row.observedAt === null ? {} : { observedAt: row.observedAt.toISOString() }),
    }));
  }

  async function toRecord(row: OriginRow): Promise<CaseOriginRecord> {
    return caseOriginRecordSchema.parse({
      companyId,
      caseId: row.caseId,
      origin: row.origin,
      capability: row.capability,
      classification: row.classification,
      writerGeneration: row.writerGeneration,
      classifiedAt: row.classifiedAt.toISOString(),
      evidence: await readEvidence(row.caseId),
    });
  }

  /**
   * Lock the tenant case anchor first, then read the immutable origin row and hold its lock.
   *
   * The case row comes first because it is the store's lock anchor: every case-scoped writer in
   * this transaction takes `FOR NO KEY UPDATE` on it, so a capability decision serialises against
   * concurrent case writes instead of against the origin row alone. The origin row is write-once
   * and never moves, but it is still only taken after that anchor, never before, so every path
   * that needs a case and a case-scoped row acquires them in the same order.
   */
  async function lockRow(caseId: string): Promise<OriginRow | null> {
    const anchored = await tx.$queryRaw<{ caseId: string }[]>`
      SELECT "caseId" FROM "ServiceCase"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      FOR NO KEY UPDATE
    `;
    if (anchored.length === 0) return null;

    const rows = await tx.$queryRaw<OriginRow[]>`
      SELECT "caseId", "origin", "capability", "classification", "writerGeneration", "classifiedAt"
      FROM "CaseOriginRecord"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      FOR UPDATE
    `;
    return rows.length === 0 ? null : rows[0];
  }

  /**
   * Resolve an operation to its case and that case's origin, in the store's lock order.
   *
   * The first read is unlocked on purpose: it only discovers which case to anchor on, so the
   * anchor is held before any operation lock is taken. The operation is then locked and read
   * again, scoped to this company and to the candidate case, and only that reread is bound. An
   * operation that vanished, or that no longer sits on the case the anchor was taken for, has no
   * binding at all: a caller never gets a case it did not lock, and what it holds afterwards is
   * the current row, not the one it scanned for.
   */
  async function lockOperationRow(operationId: string): Promise<LockedOperation | null> {
    const candidates = await tx.$queryRaw<{ caseId: string }[]>`
      SELECT "caseId" FROM "Operation"
      WHERE "companyId" = ${companyId}::uuid AND "operationId" = ${operationId}::uuid
    `;
    if (candidates.length === 0) return null;
    const candidateCaseId = candidates[0].caseId;

    const row = await lockRow(candidateCaseId);

    const locked = await tx.$queryRaw<{ operationId: string; caseId: string }[]>`
      SELECT "operationId", "caseId" FROM "Operation"
      WHERE "companyId" = ${companyId}::uuid
        AND "caseId" = ${candidateCaseId}::uuid
        AND "operationId" = ${operationId}::uuid
      FOR UPDATE
    `;
    if (locked.length === 0) return null;

    return { operationId: locked[0].operationId, caseId: locked[0].caseId, row };
  }

  function refusalFor(row: OriginRow | null): CaseOriginRefusal | null {
    if (row === null) return 'missing_origin';
    if (row.classification !== 'proven') return 'ambiguous_origin';
    if (row.origin === 'conversations_v1') return 'conversations_v1_origin';
    if (row.capability !== 'legacy_booking') return 'capability_exceeded';
    return null;
  }

  /** Write the refusal once per (case, purpose, target) and return the surviving row's id. */
  async function recordRefusal(input: {
    caseId: string;
    purpose: AuthorizeBookingMutationInput['purpose'];
    targetKey: string;
    refusal: CaseOriginRefusal;
    operationId: string | null;
    detectedAt: string;
  }): Promise<string> {
    const quarantineId = randomUUID();
    const inserted = await tx.$queryRaw<{ quarantineId: string }[]>`
      INSERT INTO "CaseOriginQuarantine" (
        "quarantineId", "companyId", "caseId", "purpose", "targetKey", "refusal", "operationId",
        "detectedAt"
      )
      VALUES (
        ${quarantineId}::uuid, ${companyId}::uuid, ${input.caseId}::uuid,
        ${input.purpose}::"CaseOriginPurpose", ${input.targetKey},
        ${input.refusal}::"CaseOriginRefusal", ${input.operationId}::uuid,
        ${input.detectedAt}::timestamptz
      )
      ON CONFLICT ("companyId", "caseId", "purpose", "targetKey") DO NOTHING
      RETURNING "quarantineId"
    `;
    if (inserted.length === 1) return inserted[0].quarantineId;

    const existing = await tx.caseOriginQuarantine.findFirst({
      where: { companyId, caseId: input.caseId, purpose: input.purpose, targetKey: input.targetKey },
      select: { quarantineId: true },
    });
    if (existing === null) {
      throw notFound('the case origin refusal could not be recorded', { caseId: input.caseId });
    }
    return existing.quarantineId;
  }

  return {
    async read(callCompanyId: string, caseId: string): Promise<CaseOriginRecord | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.caseOriginRecord.findUnique({
        where: { companyId_caseId: { companyId, caseId } },
        select: {
          caseId: true,
          origin: true,
          capability: true,
          classification: true,
          writerGeneration: true,
          classifiedAt: true,
        },
      });
      return row === null ? null : toRecord(row);
    },

    async lock(callCompanyId: string, caseId: string): Promise<CaseOriginRecord | null> {
      assertCompany(context, callCompanyId);
      const row = await lockRow(caseId);
      return row === null ? null : toRecord(row);
    },

    async lockOperation(
      callCompanyId: string,
      operationId: string,
    ): Promise<CaseOriginOperationBinding | null> {
      assertCompany(context, callCompanyId);
      const binding = await lockOperationRow(operationId);
      if (binding === null) return null;
      return {
        operationId: binding.operationId,
        caseId: binding.caseId,
        origin: binding.row === null ? null : await toRecord(binding.row),
      };
    },

    async authorizeBookingMutation(
      input: AuthorizeBookingMutationInput,
    ): Promise<BookingMutationAuthority> {
      assertCompany(context, input.companyId);

      // A caller that names an operation decides for that operation's case and for nothing else.
      // The binding is resolved and held first, and the decision is taken from the binding, so an
      // attempt cannot borrow one case's origin to authorise another case's operation.
      let operationId: string | null = null;
      let row: OriginRow | null;
      if (input.operationId === undefined) {
        row = await lockRow(input.caseId);
      } else {
        const binding = await lockOperationRow(input.operationId);
        if (binding === null) {
          // Fail closed, and deliberately without a quarantine row: this tenant has no such
          // operation, so a refusal keyed to the caller's case would fence a case the attempt
          // never reached while the operation it names stays unfenced.
          throw notFound('the operation does not exist in this company', {
            operationId: input.operationId,
          });
        }
        if (binding.caseId !== input.caseId) {
          // Crossing the binding fails closed for the same reason. The operation is real, but it
          // belongs to another case, and quarantining here would record a refusal against a case
          // whose operation was never involved.
          throw conflict('the operation is bound to another case', {
            caseId: input.caseId,
            operationId: input.operationId,
            operationCaseId: binding.caseId,
          });
        }
        operationId = binding.operationId;
        row = binding.row;
      }

      const refusal = refusalFor(row);
      const origin = row === null ? null : await toRecord(row);

      if (refusal === null) {
        if (origin === null) {
          // Unreachable: a null row refuses with `missing_origin`.
          throw notFound('the case has no origin', { caseId: input.caseId });
        }
        return { allowed: true, origin };
      }

      // A lawful refusal — including one against a verified operation — is written and returned,
      // never thrown: the caller commits, so the quarantine row and the refusal it carries
      // survive the transaction.
      const quarantineId = await recordRefusal({
        caseId: input.caseId,
        purpose: caseOriginPurposeSchema.parse(input.purpose),
        targetKey: input.targetKey ?? operationId ?? 'case',
        refusal: caseOriginRefusalSchema.parse(refusal),
        operationId,
        detectedAt: input.detectedAt,
      });
      return { allowed: false, refusal, quarantineId, origin };
    },

    async fenceQueuedEffects(input): Promise<number> {
      assertCompany(context, input.companyId);
      const rows = await tx.$queryRaw<{ quarantineId: string }[]>`
        INSERT INTO "CaseOriginQuarantine" (
          "quarantineId", "companyId", "caseId", "purpose", "targetKey", "refusal", "operationId",
          "detectedAt"
        )
        SELECT gen_random_uuid(), o."companyId", o."caseId", 'cutover', o."operationId"::text,
               'ambiguous_origin', o."operationId", ${input.detectedAt}::timestamptz
        FROM "Operation" o
        JOIN "CaseOriginRecord" r
          ON r."companyId" = o."companyId" AND r."caseId" = o."caseId"
        WHERE o."companyId" = ${companyId}::uuid
          AND o."caseId" = ${input.caseId}::uuid
          AND r."classification" = 'ambiguous'
          AND o."status" IN ('pending', 'in_flight', 'unknown')
        ON CONFLICT ("companyId", "caseId", "purpose", "targetKey") DO NOTHING
        RETURNING "quarantineId"
      `;
      return rows.length;
    },

    async recordNewCase(input): Promise<CaseOriginRecord> {
      const origin = newCaseOriginSchema.parse(input.origin);
      await tx.caseOriginRecord.create({
        data: {
          companyId,
          caseId: input.caseId,
          origin: origin.origin,
          capability: capabilityForOrigin(origin.origin),
          classification: 'proven',
          writerGeneration: origin.writerGeneration,
          classifiedAt: new Date(input.classifiedAt),
          updatedAt: new Date(input.classifiedAt),
        },
      });
      if (origin.evidence.length > 0) {
        await tx.caseOriginEvidence.createMany({
          data: origin.evidence.map((ref) => ({
            companyId,
            caseId: input.caseId,
            kind: caseOriginEvidenceKindSchema.parse(ref.kind),
            reference: ref.reference,
            observedAt: ref.observedAt === undefined ? null : new Date(ref.observedAt),
          })),
        });
      }
      const row = await lockRow(input.caseId);
      if (row === null) {
        throw notFound('the case origin was not persisted', { caseId: input.caseId });
      }
      return toRecord(row);
    },
  };
}
