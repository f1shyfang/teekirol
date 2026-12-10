/**
 * Case storage: the case aggregate, its participants and linked channels, and the
 * documents a case accumulates (proposal, confirmation, decision, approval,
 * handoff, confirmed step).
 *
 * The rules that keep two channels from double-acting live here and in
 * PostgreSQL, not in the caller:
 *
 * - proposals and confirmations share a case lock so a replaced or withdrawn
 *   proposal cannot be confirmed, even when two channels race;
 * - a second confirmation for the same parameters resolves to the first one;
 * - one approval row per proposal, bound to the same digest;
 * - a channel is only linked through a succeeded, unexpired verification of that
 *   same case.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import {
  actionProposalSchema,
  caseConfirmedStepSchema,
  caseSchema,
  caseStatusSchema,
  confirmationSchema,
  handoffSchema,
  parametersDigest,
  policyDecisionSchema,
  approvalSchema,
} from '@teekirol/shared-types';
import type {
  ActionProposal,
  Approval,
  CaseStatus,
  Confirmation,
  Handoff,
  NewCaseOrigin,
  PolicyDecision,
  ServiceCase,
} from '@teekirol/shared-types';
import type { CaseRepository } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import type { CaseListFilter } from '../filters.js';
import { actionKindToDb, parseContract, toDate } from '../contract.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import { readCase, readCaseRow, readProposal, readProposalRow, readApproval } from '../read.js';
import { createCaseOriginRepository } from './origin.js';
import { jsonInput, toConfirmation, toHandoff, toPolicyDecision } from '../serialize.js';

export interface ConciergeCaseRepository extends CaseRepository {
  /** Case ids matching a queue filter, newest activity first. */
  listIds(companyId: string, filter?: CaseListFilter): Promise<string[]>;
}

