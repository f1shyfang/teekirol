/**
 * Operation storage: one logical backend write per operation key, an atomic
 * dispatch claim, attempt history, and reconciliation of an unknown outcome.
 *
 * `claimDispatch` is a single conditional UPDATE. The predicate is the whole
 * decision: expected status, not terminal, not an unknown outcome, automation not
 * paused by a handoff, and no live claim held by another dispatcher. When the
 * predicate matches no row the method reads back why, so a concurrent
 * confirmation on a second channel gets `already_claimed` instead of a second
 * backend call.
 */
import { randomUUID } from 'node:crypto';

import type {
  ClaimOperationDispatchInput,
  DispatchClaim,
  OperationRepository,
  RecordAttemptResultInput,
  RecordLookupInput,
} from '@teekirol/shared-types';
import { isTerminalOperationStatus, operationSchema, reconcileOperation } from '@teekirol/shared-types';
import type {
  ActionProposal,
  Approval,
  Handoff,
  Operation as OperationDocument,
  PolicyDecision,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { actionKindToDb, parseContract } from '../contract.js';
import { claimLost, conflict, contractViolation, isConciergePersistenceError, notFound } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import {
  readActiveHandoff,
  readCase,
  readLatestDecision,
  readOperation,
  readOperationRow,
  readProposal,
  readProposalRow,
  readVerification,
} from '../read.js';
import { toApproval } from '../serialize.js';

/** The records a dispatcher needs, everything except the in-memory actor. */
export interface DispatchRecords {
  readonly serviceCase: ServiceCase;
  readonly operation: OperationDocument;
  readonly proposal: ActionProposal;
  readonly verification: Verification | null;
  readonly decision: PolicyDecision | null;
  readonly approval: Approval | null;
  readonly handoff: Handoff | null;
}

export interface ConciergeOperationRepository extends OperationRepository {
  /** Persist a prepared operation. The operation key is unique per company. */
  create(operation: OperationDocument): Promise<OperationDocument>;
  /** Link the operation to the execution history row that dispatched it. */
  linkExecution(input: { companyId: string; operationId: string; executionId: string | null }): Promise<void>;
  /** Everything `evaluateDispatchGuard` needs, re-read inside the claiming transaction. */
  loadDispatchRecords(companyId: string, operationId: string): Promise<DispatchRecords>;
  claimDispatch(input: ClaimOperationDispatchInput & { expiredClaimToken?: string }): Promise<DispatchClaim>;
  readLease(companyId: string, operationId: string): Promise<{
    claimToken: string | null;
    claimExpiresAt: Date | null;
    claimedBy: string | null;
  } | null>;
  expireLease(input: {
    companyId: string;
    operationId: string;
    cancelledAt: string;
    claimedBy: string;
  }): Promise<OperationDocument>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createOperationRepository(context: RepositoryContext): ConciergeOperationRepository {
  const { tx, companyId } = context;

  return {
    async create(input: OperationDocument): Promise<OperationDocument> {
      const operation = parseContract(operationSchema, input, 'operation');
      assertCompany(context, operation.companyId);

      const proposal = await readProposalRow(tx, companyId, operation.proposalId);
      if (proposal === null) {
        throw notFound('the proposal does not exist in this company', { proposalId: operation.proposalId });
      }
      if (
        proposal.parametersDigest !== operation.parametersDigest ||
        proposal.caseId !== operation.caseId
      ) {
        throw contractViolation('the operation was prepared for different parameters than the proposal holds', {
          operationId: operation.operationId,
          proposalDigest: proposal.parametersDigest,
          operationDigest: operation.parametersDigest,
        });
      }

      try {
        await tx.operation.create({
          data: {
            operationId: operation.operationId,
            companyId: operation.companyId,
            caseId: operation.caseId,
            proposalId: operation.proposalId,
            action: actionKindToDb(operation.action),
            parametersDigest: operation.parametersDigest,
            operationKey: operation.operationKey,
            requestedAt: new Date(operation.requestedAt),
            status: operation.status,
            statusDetail: operation.statusDetail,
            externalReference: operation.externalReference ?? null,
            requiresReconciliation: operation.requiresReconciliation,
            connectorId: operation.connector.connectorId,
            connectorIdempotentWrite: operation.connector.idempotentWrite,
            connectorLookupSupported: operation.connector.lookupSupported,
            lastReconciledAt: operation.lastReconciledAt === undefined ? null : new Date(operation.lastReconciledAt),
            attempts:
              operation.attempts.length === 0
                ? undefined
                : {
                    createMany: {
                      data: operation.attempts.map((attempt) => ({
                        attemptNumber: attempt.attemptNumber,
                        operationKey: attempt.operationKey,
                        startedAt: new Date(attempt.startedAt),
                        finishedAt: attempt.finishedAt === undefined ? null : new Date(attempt.finishedAt),
                        outcome: attempt.outcome,
                      })),
                    },
                  },
          },
        });
      } catch (error) {
        translatePrismaError(
          error,
          'the operation key is already used for another logical write in this company',
          { operationId: operation.operationId, operationKey: operation.operationKey },
        );
      }

      const stored = await readOperation(tx, companyId, operation.operationId);
      if (stored === null) {
        throw contractViolation('the operation was not persisted', { operationId: operation.operationId });
      }
      return stored;
    },

    async findById(callCompanyId: string, operationId: string): Promise<OperationDocument | null> {
      assertCompany(context, callCompanyId);
      return readOperation(tx, companyId, operationId);
    },

    async findByOperationKey(callCompanyId: string, operationKey: string): Promise<OperationDocument | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.operation.findUnique({
        where: { companyId_operationKey: { companyId, operationKey } },
      });
      if (row === null) return null;
      return readOperation(tx, companyId, row.operationId);
    },

    async linkExecution(input): Promise<void> {
      assertCompany(context, input.companyId);
      const result = await tx.operation.updateMany({
        where: { companyId, operationId: input.operationId },
        data: { executionId: input.executionId },
      });
      if (result.count === 0) {
        throw notFound('the operation does not exist in this company', { operationId: input.operationId });
      }
    },

    async loadDispatchRecords(callCompanyId: string, operationId: string): Promise<DispatchRecords> {
      assertCompany(context, callCompanyId);
      const operation = await readOperation(tx, companyId, operationId);
      if (operation === null) {
        throw notFound('the operation does not exist in this company', { operationId });
      }
      const proposal = await readProposal(tx, companyId, operation.proposalId);
      const serviceCase = await readCase(tx, companyId, operation.caseId);
      if (proposal === null || serviceCase === null) {
        throw contractViolation('the operation is not linked to a proposal and case of this company', {
          operationId,
        });
      }
      const [verification, decision, approval, handoff] = await Promise.all([
        readVerification(tx, companyId, serviceCase.verification.verificationId),
        readLatestDecision(tx, companyId, operation.proposalId),
        tx.approvalRecord
          .findUnique({ where: { companyId_proposalId: { companyId, proposalId: operation.proposalId } } })
          .then((row) => (row === null ? null : toApproval(row))),
        readActiveHandoff(tx, companyId, operation.caseId),
      ]);
      return { serviceCase, operation, proposal, verification, decision, approval, handoff };
    },

    async readLease(callCompanyId, operationId) {
      assertCompany(context, callCompanyId);
      return tx.operation.findFirst({
        where: { companyId, operationId },
        select: { claimToken: true, claimExpiresAt: true, claimedBy: true },
      });
    },

    async expireLease(input) {
      assertCompany(context, input.companyId);
      await tx.operation.updateMany({
        where: { companyId, operationId: input.operationId },
        data: { claimExpiresAt: new Date(input.cancelledAt), claimedBy: input.claimedBy },
      });
      const operation = await readOperation(tx, companyId, input.operationId);
      if (operation === null) throw notFound('the operation does not exist in this company', { operationId: input.operationId });
      return operation;
    },

    async claimDispatch(input): Promise<DispatchClaim> {
      assertCompany(context, input.companyId);
      if (!UUID_PATTERN.test(input.operationId)) {
        throw contractViolation('a dispatch claim needs the operation uuid', {
          operationId: input.operationId,
        });
      }

      const claimedAt = new Date(input.claimedAt);
      const expiresAt = new Date(claimedAt.getTime() + context.claimLeaseMs);
      const token = randomUUID();
      const expiredClaimToken = input.expiredClaimToken ?? null;

      const claimed = await tx.$queryRaw<{ operationId: string }[]>`
        WITH candidate AS (
          SELECT o."operationId" AS "operationId"
          FROM "Operation" o
          JOIN "ServiceCase" c
            ON c."companyId" = o."companyId" AND c."caseId" = o."caseId"
          WHERE o."companyId" = ${companyId}::uuid
            AND o."operationId" = ${input.operationId}::uuid
            AND o."status" = ${input.expectedStatus}::"OperationStatus"
            AND o."status" NOT IN ('confirmed', 'rejected', 'failed', 'unknown')
            AND o."statusDetail" <> 'timeout_after_write'
            AND o."requiresReconciliation" = false
            AND (
              ${expiredClaimToken}::uuid IS NULL
              OR (o."claimToken" = ${expiredClaimToken}::uuid AND o."claimExpiresAt" <= ${claimedAt}::timestamptz)
            )
            AND c."ownerKind" = 'automation'
            AND c."automationPaused" = false
            AND NOT EXISTS (
              SELECT 1 FROM "HandoffRecord" h
              WHERE h."companyId" = c."companyId"
                AND h."caseId" = c."caseId"
                AND h."status" IN ('accepted', 'in_progress')
            )
            AND (
              o."status" <> 'in_flight'
              OR (
                o."claimExpiresAt" IS NOT NULL
                AND o."claimExpiresAt" <= ${claimedAt}::timestamptz
                AND NOT EXISTS (
                  SELECT 1 FROM "OperationAttempt" a WHERE a."operationId" = o."operationId"
                )
              )
            )
          FOR UPDATE OF o
        )
        UPDATE "Operation" o
        SET "status" = 'in_flight',
            "statusDetail" = 'dispatched',
            "claimedBy" = ${input.claimedBy},
            "claimedAt" = ${claimedAt}::timestamptz,
            "claimToken" = ${token}::uuid,
            "claimExpiresAt" = ${expiresAt}::timestamptz,
            "updatedAt" = CURRENT_TIMESTAMP
        FROM candidate
        WHERE o."operationId" = candidate."operationId"
        RETURNING o."operationId"
      `;

      if (claimed.length === 1) {
        const operation = await readOperation(tx, companyId, input.operationId);
        if (operation === null) {
          throw notFound('the operation disappeared during the claim', { operationId: input.operationId });
        }
        return { kind: 'claimed', operation, claimToken: token, claimedAt: claimedAt.toISOString() };
      }

      return diagnoseFailedClaim(input.operationId, claimedAt, input.expectedStatus, expiredClaimToken);
    },

    async recordAttemptResult(input: RecordAttemptResultInput): Promise<OperationDocument> {
      assertCompany(context, input.companyId);
      if (input.attempt.attemptNumber < 1) {
        throw contractViolation('attempt numbers start at 1', { attemptNumber: input.attempt.attemptNumber });
      }
      if (input.requiresReconciliation && input.status !== 'unknown' && input.statusDetail !== 'timeout_after_write') {
        throw contractViolation('an operation that requires reconciliation must be unknown or timed out after a write', {
          operationId: input.operationId,
          status: input.status,
          statusDetail: input.statusDetail,
        });
      }
      if (input.status === 'confirmed' && input.requiresReconciliation) {
        throw contractViolation('a confirmed write cannot require reconciliation', {
          operationId: input.operationId,
        });
      }

      try {
        const updated = await tx.$queryRaw<{ operationId: string }[]>`
          WITH claim AS (
            SELECT o."operationId" AS "operationId", o."operationKey" AS "operationKey"
            FROM "Operation" o
            WHERE o."companyId" = ${companyId}::uuid
              AND o."operationId" = ${input.operationId}::uuid
              AND o."claimToken" = ${input.claimToken}::uuid
              AND o."status" = 'in_flight'
          ),
          attempt AS (
            INSERT INTO "OperationAttempt" (
              "operationId", "attemptNumber", "operationKey", "startedAt", "finishedAt", "outcome"
            )
            SELECT claim."operationId", ${input.attempt.attemptNumber}, claim."operationKey",
                   ${input.attempt.startedAt}::timestamptz,
                   ${input.attempt.finishedAt ?? null}::timestamptz,
                   ${input.attempt.outcome}::"OperationAttemptOutcome"
            FROM claim
            WHERE claim."operationKey" = ${input.attempt.operationKey}
            RETURNING "operationId"
          )
          UPDATE "Operation" o
          SET "status" = ${input.status}::"OperationStatus",
              "statusDetail" = ${input.statusDetail}::"OperationStatusDetail",
              "externalReference" = COALESCE(${input.externalReference ?? null}, o."externalReference"),
              "requiresReconciliation" = ${input.requiresReconciliation},
              "updatedAt" = CURRENT_TIMESTAMP
          FROM claim, attempt
          WHERE o."operationId" = claim."operationId"
          RETURNING o."operationId"
        `;

        if (updated.length === 0) {
          throw claimLost('the dispatch claim token no longer owns this operation', {
            operationId: input.operationId,
          });
        }
      } catch (error) {
        if (isConciergePersistenceError(error)) throw error;
        translatePrismaError(error, 'the attempt result could not be recorded', {
          operationId: input.operationId,
          attemptNumber: input.attempt.attemptNumber,
        });
      }

      const stored = await readOperation(tx, companyId, input.operationId);
      if (stored === null) {
        throw notFound('the operation does not exist in this company', { operationId: input.operationId });
      }
      return stored;
    },

    async recordLookup(input: RecordLookupInput): Promise<OperationDocument> {
      assertCompany(context, input.companyId);
      const current = await readOperation(tx, companyId, input.operationId);
      if (current === null) {
        throw notFound('the operation does not exist in this company', { operationId: input.operationId });
      }
      if (isTerminalOperationStatus(current.status)) {
        // A lookup never re-opens a decided operation; re-report the stored outcome.
        return current;
      }

      const reconciled = reconcileOperation(current, {
        found: input.found,
        status: input.status,
        ...(input.externalReference === undefined ? {} : { externalReference: input.externalReference }),
        observedAt: input.observedAt,
      });

      const updated = await tx.$queryRaw<{ operationId: string }[]>`
        UPDATE "Operation" o
        SET "status" = ${reconciled.status}::"OperationStatus",
            "statusDetail" = ${reconciled.statusDetail}::"OperationStatusDetail",
            "externalReference" = ${reconciled.externalReference ?? null},
            "requiresReconciliation" = false,
            "lastReconciledAt" = ${input.observedAt}::timestamptz,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE o."companyId" = ${companyId}::uuid
          AND o."operationId" = ${input.operationId}::uuid
          AND o."status" IN ('unknown', 'in_flight')
        RETURNING o."operationId"
      `;

      if (updated.length === 0) {
        const stored = await readOperation(tx, companyId, input.operationId);
        if (stored === null) {
          throw notFound('the operation does not exist in this company', { operationId: input.operationId });
        }
        if (isTerminalOperationStatus(stored.status)) {
          return stored;
        }
        throw conflict('the operation changed during reconciliation', { operationId: input.operationId });
      }

      if (reconciled.status === 'confirmed' || reconciled.status === 'rejected' || reconciled.status === 'failed') {
        await tx.$queryRaw`
          UPDATE "OperationAttempt"
          SET "outcome" = ${reconciled.status === 'confirmed' ? 'succeeded' : reconciled.status}::"OperationAttemptOutcome"
          WHERE "operationId" = ${input.operationId}::uuid
            AND "outcome" = 'unknown'
            AND "attemptNumber" = (
              SELECT MAX(a."attemptNumber") FROM "OperationAttempt" a
              WHERE a."operationId" = ${input.operationId}::uuid
            )
        `;
      }

      const stored = await readOperation(tx, companyId, input.operationId);
      if (stored === null) {
        throw notFound('the operation does not exist in this company', { operationId: input.operationId });
      }
      return stored;
    },
  };

  /** Explain why the conditional claim matched no row. */
  async function diagnoseFailedClaim(
    operationId: string,
    claimedAt: Date,
    expectedStatus: string,
    expiredClaimToken: string | null,
  ): Promise<DispatchClaim> {
    const operation = await readOperationRow(tx, companyId, operationId);
    if (operation === null) {
      return { kind: 'not_found' };
    }
    const serviceCase = await readCase(tx, companyId, operation.caseId);
    if (serviceCase === null) {
      return {
        kind: 'blocked',
        reason: 'company_mismatch',
        detail: 'the operation references a case that does not exist in this company',
      };
    }
    if (isTerminalOperationStatus(operation.status)) {
      return {
        kind: 'blocked',
        reason: 'terminal_operation',
        detail: `the operation is already ${operation.status}`,
      };
    }
    if (
      operation.status === 'unknown' ||
      operation.statusDetail === 'timeout_after_write' ||
      operation.requiresReconciliation
    ) {
      return {
        kind: 'blocked',
        reason: 'requires_reconciliation',
        detail: 'the previous outcome is unknown; look the operation up before dispatching again',
      };
    }
    if (expiredClaimToken !== null && operation.claimToken !== expiredClaimToken) {
      return {
        kind: 'already_claimed',
        operationId,
        claimedAt: operation.claimedAt?.toISOString() ?? claimedAt.toISOString(),
        claimedBy: operation.claimedBy ?? 'unknown',
      };
    }
    const activeHandoff = await readActiveHandoff(tx, companyId, operation.caseId);
    if (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused || activeHandoff !== null) {
      return {
        kind: 'blocked',
        reason: 'ownership_handoff',
        detail: serviceCase.owner.kind === 'operator'
          ? 'an operator owns the case, so automated writes are paused'
          : 'a handoff has paused automation on this case',
      };
    }
    if (
      operation.claimToken !== null &&
      operation.claimedAt !== null &&
      operation.claimExpiresAt !== null &&
      operation.status === 'in_flight' &&
      operation.claimExpiresAt.getTime() > claimedAt.getTime()
    ) {
      return {
        kind: 'already_claimed',
        operationId: operation.operationId,
        claimedAt: operation.claimedAt.toISOString(),
        claimedBy: operation.claimedBy ?? 'unknown',
      };
    }
    if (operation.status === 'in_flight') {
      const attempts = await tx.operationAttempt.count({ where: { operationId } });
      if (attempts > 0) {
        return {
          kind: 'blocked',
          reason: 'requires_reconciliation',
          detail: 'the claim expired after an attempt was recorded; look the operation up before dispatching again',
        };
      }
    }
    if (operation.status !== expectedStatus) {
      return {
        kind: 'blocked',
        reason: 'requires_reconciliation',
        detail: `the operation is now ${operation.status}; reload it before dispatching`,
      };
    }
    return {
      kind: 'blocked',
      reason: 'requires_reconciliation',
      detail: 'the operation could not be claimed; reload it before dispatching',
    };
  }
}
