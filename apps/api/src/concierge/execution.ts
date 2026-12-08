import { randomUUID } from 'node:crypto';

import { bookingChangeParametersSchema, type BookingConnector } from '@teekirol/integrations';
import type {
  ActionKind,
  AuditEvent,
  AuthenticatedActor,
  CaseRepository,
  ConnectorExecutionResult,
  ConnectorLookupResult,
  Operation,
  OperationStatus,
} from '@teekirol/shared-types';
import { isTerminalOperationStatus, operationKeySchema } from '@teekirol/shared-types';
import {
  ExecutionService,
  HandoffService,
  RecoveryService,
  type CurrentPolicyRecord,
  type DispatchContextRecord,
  type DispatchOutcome,
  type ExecutionCall,
  type ExecutionClock,
  type ExecutionConnectorPort,
  type ExecutionConnectorResolver,
  type ExecutionScope,
  type ExecutionStorePort,
  type IdSource,
  type LeaseState,
  type PolicyRegistryPort,
} from '@teekirol/workflow-engine';

import { mintVerifiedActor } from '../cases/authorization.js';
import type { ConciergeRepositories } from './repositories.js';

/**
 * Reliable execution on top of the merged persistence package.
 *
 * `ExecutionService`, `RecoveryService` and `HandoffService` are used as published. This
 * module supplies the store port they expect: one company-scoped transaction whose scope
 * exposes the case and operation repositories, the dispatch context read inside the claim
 * transaction, and the lease operations PostgreSQL already stores on `Operation`.
 *
 * The two additions B has not published are lease reads and the expired-lease reclaim.
 * They read the columns the schema already has (`claimToken`, `claimExpiresAt`) and call
 * B's conditional `claimDispatch`; no dispatch rule is reimplemented here.
 */

export interface ExecutionWiring {
  readonly store: ExecutionStorePort;
  readonly execution: ExecutionService;
  readonly recovery: RecoveryService;
  readonly handoffs: HandoffService;
  readonly policy: PolicyRegistryPort;
}

interface LeaseRow {
  readonly operationId: string;
  readonly status: OperationStatus;
  readonly claimToken: string | null;
  readonly claimExpiresAt: Date | null;
  readonly claimedBy: string | null;
}

export interface ExecutionWiringOptions {
  readonly repositories: ConciergeRepositories;
  readonly connector: BookingConnector;
  readonly policy: PolicyRegistryPort;
  readonly clock: ExecutionClock;
  readonly ids: IdSource;
  readonly claimLeaseMs: number;
}

function connectorPort(connector: BookingConnector): ExecutionConnectorPort {
  return {
    connectorId: connector.connectorId,
    guarantees: connector.guarantees,
    execute(
      request: ExecutionCall,
      context,
    ): Promise<ConnectorExecutionResult<unknown>> {
      const parameters = bookingChangeParametersSchema.parse(request.parameters);
      return connector.execute(
        { parameters, parametersDigest: request.parametersDigest },
        context,
      );
    },
    lookupByOperationKey(operationKey, context): Promise<ConnectorLookupResult> {
      return connector.lookupByOperationKey(operationKey, context);
    },
  };
}

