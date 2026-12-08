/**
 * Case ownership transitions.
 *
 * Ownership moves between automation and an operator and is versioned by
 * `claimVersion`. The transition is a conditional UPDATE on the version the caller
 * last read, so an operator claiming the case and an automated dispatch cannot both
 * win. Pausing automation is part of the same statement, and a release is refused
 * while a handoff is still active.
 */
import type {
  CaseOwnershipRepository,
  ClaimCaseOwnershipInput,
  OwnershipTransition,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { readCaseRow } from '../read.js';
import { toCaseOwner } from '../serialize.js';

export function createOwnershipRepository(context: RepositoryContext): CaseOwnershipRepository {
  const { tx, companyId } = context;

  async function transition(input: {
    caseId: string;
    expectedClaimVersion: number;
    release: boolean;
    ownerId?: string;
    at: string;
  }): Promise<OwnershipTransition> {
    const { caseId, expectedClaimVersion, release, at } = input;

    const rows = release
      ? await tx.$queryRaw<{ claimVersion: number }[]>`
          UPDATE "ServiceCase" c
          SET "ownerKind" = 'automation',
              "ownerId" = NULL,
              "ownerClaimedAt" = NULL,
              "claimVersion" = c."claimVersion" + 1,
              "automationPaused" = false,
              "updatedAt" = CURRENT_TIMESTAMP
          WHERE c."companyId" = ${companyId}::uuid
            AND c."caseId" = ${caseId}::uuid
            AND c."claimVersion" = ${expectedClaimVersion}
            AND NOT EXISTS (
              SELECT 1 FROM "HandoffRecord" h
              WHERE h."companyId" = c."companyId"
                AND h."caseId" = c."caseId"
                AND h."status" IN ('accepted', 'in_progress')
            )
          RETURNING c."claimVersion"
        `
      : await tx.$queryRaw<{ claimVersion: number }[]>`
          UPDATE "ServiceCase" c
          SET "ownerKind" = 'operator',
              "ownerId" = ${input.ownerId ?? null}::uuid,
              "ownerClaimedAt" = ${at}::timestamptz,
              "claimVersion" = c."claimVersion" + 1,
              "automationPaused" = true,
              "updatedAt" = CURRENT_TIMESTAMP
          WHERE c."companyId" = ${companyId}::uuid
            AND c."caseId" = ${caseId}::uuid
            AND c."claimVersion" = ${expectedClaimVersion}
            AND c."status" NOT IN ('resolved', 'closed')
          RETURNING c."claimVersion"
        `;

    if (rows.length === 1) {
      const row = await readCaseRow(tx, companyId, caseId);
      if (row === null) {
        throw new Error('the case disappeared during an ownership transition');
      }
      return { kind: 'changed', owner: toCaseOwner(row) };
    }

    const current = await readCaseRow(tx, companyId, caseId);
    if (current === null) {
      return { kind: 'forbidden', reason: 'case_not_found_in_company' };
    }
    if (release) {
      const active = await tx.handoffRecord.findFirst({
        where: { companyId, caseId, status: { in: ['accepted', 'in_progress'] } },
        select: { handoffId: true },
      });
      if (active !== null) {
        return { kind: 'forbidden', reason: 'handoff_active' };
      }
    } else if (current.status === 'resolved' || current.status === 'closed') {
      return { kind: 'forbidden', reason: `case_is_${current.status}` };
    }
    return { kind: 'stale', currentOwner: toCaseOwner(current) };
  }

  return {
    async claim(input: ClaimCaseOwnershipInput): Promise<OwnershipTransition> {
      assertCompany(context, input.companyId);
      return transition({
        caseId: input.caseId,
        expectedClaimVersion: input.expectedClaimVersion,
        release: false,
        ownerId: input.ownerId,
        at: input.claimedAt,
      });
    },

    async release(input): Promise<OwnershipTransition> {
      assertCompany(context, input.companyId);
      return transition({
        caseId: input.caseId,
        expectedClaimVersion: input.expectedClaimVersion,
        release: true,
        at: input.releasedAt,
      });
    },
  };
}
