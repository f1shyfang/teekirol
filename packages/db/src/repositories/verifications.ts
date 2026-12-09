/**
 * Scoped verification metadata.
 *
 * The secrets of a verification (codes, responses, documents) are never stored:
 * the contract only allows `secretsRecorded: false`, and the row is rejected if it
 * ever says otherwise. `settle` moves a verification from one status to the next
 * conditionally, synchronizes the current case summary, and records the first
 * successful verification milestone while the case is still newly opened.
 */
import type { Verification, VerificationStatus } from '@teekirol/shared-types';
import { verificationSchema } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { actionKindToDb, parseContract, toDate } from '../contract.js';
import { conflict, notFound } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import { readVerification } from '../read.js';
import { toVerification } from '../serialize.js';

export interface SettleVerificationInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The status the caller observed; a concurrent settle loses instead of overwriting. */
  readonly expectedStatus: VerificationStatus;
  /** When spending an attempt, require the observed count and a remaining slot. */
  readonly expectedAttemptsUsed?: number;
  readonly status: VerificationStatus;
  readonly attemptsUsed?: number;
  /**
   * When set, the conditional update also requires `expiresAt > this instant`, so an
   * expired challenge cannot consume an attempt even when two submissions race.
   */
  readonly notExpiredAfter?: string;
  readonly completedAt?: string;
  readonly failureReason?: Verification['failureReason'];
}

export interface VerificationRepository {
  record(verification: Verification): Promise<Verification>;
  findById(companyId: string, verificationId: string): Promise<Verification | null>;
  findForCase(companyId: string, caseId: string): Promise<Verification[]>;
  settle(input: SettleVerificationInput): Promise<Verification>;
}

export function createVerificationRepository(context: RepositoryContext): VerificationRepository {
  const { tx, companyId } = context;

  return {
    async record(input: Verification): Promise<Verification> {
      const verification = parseContract(verificationSchema, input, 'verification');
      assertCompany(context, verification.companyId);

      try {
        await tx.verificationRecord.create({
          data: {
            verificationId: verification.verificationId,
            companyId: verification.companyId,
            caseId: verification.caseId ?? null,
            subjectActorId: verification.subjectActorId,
            workflow: verification.workflow,
            scopeResourceType: verification.scope.resourceType,
            scopeResourceId: verification.scope.resourceId,
            scopeActions: verification.scope.actions.map(actionKindToDb),
            level: verification.level,
            status: verification.status,
            attemptsUsed: verification.attempts.used,
            attemptsLimit: verification.attempts.limit,
            startedAt: toDate(verification.startedAt),
            expiresAt: toDate(verification.expiresAt),
            completedAt: verification.completedAt === undefined ? null : toDate(verification.completedAt),
            failureReason: verification.failureReason ?? null,
            secretsRecorded: false,
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the verification could not be recorded', {
          verificationId: verification.verificationId,
        });
      }

      const stored = await readVerification(tx, companyId, verification.verificationId);
      if (stored === null) {
        throw conflict('the verification was not persisted', { verificationId: verification.verificationId });
      }
      return stored;
    },

    async findById(callCompanyId: string, verificationId: string): Promise<Verification | null> {
      assertCompany(context, callCompanyId);
      return readVerification(tx, companyId, verificationId);
    },

    async findForCase(callCompanyId: string, caseId: string): Promise<Verification[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.verificationRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ startedAt: 'desc' }, { verificationId: 'asc' }],
      });
      return rows.map(toVerification);
    },

    async settle(input: SettleVerificationInput): Promise<Verification> {
      assertCompany(context, input.companyId);

      const updated = await tx.$queryRaw<{ caseId: string | null; expiresAt: Date }[]>`
        UPDATE "VerificationRecord" v
        SET "status" = ${input.status}::"VerificationStatus",
            "attemptsUsed" = COALESCE(${input.attemptsUsed ?? null}::integer, v."attemptsUsed"),
            "completedAt" = ${input.completedAt ?? null}::timestamptz,
            "failureReason" = ${input.failureReason ?? null}
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = ${input.expectedStatus}::"VerificationStatus"
          AND (${input.expectedAttemptsUsed ?? null}::integer IS NULL OR
               (v."attemptsUsed" = ${input.expectedAttemptsUsed ?? null}::integer AND
                v."attemptsUsed" < LEAST(v."attemptsLimit", 3)))
          AND (${input.notExpiredAfter ?? null}::timestamptz IS NULL OR
               v."expiresAt" > ${input.notExpiredAfter ?? null}::timestamptz)
        RETURNING v."caseId", v."expiresAt"
      `;

      if (updated.length === 0) {
        const current = await readVerification(tx, companyId, input.verificationId);
        if (current === null) {
          throw notFound('the verification does not exist in this company', {
            verificationId: input.verificationId,
          });
        }
        throw conflict('the verification changed since it was read', {
          verificationId: input.verificationId,
          expectedStatus: input.expectedStatus,
          currentStatus: current.status,
        });
      }

      const { caseId } = updated[0];
      if (caseId !== null) {
        await tx.$queryRaw`
          UPDATE "ServiceCase" c
          SET "verificationStatus" = ${input.status}::"VerificationStatus",
              "verificationExpiresAt" = ${updated[0].expiresAt}::timestamptz,
              "updatedAt" = CURRENT_TIMESTAMP
          WHERE c."companyId" = ${companyId}::uuid
            AND c."caseId" = ${caseId}::uuid
            AND c."verificationId" = ${input.verificationId}::uuid
        `;

        if (input.status === 'succeeded' && input.completedAt !== undefined) {
          await tx.serviceCase.updateMany({
            where: { companyId, caseId, lastStep: 'request_opened' },
            data: {
              lastStepId: `identity-verified:${input.verificationId}`,
              lastStep: 'identity_verified',
              lastStepRecordedAt: toDate(input.completedAt),
              lastStepOperationId: null,
            },
          });
        }
      }

      const stored = await readVerification(tx, companyId, input.verificationId);
      if (stored === null) {
        throw notFound('the verification does not exist in this company', {
          verificationId: input.verificationId,
        });
      }
      return stored;
    },
  };
}
