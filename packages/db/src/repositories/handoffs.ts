/**
 * Handoff records.
 *
 * An accepted or in-progress handoff is what pauses automated writes: the dispatch
 * claim in `OperationRepository.claimDispatch` refuses while one exists, and a case
 * cannot be released back to automation until the handoff is completed or
 * cancelled.
 */
import type { Handoff, HandoffStatus } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { notFound } from '../errors.js';
import { readHandoff, readActiveHandoff } from '../read.js';
import { toHandoff } from '../serialize.js';

export interface UpdateHandoffStatusInput {
  readonly companyId: string;
  readonly handoffId: string;
  readonly status: HandoffStatus;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
}

export interface HandoffRepository {
  findActive(companyId: string, caseId: string): Promise<Handoff | null>;
  findById(companyId: string, handoffId: string): Promise<Handoff | null>;
  listForCase(companyId: string, caseId: string): Promise<Handoff[]>;
  /** Accept, progress, complete or cancel. Completing the last handoff resumes automation. */
  updateStatus(input: UpdateHandoffStatusInput): Promise<Handoff>;
}

export function createHandoffRepository(context: RepositoryContext): HandoffRepository {
  const { tx, companyId } = context;

  return {
    async findActive(callCompanyId: string, caseId: string): Promise<Handoff | null> {
      assertCompany(context, callCompanyId);
      return readActiveHandoff(tx, companyId, caseId);
    },

    async findById(callCompanyId: string, handoffId: string): Promise<Handoff | null> {
      assertCompany(context, callCompanyId);
      return readHandoff(tx, companyId, handoffId);
    },

    async listForCase(callCompanyId: string, caseId: string): Promise<Handoff[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.handoffRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ createdAt: 'desc' }, { handoffId: 'asc' }],
      });
      return rows.map(toHandoff);
    },

    async updateStatus(input: UpdateHandoffStatusInput): Promise<Handoff> {
      assertCompany(context, input.companyId);

      const updated = await tx.$queryRaw<{ caseId: string }[]>`
        UPDATE "HandoffRecord" h
        SET "status" = ${input.status}::"HandoffStatus",
            "acceptedAt" = COALESCE(${input.acceptedAt ?? null}::timestamptz, h."acceptedAt"),
            "completedAt" = COALESCE(${input.completedAt ?? null}::timestamptz, h."completedAt")
        WHERE h."companyId" = ${companyId}::uuid
          AND h."handoffId" = ${input.handoffId}::uuid
        RETURNING h."caseId"
      `;

      if (updated.length === 0) {
        throw notFound('the handoff does not exist in this company', { handoffId: input.handoffId });
      }

      const { caseId } = updated[0];
      const stillActive = await tx.handoffRecord.count({
        where: { companyId, caseId, status: { in: ['accepted', 'in_progress'] } },
      });
      if (stillActive === 0) {
        // Automation resumes only when no handoff owns the case any more. Ownership
        // itself is released separately by `CaseOwnershipRepository.release`.
        await tx.serviceCase.updateMany({
          where: { companyId, caseId },
          data: { automationPaused: false },
        });
      }

      const stored = await readHandoff(tx, companyId, input.handoffId);
      if (stored === null) {
        throw notFound('the handoff does not exist in this company', { handoffId: input.handoffId });
      }
      return stored;
    },
  };
}
