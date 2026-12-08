/**
 * Read helpers for proposals.
 *
 * Proposals are written through `CaseRepository.recordProposal`; this repository
 * only answers "what did this case propose" for the dispatcher and the operator UI.
 */
import type { ActionProposal } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { readProposal } from '../read.js';
import { toConfirmation, toProposal } from '../serialize.js';

export interface ProposalRepository {
  findById(companyId: string, proposalId: string): Promise<ActionProposal | null>;
  findForCase(companyId: string, caseId: string): Promise<ActionProposal[]>;
}

export function createProposalRepository(context: RepositoryContext): ProposalRepository {
  const { tx, companyId } = context;

  return {
    async findById(callCompanyId: string, proposalId: string): Promise<ActionProposal | null> {
      assertCompany(context, callCompanyId);
      return readProposal(tx, companyId, proposalId);
    },

    async findForCase(callCompanyId: string, caseId: string): Promise<ActionProposal[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.actionProposalRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ proposedAt: 'asc' }, { proposalId: 'asc' }],
      });
      const confirmations = await tx.confirmationRecord.findMany({ where: { companyId, caseId } });
      return rows.map((row) => {
        const confirmation = confirmations.find((candidate) => candidate.confirmationId === row.confirmationId);
        return toProposal(row, confirmation === undefined ? null : toConfirmation(confirmation));
      });
    },
  };
}
