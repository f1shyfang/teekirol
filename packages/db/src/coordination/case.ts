/**
 * The case summary the outreach gate re-reads, and the lock every coordination writer takes.
 *
 * Ownership, the current verification and an owning handoff are read in one company-scoped
 * query, so the gate never reconstructs them from a stale aggregate. `lock` takes the write
 * lock on the same row first: ownership changes, cancellation, dispatch, callback intake and
 * publication all serialize on it, in one order, so a release cannot race a send.
 */
import type { CoordinationCaseGateState, CoordinationCaseRepository } from '@teekirol/shared-types';

import { Prisma } from '@prisma/client';

import { assertCompany, type RepositoryContext } from '../context.js';
import { toIso } from '../contract.js';

interface GateRow {
  companyId: string;
  caseId: string;
  status: string;
  ownerKind: string;
  ownerId: string | null;
  claimVersion: number;
  automationPaused: boolean;
  verificationId: string;
  verificationStatus: string;
  verificationExpiresAt: Date;
  handoffOwnsCase: boolean;
}

export function createCoordinationCaseRepository(context: RepositoryContext): CoordinationCaseRepository {
  const { tx, companyId } = context;

  async function read(caseId: string, forUpdate: boolean): Promise<CoordinationCaseGateState | null> {
    const lockClause = forUpdate ? Prisma.sql`FOR UPDATE OF c` : Prisma.empty;
    const rows = await tx.$queryRaw<GateRow[]>`
      SELECT c."companyId",
             c."caseId",
             c."status"::text AS "status",
             c."ownerKind"::text AS "ownerKind",
             c."ownerId",
             c."claimVersion",
             c."automationPaused",
             c."verificationId",
             c."verificationStatus"::text AS "verificationStatus",
             c."verificationExpiresAt",
             EXISTS (
               SELECT 1 FROM "HandoffRecord" h
               WHERE h."companyId" = c."companyId"
                 AND h."caseId" = c."caseId"
                 AND h."status" IN ('accepted', 'in_progress')
             ) AS "handoffOwnsCase"
      FROM "ServiceCase" c
      WHERE c."companyId" = ${companyId}::uuid AND c."caseId" = ${caseId}::uuid
      ${lockClause}
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      companyId: row.companyId,
      caseId: row.caseId,
      status: row.status,
      ownerKind: row.ownerKind === 'operator' ? 'operator' : 'automation',
      ...(row.ownerId === null ? {} : { ownerId: row.ownerId }),
      claimVersion: row.claimVersion,
      automationPaused: row.automationPaused,
      verificationId: row.verificationId,
      verificationStatus: row.verificationStatus,
      verificationExpiresAt: toIso(row.verificationExpiresAt),
      handoffOwnsCase: row.handoffOwnsCase,
    };
  }

  return {
    async gateState(callCompanyId: string, caseId: string): Promise<CoordinationCaseGateState | null> {
      assertCompany(context, callCompanyId);
      return read(caseId, false);
    },

    async lock(callCompanyId: string, caseId: string): Promise<CoordinationCaseGateState | null> {
      assertCompany(context, callCompanyId);
      return read(caseId, true);
    },
  };
}
