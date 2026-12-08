/**
 * Company-scoped reads.
 *
 * Every query names the company. A record that belongs to another company is
 * indistinguishable from one that does not exist, so an operator or customer can
 * never confirm the existence of another company's case by probing an id.
 */
import type {
  ActionProposalRecord as ActionProposalRow,
  ApprovalRecord,
  HandoffRecord,
  Operation as OperationRow,
  PolicyDecisionRecord,
  ServiceCase as ServiceCaseRow,
  VerificationRecord,
} from '@prisma/client';

import type {
  ActionProposal,
  Approval,
  Handoff,
  Operation as OperationDocument,
  PolicyDecision,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';

import type { TransactionClient } from './context.js';
import {
  toApproval,
  toConfirmation,
  toHandoff,
  toOperation,
  toPolicyDecision,
  toProposal,
  toServiceCase,
  toVerification,
} from './serialize.js';

export async function readCaseRow(
  tx: TransactionClient,
  companyId: string,
  caseId: string,
): Promise<ServiceCaseRow | null> {
  return tx.serviceCase.findUnique({ where: { companyId_caseId: { companyId, caseId } } });
}

export async function readCase(
  tx: TransactionClient,
  companyId: string,
  caseId: string,
): Promise<ServiceCase | null> {
  const row = await readCaseRow(tx, companyId, caseId);
  if (row === null) return null;
  const [participants, linkedChannels, decisions, operations] = await Promise.all([
    tx.caseParticipant.findMany({ where: { companyId, caseId } }),
    tx.caseLinkedChannel.findMany({ where: { companyId, caseId } }),
    tx.policyDecisionRecord.findMany({ where: { companyId, caseId } }),
    tx.operation.findMany({ where: { companyId, caseId } }),
  ]);
  return toServiceCase(row, { participants, linkedChannels, decisions, operations });
}

export async function readProposalRow(
  tx: TransactionClient,
  companyId: string,
  proposalId: string,
): Promise<ActionProposalRow | null> {
  return tx.actionProposalRecord.findUnique({ where: { companyId_proposalId: { companyId, proposalId } } });
}

export async function readProposal(
  tx: TransactionClient,
  companyId: string,
  proposalId: string,
): Promise<ActionProposal | null> {
  const row = await readProposalRow(tx, companyId, proposalId);
  if (row === null) return null;
  const confirmation =
    row.confirmationId === null
      ? null
      : await tx.confirmationRecord.findFirst({
          where: { companyId, confirmationId: row.confirmationId },
        });
  return toProposal(row, confirmation === null ? null : toConfirmation(confirmation));
}

export async function readOperationRow(
  tx: TransactionClient,
  companyId: string,
  operationId: string,
): Promise<OperationRow | null> {
  return tx.operation.findUnique({ where: { companyId_operationId: { companyId, operationId } } });
}

export async function readOperation(
  tx: TransactionClient,
  companyId: string,
  operationId: string,
): Promise<OperationDocument | null> {
  const row = await readOperationRow(tx, companyId, operationId);
  if (row === null) return null;
  const attempts = await tx.operationAttempt.findMany({ where: { operationId } });
  return toOperation(row, attempts);
}

export async function readVerificationRow(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
): Promise<VerificationRecord | null> {
  return tx.verificationRecord.findUnique({
    where: { companyId_verificationId: { companyId, verificationId } },
  });
}

export async function readVerification(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
): Promise<Verification | null> {
  const row = await readVerificationRow(tx, companyId, verificationId);
  return row === null ? null : toVerification(row);
}

export async function readDecisionRow(
  tx: TransactionClient,
  companyId: string,
  decisionId: string,
): Promise<PolicyDecisionRecord | null> {
  return tx.policyDecisionRecord.findUnique({ where: { companyId_decisionId: { companyId, decisionId } } });
}

export async function readDecision(
  tx: TransactionClient,
  companyId: string,
  decisionId: string,
): Promise<PolicyDecision | null> {
  const row = await readDecisionRow(tx, companyId, decisionId);
  return row === null ? null : toPolicyDecision(row);
}

/** The most recent policy decision recorded for a proposal, if any. */
export async function readLatestDecision(
  tx: TransactionClient,
  companyId: string,
  proposalId: string,
): Promise<PolicyDecision | null> {
  const row = await tx.policyDecisionRecord.findFirst({
    where: { companyId, proposalId },
    orderBy: [{ evaluatedAt: 'desc' }, { decisionId: 'desc' }],
  });
  return row === null ? null : toPolicyDecision(row);
}

export async function readApprovalRow(
  tx: TransactionClient,
  companyId: string,
  approvalId: string,
): Promise<ApprovalRecord | null> {
  return tx.approvalRecord.findFirst({ where: { companyId, approvalId } });
}

export async function readApproval(
  tx: TransactionClient,
  companyId: string,
  approvalId: string,
): Promise<Approval | null> {
  const row = await readApprovalRow(tx, companyId, approvalId);
  return row === null ? null : toApproval(row);
}

/** One approval per proposal: the row bound to the proposal's current digest. */
export async function readApprovalForProposal(
  tx: TransactionClient,
  companyId: string,
  proposalId: string,
): Promise<Approval | null> {
  const row = await tx.approvalRecord.findUnique({ where: { companyId_proposalId: { companyId, proposalId } } });
  return row === null ? null : toApproval(row);
}

export async function readHandoffRow(
  tx: TransactionClient,
  companyId: string,
  handoffId: string,
): Promise<HandoffRecord | null> {
  return tx.handoffRecord.findFirst({ where: { companyId, handoffId } });
}

export async function readHandoff(
  tx: TransactionClient,
  companyId: string,
  handoffId: string,
): Promise<Handoff | null> {
  const row = await readHandoffRow(tx, companyId, handoffId);
  return row === null ? null : toHandoff(row);
}

/** A handoff that currently owns the case, so automated writes must stay paused. */
export async function readActiveHandoff(
  tx: TransactionClient,
  companyId: string,
  caseId: string,
): Promise<Handoff | null> {
  const row = await tx.handoffRecord.findFirst({
    where: { companyId, caseId, status: { in: ['accepted', 'in_progress'] } },
    orderBy: { createdAt: 'desc' },
  });
  return row === null ? null : toHandoff(row);
}
