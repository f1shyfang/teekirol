/**
 * Approval decisions.
 *
 * A decision is only written if the approval still holds the proposal's current
 * parameter digest, so changing an amount or a destination invalidates an earlier
 * approval instead of releasing a stale authorisation. A decided approval cannot be
 * decided again: the operator has to re-request with the parameters the customer
 * actually confirmed.
 */
import type { Approval } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { notFound, stale } from '../errors.js';
import { readApproval, readApprovalForProposal } from '../read.js';
import { toApproval } from '../serialize.js';

export interface DecideApprovalInput {
  readonly companyId: string;
  readonly approvalId: string;
  readonly decision: 'approved' | 'rejected';
  readonly decidedBy: { readonly actorId: string; readonly role: string };
  readonly decidedAt: string;
  readonly note?: string;
  readonly authorizationValidUntil?: string;
  /** The digest the operator saw; a mismatch loses instead of approving new parameters. */
  readonly expectedParametersDigest?: string;
}

export interface ApprovalRepository {
  decide(input: DecideApprovalInput): Promise<Approval>;
  findById(companyId: string, approvalId: string): Promise<Approval | null>;
  findForProposal(companyId: string, proposalId: string): Promise<Approval | null>;
  listPending(companyId: string, limit?: number): Promise<Approval[]>;
}

export function createApprovalRepository(context: RepositoryContext): ApprovalRepository {
  const { tx, companyId } = context;

  return {
    async decide(input: DecideApprovalInput): Promise<Approval> {
      assertCompany(context, input.companyId);

      const updated = await tx.$queryRaw<{ approvalId: string }[]>`
        UPDATE "ApprovalRecord" a
        SET "status" = ${input.decision}::"ApprovalStatus",
            "decidedByActorId" = ${input.decidedBy.actorId}::uuid,
            "decidedByRole" = ${input.decidedBy.role},
            "decidedAt" = ${input.decidedAt}::timestamptz,
            "decisionNote" = ${input.note ?? null},
            "authorizationValidUntil" = ${input.authorizationValidUntil ?? null}::timestamptz
        FROM "ActionProposalRecord" p
        WHERE a."companyId" = ${companyId}::uuid
          AND a."approvalId" = ${input.approvalId}::uuid
          AND a."status" = 'pending'
          AND p."companyId" = a."companyId"
          AND p."proposalId" = a."proposalId"
          AND p."parametersDigest" = a."parametersDigest"
          AND (
            ${input.expectedParametersDigest ?? null}::varchar IS NULL
            OR a."parametersDigest" = ${input.expectedParametersDigest ?? null}::varchar
          )
        RETURNING a."approvalId"
      `;

      if (updated.length === 0) {
        const current = await readApproval(tx, companyId, input.approvalId);
        if (current === null) {
          throw notFound('the approval does not exist in this company', {
            approvalId: input.approvalId,
          });
        }
        if (current.status !== 'pending') {
          throw stale(`the approval is already ${current.status}`, {
            approvalId: input.approvalId,
            status: current.status,
          });
        }
        throw stale('the approval no longer matches the proposal parameters', {
          approvalId: input.approvalId,
          approvalDigest: current.parametersDigest,
          expectedParametersDigest: input.expectedParametersDigest ?? null,
        });
      }

      const stored = await readApproval(tx, companyId, input.approvalId);
      if (stored === null) {
        throw notFound('the approval does not exist in this company', { approvalId: input.approvalId });
      }
      return stored;
    },

    async findById(callCompanyId: string, approvalId: string): Promise<Approval | null> {
      assertCompany(context, callCompanyId);
      return readApproval(tx, companyId, approvalId);
    },

    async findForProposal(callCompanyId: string, proposalId: string): Promise<Approval | null> {
      assertCompany(context, callCompanyId);
      return readApprovalForProposal(tx, companyId, proposalId);
    },

    async listPending(callCompanyId: string, limit = 50): Promise<Approval[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.approvalRecord.findMany({
        where: { companyId, status: 'pending' },
        orderBy: [{ requestedAt: 'asc' }, { approvalId: 'asc' }],
        take: limit,
      });
      return rows.map(toApproval);
    },
  };
}