export function createCaseRepository(context: RepositoryContext): ConciergeCaseRepository {
  const { tx, companyId } = context;
  const origin = createCaseOriginRepository(context);

  async function requireCase(caseId: string): Promise<ServiceCase> {
    const stored = await readCase(tx, companyId, caseId);
    if (stored === null) {
      throw notFound('the case does not exist in this company', { caseId });
    }
    return stored;
  }

  async function lockProposalCase(caseId: string): Promise<void> {
    const rows = await tx.$queryRaw<{ caseId: string }[]>`
      SELECT "caseId" FROM "ServiceCase"
      WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
      FOR NO KEY UPDATE
    `;
    if (rows.length === 0) throw notFound('the case does not exist in this company', { caseId });
  }

  async function supersedeOlderPendingProposals(proposal: {
    caseId: string;
    proposalId: string;
    proposedAt: Date;
  }): Promise<void> {
    // Older releases could leave multiple pending proposals on a case. Keep only
    // the newest actionable proposal, using ID to order timestamp ties in those rows.
    await tx.actionProposalRecord.updateMany({
      where: {
        companyId,
        caseId: proposal.caseId,
        status: { in: ['proposed', 'awaiting_confirmation'] },
        OR: [
          { proposedAt: { lt: proposal.proposedAt } },
          { proposedAt: proposal.proposedAt, proposalId: { lt: proposal.proposalId } },
        ],
      },
      data: { status: 'superseded' },
    });
  }

  return {
    async findById(callCompanyId: string, caseId: string): Promise<ServiceCase | null> {
      assertCompany(context, callCompanyId);
      return readCase(tx, companyId, caseId);
    },

    async listIds(callCompanyId: string, filter: CaseListFilter = {}): Promise<string[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.serviceCase.findMany({
        where: {
          companyId,
          ...(filter.status === undefined ? {} : { status: filter.status }),
          ...(filter.workflow === undefined ? {} : { workflow: filter.workflow }),
          ...(filter.ownerKind === undefined ? {} : { ownerKind: filter.ownerKind }),
        },
        orderBy: [{ updatedAt: 'desc' }, { caseId: 'asc' }],
        take: Math.min(filter.limit ?? 25, 200),
        select: { caseId: true },
      });
      return rows.map((row) => row.caseId);
    },

    async insert(input: ServiceCase, newOrigin: NewCaseOrigin): Promise<ServiceCase> {
      const doc = parseContract(caseSchema, input, 'case');
      assertCompany(context, doc.companyId);

      try {
        await tx.serviceCase.create({
          data: {
            caseId: doc.caseId,
            companyId: doc.companyId,
            status: doc.status,
            workflow: doc.workflow,
            requestSummary: doc.request.summary,
            requestDetails: doc.request.details === undefined ? Prisma.JsonNull : jsonInput(doc.request.details),
            primaryChannel: doc.primaryChannel,
            ownerKind: doc.owner.kind,
            ownerId: doc.owner.ownerId ?? null,
            ownerClaimedAt: doc.owner.claimedAt === undefined ? null : toDate(doc.owner.claimedAt),
            claimVersion: doc.owner.claimVersion,
            automationPaused: doc.owner.automationPaused,
            verificationId: doc.verification.verificationId,
            verificationStatus: doc.verification.status,
            verificationExpiresAt: toDate(doc.verification.expiresAt),
            lastStepId: doc.lastConfirmedStep.stepId,
            lastStep: doc.lastConfirmedStep.step,
            lastStepRecordedAt: toDate(doc.lastConfirmedStep.recordedAt),
            lastStepOperationId: doc.lastConfirmedStep.operationId ?? null,
            createdAt: toDate(doc.createdAt),
            updatedAt: toDate(doc.updatedAt),
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the case could not be created', { caseId: doc.caseId });
      }

      // The case and its trusted origin commit together, so a case can never exist without the
      // ceiling it was created under.
      await origin.recordNewCase({
        caseId: doc.caseId,
        origin: newOrigin,
        classifiedAt: doc.createdAt,
      });

      await tx.caseParticipant.createMany({
        data: doc.participants.map((participant) => ({
          participantId: participant.participantId,
          companyId: doc.companyId,
          caseId: doc.caseId,
          actorId: participant.actorId ?? null,
          role: participant.role,
          channel: participant.channelAddress.channel,
          address: participant.channelAddress.address,
          verifiedAt: participant.verifiedAt === undefined ? null : toDate(participant.verifiedAt),
          verificationId: participant.verificationId ?? null,
        })),
      });

      if (doc.linkedChannels.length > 0) {
        await tx.caseLinkedChannel.createMany({
          data: doc.linkedChannels.map((linked) => ({
            companyId: doc.companyId,
            caseId: doc.caseId,
            channel: linked.channelAddress.channel,
            address: linked.channelAddress.address,
            linkedAt: toDate(linked.linkedAt),
            verificationId: linked.verificationId,
          })),
        });
      }

      return requireCase(doc.caseId);
    },

    async updateStatus(
      callCompanyId: string,
      caseId: string,
      status: CaseStatus,
      updatedAt: string,
    ): Promise<ServiceCase> {
      assertCompany(context, callCompanyId);
      const next = parseContract(caseStatusSchema, status, 'case status');
      const result = await tx.serviceCase.updateMany({
        where: { companyId, caseId },
        data: { status: next, updatedAt: toDate(updatedAt) },
      });
      if (result.count === 0) {
        throw notFound('the case does not exist in this company', { caseId });
      }
      return requireCase(caseId);
    },

    async linkChannel(input): Promise<ServiceCase> {
      assertCompany(context, input.companyId);
      const { caseId, channelAddress, verificationId, linkedAt } = input;

      // The verification requirement is part of the insert: a shared phone number
      // or inbox cannot be attached to a case without a succeeded verification for
      // that case, whatever the caller believes.
      const inserted = await tx.$queryRaw<{ verificationId: string }[]>`
        INSERT INTO "CaseLinkedChannel" ("companyId", "caseId", "channel", "address", "linkedAt", "verificationId")
        SELECT ${companyId}::uuid, ${caseId}::uuid, ${channelAddress.channel}::"Channel",
               ${channelAddress.address}, ${linkedAt}::timestamptz, ${verificationId}::uuid
        WHERE EXISTS (
          SELECT 1 FROM "VerificationRecord" v
          WHERE v."companyId" = ${companyId}::uuid
            AND v."verificationId" = ${verificationId}::uuid
            AND v."caseId" = ${caseId}::uuid
            AND v."status" = 'succeeded'
            AND v."expiresAt" >= ${linkedAt}::timestamptz
        )
        ON CONFLICT ("caseId", "channel", "address") DO NOTHING
        RETURNING "verificationId"
      `;

      const caseRow = await readCaseRow(tx, companyId, caseId);
      if (caseRow === null) {
        throw notFound('the case does not exist in this company', { caseId });
      }

      // The case contract says a linked channel is only reachable through a verified
      // participant, and the case is read as one document by the operator console and the AI
      // service. Record the verification on the participant for this address in the same
      // transaction as the link, and add the participant when the case has none there yet (a
      // second channel joining an existing case).
      const verified = await tx.$executeRaw`
        UPDATE "CaseParticipant"
        SET "actorId" = v."subjectActorId",
            "verificationId" = v."verificationId",
            "verifiedAt" = COALESCE(v."completedAt", ${linkedAt}::timestamptz)
        FROM "VerificationRecord" v
        WHERE "CaseParticipant"."companyId" = ${companyId}::uuid
          AND "CaseParticipant"."caseId" = ${caseId}::uuid
          AND "CaseParticipant"."channel" = ${channelAddress.channel}::"Channel"
          AND "CaseParticipant"."address" = ${channelAddress.address}
          AND v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${verificationId}::uuid
          AND v."status" = 'succeeded'
      `;
      if (verified === 0 && inserted.length === 1) {
        await tx.$executeRaw`
          INSERT INTO "CaseParticipant" (
            "participantId", "companyId", "caseId", "actorId", "role", "channel", "address",
            "verifiedAt", "verificationId"
          )
          SELECT ${randomUUID()}::uuid, ${companyId}::uuid, ${caseId}::uuid,
                 v."subjectActorId", 'customer', ${channelAddress.channel}::"Channel",
                 ${channelAddress.address}, COALESCE(v."completedAt", ${linkedAt}::timestamptz),
                 v."verificationId"
          FROM "VerificationRecord" v
          WHERE v."companyId" = ${companyId}::uuid
            AND v."verificationId" = ${verificationId}::uuid
            AND v."status" = 'succeeded'
        `;
      }

      if (inserted.length === 0) {
        const existing = await tx.caseLinkedChannel.findUnique({
          where: { caseId_channel_address: { caseId, channel: channelAddress.channel, address: channelAddress.address } },
        });
        if (existing === null) {
          throw contractViolation(
            'a channel may only be linked through a succeeded, unexpired verification of the same case',
            { caseId, verificationId },
          );
        }
      }
      return requireCase(caseId);
    },

    async recordProposal(input: ActionProposal): Promise<ActionProposal> {
      const proposal = parseContract(actionProposalSchema, input, 'action proposal');
      assertCompany(context, proposal.companyId);

      if (parametersDigest(proposal.parameters) !== proposal.parametersDigest) {
        throw contractViolation('the proposal digest does not match its parameters', {
          proposalId: proposal.proposalId,
        });
      }
      if (proposal.status === 'confirmed' && proposal.confirmation === undefined) {
        throw contractViolation('a confirmed proposal requires its confirmation record', {
          proposalId: proposal.proposalId,
        });
      }

      await lockProposalCase(proposal.caseId);
      const existing = await readProposalRow(tx, companyId, proposal.proposalId);
      if (existing !== null && (
        existing.parametersDigest !== proposal.parametersDigest ||
        existing.caseId !== proposal.caseId ||
        existing.action !== actionKindToDb(proposal.action)
      )) {
        throw conflict('the proposal id is already used for different parameters', {
          proposalId: proposal.proposalId,
        });
      }

      const withdrawn = proposal.status === 'rejected' || proposal.status === 'superseded' || proposal.status === 'expired';
      if (withdrawn) {
        if (existing === null) {
          throw notFound('the proposal does not exist in this company', { proposalId: proposal.proposalId });
        }
        const updated = await tx.actionProposalRecord.updateMany({
          where: {
            companyId,
            proposalId: proposal.proposalId,
            status: { in: ['proposed', 'awaiting_confirmation'] },
          },
          data: { status: proposal.status },
        });
        if (updated.count !== 0) await supersedeOlderPendingProposals(existing);
      } else if (existing === null) {
        const proposedAt = toDate(proposal.proposedAt);
        const newer = await tx.actionProposalRecord.findFirst({
          where: { companyId, caseId: proposal.caseId, proposedAt: { gt: proposedAt } },
          select: { proposalId: true },
        });
        if (newer !== null) {
          throw conflict('the case already has a newer proposal', { proposalId: proposal.proposalId });
        }

        try {
          await tx.actionProposalRecord.create({
            data: {
              proposalId: proposal.proposalId,
              companyId: proposal.companyId,
              caseId: proposal.caseId,
              workflow: proposal.workflow,
              action: actionKindToDb(proposal.action),
              proposedByKind: proposal.proposedBy.kind,
              proposedByActorId: proposal.proposedBy.actorId ?? null,
              proposedAt,
              parameters: jsonInput(proposal.parameters),
              parametersDigest: proposal.parametersDigest,
              status: proposal.confirmation === undefined ? proposal.status : 'awaiting_confirmation',
            },
          });
        } catch (error) {
          translatePrismaError(error, 'the proposal could not be recorded', { proposalId: proposal.proposalId });
        }

        await tx.actionProposalRecord.updateMany({
          where: {
            companyId,
            caseId: proposal.caseId,
            proposalId: { not: proposal.proposalId },
            status: { in: ['proposed', 'awaiting_confirmation'] },
          },
          data: { status: 'superseded' },
        });
      } else if (existing.status === 'proposed' && proposal.status === 'awaiting_confirmation') {
        await tx.actionProposalRecord.updateMany({
          where: { companyId, proposalId: proposal.proposalId, status: 'proposed' },
          data: { status: 'awaiting_confirmation' },
        });
      }

      if (proposal.confirmation !== undefined) {
        await recordConfirmationInto(proposal.confirmation);
      }

      const stored = await readProposal(tx, companyId, proposal.proposalId);
      if (stored === null) {
        throw contractViolation('the proposal was not persisted', { proposalId: proposal.proposalId });
      }
      return stored;
    },

    async recordConfirmation(input: Confirmation): Promise<Confirmation> {
      return recordConfirmationInto(input);
    },

    async recordDecision(input: PolicyDecision): Promise<PolicyDecision> {
      const decision = parseContract(policyDecisionSchema, input, 'policy decision');
      assertCompany(context, decision.companyId);

      const inserted = await tx.$queryRaw<{ decisionId: string }[]>`
        INSERT INTO "PolicyDecisionRecord" (
          "decisionId", "companyId", "caseId", "proposalId", "action", "evaluatedAt",
          "policyId", "policyVersion", "policyEffectiveFrom", "outcome", "reasonCode",
          "reasonDetail", "parametersDigest", "approvalRequirement", "conflicts"
        )
        SELECT ${decision.decisionId}::uuid, p."companyId", p."caseId", p."proposalId",
               p."action", ${decision.evaluatedAt}::timestamptz,
               ${decision.policy.policyId}, ${decision.policy.version},
               ${decision.policy.effectiveFrom ?? null}::timestamptz,
               ${decision.outcome}::"PolicyOutcome", ${decision.reason.code}::"PolicyReasonCode",
               ${decision.reason.detail}, ${decision.parametersDigest},
               ${decision.approvalRequirement === undefined ? null : JSON.stringify(decision.approvalRequirement)}::jsonb,
               ${decision.conflicts === undefined ? null : JSON.stringify(decision.conflicts)}::jsonb
        FROM "ActionProposalRecord" p
        WHERE p."companyId" = ${companyId}::uuid
          AND p."proposalId" = ${decision.proposalId}::uuid
          AND p."parametersDigest" = ${decision.parametersDigest}
          AND p."action" = ${decision.action}::"ActionKind"
        ON CONFLICT ("decisionId") DO NOTHING
        RETURNING "decisionId"
      `;

      if (inserted.length === 0) {
        const proposal = await readProposalRow(tx, companyId, decision.proposalId);
        if (proposal === null) {
          throw notFound('the proposal does not exist in this company', { proposalId: decision.proposalId });
        }
        if (proposal.parametersDigest !== decision.parametersDigest) {
          throw contractViolation('the decision was evaluated for different parameters than the proposal holds', {
            proposalId: decision.proposalId,
          });
        }
      }

      const stored = await tx.policyDecisionRecord.findUnique({
        where: { companyId_decisionId: { companyId, decisionId: decision.decisionId } },
      });
      if (stored === null) {
        throw conflict('the decision id is already used for a different record', {
          decisionId: decision.decisionId,
        });
      }
      return toPolicyDecision(stored);
    },

    async recordApproval(input: Approval): Promise<Approval> {
      const approval = parseContract(approvalSchema, input, 'approval');
      assertCompany(context, approval.companyId);

      const inserted = await tx.$queryRaw<{ approvalId: string }[]>`
        INSERT INTO "ApprovalRecord" (
          "approvalId", "companyId", "caseId", "proposalId", "decisionId", "parametersDigest",
          "requestedAt", "requestedByKind", "requestedByActorId", "requirement", "status",
          "decidedByActorId", "decidedByRole", "decidedAt", "decisionNote", "authorizationValidUntil"
        )
        SELECT ${approval.approvalId}::uuid, p."companyId", p."caseId", p."proposalId",
               ${approval.decisionId}::uuid, p."parametersDigest",
               ${approval.requestedAt}::timestamptz, ${approval.requestedBy.kind},
               ${approval.requestedBy.actorId ?? null}::uuid, ${JSON.stringify(approval.requirement)}::jsonb,
               ${approval.status}::"ApprovalStatus",
               ${approval.decision?.decidedBy.actorId ?? null}::uuid,
               ${approval.decision?.decidedBy.role ?? null},
               ${approval.decision?.decidedAt ?? null}::timestamptz,
               ${approval.decision?.note ?? null},
               ${approval.authorization?.validUntil ?? null}::timestamptz
        FROM "ActionProposalRecord" p
        WHERE p."companyId" = ${companyId}::uuid
          AND p."proposalId" = ${approval.proposalId}::uuid
          AND p."parametersDigest" = ${approval.parametersDigest}
        ON CONFLICT ("companyId", "proposalId") DO UPDATE SET
          "requestedAt" = EXCLUDED."requestedAt",
          "requestedByKind" = EXCLUDED."requestedByKind",
          "requestedByActorId" = EXCLUDED."requestedByActorId",
          "requirement" = EXCLUDED."requirement",
          "status" = EXCLUDED."status",
          "decidedByActorId" = EXCLUDED."decidedByActorId",
          "decidedByRole" = EXCLUDED."decidedByRole",
          "decidedAt" = EXCLUDED."decidedAt",
          "decisionNote" = EXCLUDED."decisionNote",
          "authorizationValidUntil" = EXCLUDED."authorizationValidUntil"
        RETURNING "approvalId"
      `;

      if (inserted.length === 0) {
        const proposal = await readProposalRow(tx, companyId, approval.proposalId);
        if (proposal === null) {
          throw notFound('the proposal does not exist in this company', { proposalId: approval.proposalId });
        }
        throw contractViolation('an approval must be bound to the proposal parameters it requests', {
          proposalId: approval.proposalId,
          approvalDigest: approval.parametersDigest,
          proposalDigest: proposal.parametersDigest,
        });
      }

      const stored = await readApproval(tx, companyId, inserted[0].approvalId);
      if (stored === null) {
        throw conflict('the approval could not be read back', { approvalId: inserted[0].approvalId });
      }
      return stored;
    },

    async recordHandoff(input: Handoff): Promise<Handoff> {
      const handoff = parseContract(handoffSchema, input, 'handoff');
      assertCompany(context, handoff.companyId);

      try {
        await tx.handoffRecord.createMany({
          skipDuplicates: true,
          data: [{
            handoffId: handoff.handoffId,
            companyId: handoff.companyId,
            caseId: handoff.caseId,
            createdAt: toDate(handoff.createdAt),
            reason: handoff.reason,
            status: handoff.status,
            requestedByKind: handoff.requestedBy.kind,
            requestedByActorId: handoff.requestedBy.actorId ?? null,
            assignedOperatorId: handoff.assignedTo?.operatorId ?? null,
            assignedQueueId: handoff.assignedTo?.queueId ?? null,
            summaryRequest: handoff.summary.request,
            summaryVerificationStatus: handoff.summary.verificationStatus,
            summaryPolicyDecisionId: handoff.summary.policyDecisionId ?? null,
            summaryAttemptedOperationIds: handoff.summary.attemptedOperationIds,
            summaryNextStep: handoff.summary.nextStep,
            automationPaused: handoff.automationPaused,
            acceptedAt: handoff.acceptedAt === undefined ? null : toDate(handoff.acceptedAt),
            completedAt: handoff.completedAt === undefined ? null : toDate(handoff.completedAt),
          }],
        });
      } catch (error) {
        translatePrismaError(error, 'the handoff could not be recorded', {
          handoffId: handoff.handoffId,
        });
      }

      if (handoff.automationPaused) {
        // Pausing automation is part of the handoff transition, so a write cannot
        // be dispatched between the two statements.
        await tx.serviceCase.updateMany({
          where: { companyId, caseId: handoff.caseId },
          data: { automationPaused: true },
        });
      }

      const stored = await tx.handoffRecord.findFirst({ where: { companyId, handoffId: handoff.handoffId } });
      if (stored === null) {
        throw contractViolation('the handoff was not persisted', { handoffId: handoff.handoffId });
      }
      return toHandoff(stored);
    },

    async recordConfirmedStep(input): Promise<ServiceCase> {
      assertCompany(context, input.companyId);
      const step = parseContract(caseConfirmedStepSchema, {
        stepId: input.stepId,
        step: input.step,
        recordedAt: input.recordedAt,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      }, 'confirmed step');

      const result = await tx.serviceCase.updateMany({
        where: { companyId, caseId: input.caseId },
        data: {
          lastStepId: step.stepId,
          lastStep: step.step,
          lastStepRecordedAt: toDate(step.recordedAt),
          lastStepOperationId: step.operationId ?? null,
        },
      });
      if (result.count === 0) {
        throw notFound('the case does not exist in this company', { caseId: input.caseId });
      }
      return requireCase(input.caseId);
    },
  };

  /**
   * Store a confirmation only if it is bound to the proposal's current parameters.
   *
   * `ON CONFLICT` on (company, proposal, digest) makes a second customer tap on
   * another channel resolve to the first confirmation instead of creating a
   * second authorisation.
   */
  async function recordConfirmationInto(input: Confirmation): Promise<Confirmation> {
    const confirmation = parseContract(confirmationSchema, input, 'confirmation');
    const target = await readProposalRow(tx, companyId, confirmation.proposalId);
    if (target === null) {
      throw notFound('the proposal does not exist in this company', { proposalId: confirmation.proposalId });
    }
    await lockProposalCase(target.caseId);
    const proposal = await readProposalRow(tx, companyId, confirmation.proposalId);
    if (proposal === null) {
      throw notFound('the proposal does not exist in this company', {
        proposalId: confirmation.proposalId,
      });
    }
    if (proposal.parametersDigest !== confirmation.parametersDigest) {
      throw contractViolation('the confirmation is bound to different parameters than the proposal holds', {
        proposalId: confirmation.proposalId,
        confirmationDigest: confirmation.parametersDigest,
        proposalDigest: proposal.parametersDigest,
      });
    }
    if (proposal.status !== 'confirmed') {
      if (proposal.status !== 'awaiting_confirmation' && proposal.status !== 'proposed') {
        throw conflict('the proposal is no longer awaiting confirmation', { proposalId: proposal.proposalId });
      }
      const newer = await tx.actionProposalRecord.findFirst({
        where: {
          companyId,
          caseId: proposal.caseId,
          OR: [
            { proposedAt: { gt: proposal.proposedAt } },
            {
              proposedAt: proposal.proposedAt,
              proposalId: { gt: proposal.proposalId },
              status: { in: ['proposed', 'awaiting_confirmation'] },
            },
          ],
        },
        select: { proposalId: true },
      });
      if (newer !== null) {
        throw conflict('the case already has a newer proposal', { proposalId: proposal.proposalId });
      }
    }

    await tx.$queryRaw<{ confirmationId: string }[]>`
      INSERT INTO "ConfirmationRecord" (
        "confirmationId", "companyId", "caseId", "proposalId", "parametersDigest",
        "confirmedByActorId", "confirmedByKind", "confirmedAt", "channel", "materialEffects"
      )
      SELECT ${confirmation.confirmationId}::uuid, p."companyId", p."caseId", p."proposalId",
             p."parametersDigest", ${confirmation.confirmedBy.actorId}::uuid,
             ${confirmation.confirmedBy.kind}, ${confirmation.confirmedAt}::timestamptz,
             ${confirmation.channel}::"Channel", ${JSON.stringify(confirmation.materialEffects)}::jsonb
      FROM "ActionProposalRecord" p
      WHERE p."companyId" = ${companyId}::uuid
        AND p."proposalId" = ${confirmation.proposalId}::uuid
        AND p."parametersDigest" = ${confirmation.parametersDigest}
        AND p."status" IN ('proposed', 'awaiting_confirmation')
      ON CONFLICT ("companyId", "proposalId", "parametersDigest") DO NOTHING
      RETURNING "confirmationId"
    `;

    await tx.$queryRaw`
      UPDATE "ActionProposalRecord"
      SET "confirmationId" = ${confirmation.confirmationId}::uuid, "status" = 'confirmed'
      WHERE "companyId" = ${companyId}::uuid
        AND "proposalId" = ${confirmation.proposalId}::uuid
        AND "parametersDigest" = ${confirmation.parametersDigest}
        AND "status" IN ('proposed', 'awaiting_confirmation')
    `;

    const stored = await tx.confirmationRecord.findUnique({
      where: {
        companyId_proposalId_parametersDigest: {
          companyId,
          proposalId: confirmation.proposalId,
          parametersDigest: confirmation.parametersDigest,
        },
      },
    });
    if (stored === null) {
      throw contractViolation('the confirmation could not be bound to the proposal', {
        proposalId: confirmation.proposalId,
      });
    }
    if (proposal.status !== 'confirmed') await supersedeOlderPendingProposals(proposal);
    return toConfirmation(stored);
  }
}
