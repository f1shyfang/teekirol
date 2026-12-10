/**
 * Approval decisions.
 *
 * A decision is only written if the approval still holds the proposal's current
 * parameter digest, so changing an amount or a destination invalidates an earlier
 * approval instead of releasing a stale authorisation. A decided approval cannot be
 * decided again: the operator has to re-request with the parameters the customer
 * actually confirmed.
 *
 * Deciding is itself a booking mutation, because the row may already exist: an approval
 * raised before the case origin was enforced becomes an executable authorisation the
 * moment it is approved. The decision therefore takes the same case origin fence the
 * proposal, confirmation and approval writes take, inside this transaction and before
 * the update.
 */
import type { Approval } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { forbidden, notFound, stale } from '../errors.js';
import { readApproval, readApprovalForProposal, readApprovalRow } from '../read.js';
import { toApproval } from '../serialize.js';
import { createCaseOriginRepository } from './origin.js';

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
  const origin = createCaseOriginRepository(context);

  return {
    async decide(input: DecideApprovalInput): Promise<Approval> {
      assertCompany(context, input.companyId);

      // An approval names no case of its own, so the case to fence is read from the stored row.
      // This first read is unlocked on purpose: it only discovers which case anchor to take, and
      // the guarded update below then re-binds the row to that same case before writing.
      const candidate = await readApprovalRow(tx, companyId, input.approvalId);
      if (candidate === null) {
        throw notFound('the approval does not exist in this company', {
          approvalId: input.approvalId,
        });
      }

      // The fence: the case anchor first, then its write-once origin row, both before this
      // transaction writes anything about the approval. Only a proven origin that already holds
      // `legacy_booking` may turn an approval into an executable authorisation; an absent or
      // unproven row refuses instead of falling back to a legacy default, and nothing about the
      // refusal is derived from a caught error.
      const caseOrigin = await origin.lock(companyId, candidate.caseId);
      if (
        caseOrigin === null ||
        caseOrigin.classification !== 'proven' ||
        caseOrigin.capability !== 'legacy_booking'
      ) {
        throw forbidden('the case origin does not allow a booking approval to be decided', {
          approvalId: input.approvalId,
          caseId: candidate.caseId,
          origin: caseOrigin?.origin ?? null,
          classification: caseOrigin?.classification ?? null,
          capability: caseOrigin?.capability ?? null,
        });
      }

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
          AND a."caseId" = ${candidate.caseId}::uuid
          AND a."status" = 'pending'
          AND p."companyId" = a."companyId"
          AND p."proposalId" = a."proposalId"
          AND p."caseId" = a."caseId"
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
        if (current.caseId !== candidate.caseId) {
          throw stale('the approval is no longer stored on the case this decision locked', {
            approvalId: input.approvalId,
            caseId: candidate.caseId,
            approvalCaseId: current.caseId,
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