export function createExecutionWiring(options: ExecutionWiringOptions): ExecutionWiring {
  const { repositories, connector, policy, clock, ids, claimLeaseMs } = options;
  const prisma = repositories.store.prisma;
  const booking = connectorPort(connector);

  const connectors: ExecutionConnectorResolver = {
    forAction(action: ActionKind): ExecutionConnectorPort {
      if (action !== 'booking.update') {
        // No refund or card connector is wired: the pilot has one workflow. Refusing here
        // is deliberate; the composition root never improvises a connector.
        throw new Error(`no connector is configured for ${action}`);
      }
      return booking;
    },
  };

  async function readLeaseRow(companyId: string, operationId: string): Promise<LeaseRow | null> {
    return prisma.operation.findFirst({
      where: { companyId, operationId },
      select: {
        operationId: true,
        status: true,
        claimToken: true,
        claimExpiresAt: true,
        claimedBy: true,
      },
    });
  }

  const store: ExecutionStorePort = {
    transaction<T>(companyId: string, work: (scope: ExecutionScope) => Promise<T>): Promise<T> {
      return repositories.store.transaction(companyId, async (scope) => {
        const executionScope: ExecutionScope = {
          context: scope.context,
          deliveries: scope.deliveries,
          ownership: scope.ownership,
          audit: scope.audit,
          cases: {
            ...(scope.cases as CaseRepository),
            async findProposal(callCompanyId, caseId, proposalId) {
              const proposal = await scope.proposals.findById(callCompanyId, proposalId);
              if (proposal === null || proposal.caseId !== caseId) return null;
              return proposal;
            },
            async recordPendingAction(input) {
              // The case's `pendingActions` projection is derived from the operation rows in
              // @teekirol/db, and the execution layer has just written one inside this same
              // transaction. Re-read the case so its projection reflects the write.
              const serviceCase = await scope.cases.findById(input.companyId, input.caseId);
              if (serviceCase === null) {
                throw new Error(`case ${input.caseId} is not in company ${input.companyId}`);
              }
              return serviceCase;
            },
          },
          operations: {
            findById: (callCompanyId, operationId) => scope.operations.findById(callCompanyId, operationId),
            findByOperationKey: (callCompanyId, operationKey) =>
              scope.operations.findByOperationKey(callCompanyId, operationKey),
            createOperation: (operation) => scope.operations.create(operation),
            claimDispatch: (input) =>
              scope.operations.claimDispatch({
                companyId: input.companyId,
                operationId: input.operationId,
                claimedBy: input.claimedBy,
                claimedAt: input.claimedAt,
                expectedStatus: input.expectedStatus,
              }),
            async reclaimDispatch(input) {
              const row = await readLeaseRow(input.companyId, input.operationId);
              if (row === null) return { kind: 'not_found' };
              if (row.claimToken !== input.expiredClaimToken) {
                return {
                  kind: 'already_claimed',
                  operationId: input.operationId,
                  claimedAt: row.claimExpiresAt?.toISOString() ?? input.claimedAt,
                  claimedBy: row.claimedBy ?? 'unknown',
                };
              }
              if (row.claimExpiresAt !== null && row.claimExpiresAt.getTime() > Date.parse(input.claimedAt)) {
                return {
                  kind: 'already_claimed',
                  operationId: input.operationId,
                  claimedAt: row.claimExpiresAt.toISOString(),
                  claimedBy: row.claimedBy ?? 'unknown',
                };
              }
              return scope.operations.claimDispatch({
                companyId: input.companyId,
                operationId: input.operationId,
                claimedBy: input.claimedBy,
                claimedAt: input.claimedAt,
                expectedStatus: input.expectedStatus,
              });
            },
            readLease: async ({ companyId, operationId }): Promise<LeaseState> => {
              const row = await readLeaseRow(companyId, operationId);
              if (row === null || row.claimToken === null || row.claimExpiresAt === null) {
                return { kind: 'none' };
              }
              const held = row.claimExpiresAt.getTime() > Date.parse(clock.now());
              return {
                kind: held ? 'held' : 'expired',
                claimToken: row.claimToken,
                expiresAt: row.claimExpiresAt.toISOString(),
                claimedBy: row.claimedBy ?? 'unknown',
              };
            },
            cancelLease: async (input): Promise<Operation> => {
              // Expiring the lease is what stops the next dispatch; the request already
              // issued still records its result under the unchanged claim token.
              await prisma.operation.updateMany({
                where: { companyId: input.companyId, operationId: input.operationId },
                data: {
                  claimExpiresAt: new Date(input.cancelledAt),
                  claimedBy: `handoff:${input.handoffId ?? input.reason}`.slice(0, 200),
                },
              });
              const operation = await repositories.operations.findById(input.companyId, input.operationId);
              if (operation === null) {
                throw new Error(`operation ${input.operationId} is not in company ${input.companyId}`);
              }
              return operation;
            },
            recordAttemptResult: (input) => scope.operations.recordAttemptResult(input),
            recordLookup: (input) => scope.operations.recordLookup(input),
          },
          async loadDispatchContext(input): Promise<DispatchContextRecord> {
            let records;
            try {
              records = await scope.operations.loadDispatchRecords(input.companyId, input.operationId);
            } catch {
              return { kind: 'operation_not_found' };
            }
            if (records.verification === null) return { kind: 'actor_not_found' };
            if (records.verification.subjectActorId !== input.actorId) {
              return { kind: 'actor_not_found' };
            }
            const actor: AuthenticatedActor = mintVerifiedActor({
              verification: records.verification,
              authenticatedAt: records.verification.completedAt ?? input.now,
            });
            return {
              kind: 'found',
              context: {
                actor,
                serviceCase: records.serviceCase,
                verification: records.verification,
                proposal: records.proposal,
                operation: records.operation,
                decision: records.decision,
                approval: records.approval,
                handoff: records.handoff,
                now: input.now,
              },
            };
          },
        };
        return work(executionScope);
      });
    },

    listRecoverableOperations: (input) => repositories.operations.findRecoverable(input),
  };

  const execution = new ExecutionService({
    store,
    connectors,
    policy,
    clock,
    ids,
    leaseTtlMs: claimLeaseMs,
  });
  const recovery = new RecoveryService({ store, execution, clock });
  const handoffs = new HandoffService({ store, clock, ids });

  return { store, execution, recovery, handoffs, policy };
}

/** The company's current policy for one action, read inside the dispatch transaction. */
export function createPolicyRegistryPort(
  repositories: ConciergeRepositories,
  clock: ExecutionClock,
): PolicyRegistryPort {
  return {
    async current(input): Promise<CurrentPolicyRecord | null> {
      const rows = await repositories.store.transaction(input.companyId, (scope) =>
        scope.policies.listEffective(input.companyId, clock.now(), input.action),
      );
      if (rows.length !== 1) return null;
      return { policyId: rows[0].policyId, version: rows[0].version };
    },
  };
}

/** Stable id source: operation ids and claim tokens come from one generator. */
export const systemIds: IdSource = { uuid: () => randomUUID() };

export const systemClock: ExecutionClock = { now: () => new Date().toISOString() };

export type { DispatchOutcome };
