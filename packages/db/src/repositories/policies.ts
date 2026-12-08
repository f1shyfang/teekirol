/**
 * Company policy versions.
 *
 * A version is immutable once recorded, and `listEffective` returns every version
 * that is enabled at an instant. More than one match for the same action is the
 * "conflicting rules" case the policy evaluator must route to review, and no match
 * is the "missing rule" case; this package stores the versions and does not
 * interpret them.
 */
import type { ActionKind } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { Prisma } from '@prisma/client';

import { actionKindFromDb, actionKindToDb, toDate } from '../contract.js';
import { translatePrismaError } from '../prisma-errors.js';
import { jsonInput, jsonInputOrNull } from '../serialize.js';

export interface PolicyVersionInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly version: string;
  /** Null or omitted means the version applies to every action. */
  readonly action?: ActionKind;
  readonly enabled?: boolean;
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
  readonly config: unknown;
  readonly approvalRequirement?: unknown;
  readonly createdByActorId?: string;
}

export interface PolicyVersionView {
  readonly companyId: string;
  readonly policyId: string;
  readonly version: string;
  readonly action: ActionKind | null;
  readonly enabled: boolean;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly config: unknown;
  readonly approvalRequirement: unknown;
  readonly createdByActorId: string | null;
  readonly createdAt: string;
}

export interface PolicyRepository {
  recordVersion(input: PolicyVersionInput): Promise<PolicyVersionView>;
  findVersion(companyId: string, policyId: string, version: string): Promise<PolicyVersionView | null>;
  /** Every enabled version effective at `at`, optionally for one action. */
  listEffective(companyId: string, at: string, action?: ActionKind): Promise<PolicyVersionView[]>;
  listForCompany(companyId: string, action?: ActionKind): Promise<PolicyVersionView[]>;
}

export function createPolicyRepository(context: RepositoryContext): PolicyRepository {
  const { tx, companyId } = context;

  function view(row: {
    companyId: string;
    policyId: string;
    version: string;
    action: ReturnType<typeof actionKindToDb> | null;
    enabled: boolean;
    effectiveFrom: Date;
    effectiveTo: Date | null;
    config: unknown;
    approvalRequirement: unknown;
    createdByActorId: string | null;
    createdAt: Date;
  }): PolicyVersionView {
    return {
      companyId: row.companyId,
      policyId: row.policyId,
      version: row.version,
      action: row.action === null ? null : actionKindFromDb(row.action),
      enabled: row.enabled,
      effectiveFrom: row.effectiveFrom.toISOString(),
      effectiveTo: row.effectiveTo === null ? null : row.effectiveTo.toISOString(),
      config: row.config,
      approvalRequirement: row.approvalRequirement,
      createdByActorId: row.createdByActorId,
      createdAt: row.createdAt.toISOString(),
    };
  }

  return {
    async recordVersion(input: PolicyVersionInput): Promise<PolicyVersionView> {
      assertCompany(context, input.companyId);
      try {
        const row = await tx.policyVersionRecord.create({
          data: {
            companyId,
            policyId: input.policyId,
            version: input.version,
            action: input.action === undefined ? null : actionKindToDb(input.action),
            enabled: input.enabled ?? true,
            effectiveFrom: toDate(input.effectiveFrom),
            effectiveTo: input.effectiveTo === undefined ? null : toDate(input.effectiveTo),
            config: jsonInput(input.config),
            approvalRequirement:
              input.approvalRequirement === undefined ? Prisma.JsonNull : jsonInputOrNull(input.approvalRequirement),
            createdByActorId: input.createdByActorId ?? null,
          },
        });
        return view(row);
      } catch (error) {
        translatePrismaError(error, 'the policy version already exists for this company', {
          policyId: input.policyId,
          version: input.version,
        });
      }
    },

    async findVersion(
      callCompanyId: string,
      policyId: string,
      version: string,
    ): Promise<PolicyVersionView | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.policyVersionRecord.findUnique({
        where: { companyId_policyId_version: { companyId, policyId, version } },
      });
      return row === null ? null : view(row);
    },

    async listEffective(callCompanyId: string, at: string, action?: ActionKind): Promise<PolicyVersionView[]> {
      assertCompany(context, callCompanyId);
      const instant = toDate(at);
      const rows = await tx.policyVersionRecord.findMany({
        where: {
          companyId,
          enabled: true,
          effectiveFrom: { lte: instant },
          AND: [
            { OR: [{ effectiveTo: null }, { effectiveTo: { gt: instant } }] },
            ...(action === undefined
              ? []
              : [{ OR: [{ action: null }, { action: actionKindToDb(action) }] }]),
          ],
        },
        orderBy: [{ policyId: 'asc' }, { version: 'asc' }],
      });
      return rows.map(view);
    },

    async listForCompany(callCompanyId: string, action?: ActionKind): Promise<PolicyVersionView[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.policyVersionRecord.findMany({
        where: {
          companyId,
          ...(action === undefined
            ? {}
            : { OR: [{ action: null }, { action: actionKindToDb(action) }] }),
        },
        orderBy: [{ policyId: 'asc' }, { version: 'asc' }],
      });
      return rows.map(view);
    },
  };
}
