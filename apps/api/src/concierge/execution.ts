import { randomUUID } from 'node:crypto';

import { isConciergePersistenceError } from '@teekirol/db';
import { resolveGuardSettings } from '@teekirol/guardrails';
import {
  bookingChangeConditionsSchema,
  bookingChangeParametersSchema,
  type BookingConnector,
} from '@teekirol/integrations';
import type {
  ActionKind,
  AuthenticatedActor,
  BookingMutationAuthority,
  CaseRepository,
  ConnectorError,
  ConnectorExecutionResult,
  ConnectorLookupResult,
} from '@teekirol/shared-types';
import {
  ExecutionService,
  HandoffService,
  RecoveryService,
  type DispatchContextRecord,
  type DispatchOutcome,
  type ExecutionCall,
  type ExecutionClock,
  type ExecutionConnectorPort,
  type ExecutionConnectorResolver,
  type EffectFreshnessPort,
  type EffectGuardPort,
  type EffectGuardScope,
  type ExecutionScope,
  type ExecutionStorePort,
  type IdSource,
  type LeaseState,
} from '@teekirol/workflow-engine';

import { mintVerifiedActor } from '../cases/authorization.js';
import { appendDispatchRefusal } from '../guardrails/dispatch-refusal.js';
import type { ConciergeRepositories } from './repositories.js';

/**
 * Adapts the company-scoped store for execution, recovery and handoffs. Policy and lease
 * operations share the transaction used for the dispatch claim or handoff.
 */

export interface ExecutionWiring {
  readonly store: ExecutionStorePort;
  readonly execution: ExecutionService;
  readonly recovery: RecoveryService;
  readonly handoffs: HandoffService;
}

export interface ExecutionWiringOptions {
  readonly repositories: ConciergeRepositories;
  readonly connector: BookingConnector;
  readonly clock: ExecutionClock;
  readonly ids: IdSource;
  readonly claimLeaseMs: number;
  /**
   * The platform effect guard. The real pilot always supplies it: without an audited quote
   * binding and its own decision, no provider write may be issued. A build that leaves it out
   * still enforces the immutable booking ceiling, which is checked in the execution service.
   */
  readonly effectGuard?: EffectGuardPort;
  /**
   * The authoritative re-read taken before each claim or reclaim. Without it a booking change
   * that has a recorded quote binding is blocked, because an unverified quote is not a fresh one.
   */
  readonly freshness?: EffectFreshnessPort;
}

/** What the locked binding check decided. */
type ConnectorBindingDecision =
  | { readonly kind: 'allowed' }
  /** No operation, or one whose stored claim is not the claim this call was assembled from. */
  | { readonly kind: 'unbound' }
  /** An intact binding whose case origin does not reach a booking write. */
  | { readonly kind: 'refused' };

/**
 * The rejection a caller sees when the provider was never asked to write.
 *
 * Both are bounded, fixed sentences: the operation record and the audit event keep the code, so
 * nothing about the origin, the case or the operation crosses into them beyond the refusal.
 */
const UNBOUND_REJECTION: ConnectorError = {
  code: 'operation_binding_mismatch',
  detail: 'the operation binding does not match the requested write',
  retryable: false,
};

const ORIGIN_REFUSAL: ConnectorError = {
  code: 'case_origin_refused',
  detail: 'the case origin does not permit this booking write',
  retryable: false,
};

function connectorPort(
  connector: BookingConnector,
  repositories: ConciergeRepositories,
  clock: ExecutionClock,
): ExecutionConnectorPort {
  return {
    connectorId: connector.connectorId,
    guarantees: connector.guarantees,
    async execute(
      request: ExecutionCall,
      context,
    ): Promise<ConnectorExecutionResult<unknown>> {
      const parameters = bookingChangeParametersSchema.parse(request.parameters);
      // The provider re-checks these atomically with the write. They come from the guard's fresh
      // read, so the write is bound to a quote that is valid now — not to one that merely
      // existed when the customer confirmed.
      const conditions =
        request.conditions === undefined
          ? undefined
          : bookingChangeConditionsSchema.parse(request.conditions);

      // The last fence before the provider: the trusted binding is resolved, held and decided in
      // one transaction of its own. It is committed and released before any provider IO, so a
      // slow backend never holds the case anchor lock, and a refusal commits its own quarantine.
      const decision = await repositories.store.transaction(
        context.companyId,
        async (scope): Promise<ConnectorBindingDecision> => {
          const operationId = context.operationId;
          if (operationId === undefined) return { kind: 'unbound' };

          const binding = await scope.origin.lockOperation(context.companyId, operationId);
          if (binding === null || binding.caseId !== context.caseId) {
            // An operation in this company that is absent, or bound to another case, is answered
            // as unbound: nothing is written against either case and the provider is not called.
            return { kind: 'unbound' };
          }

          // The write is issued from the operation the engine reloaded, so that exact row — not
          // the caller's description of it — must still be the claim behind this call.
          const operation = await scope.operations.findById(context.companyId, operationId);
          if (
            operation === null ||
            operation.caseId !== binding.caseId ||
            operation.operationKey !== context.operationKey ||
            operation.action !== request.action ||
            operation.parametersDigest !== request.parametersDigest
          ) {
            return { kind: 'unbound' };
          }

          let authority: BookingMutationAuthority;
          try {
            authority = await scope.origin.authorizeBookingMutation({
              companyId: context.companyId,
              caseId: binding.caseId,
              purpose: 'dispatch',
              operationId,
              // Stable per operation, so a repeated dispatch reuses its quarantine row.
              targetKey: operationId,
              detectedAt: clock.now(),
            });
          } catch (error) {
            // The store throws only when the operation moved between the binding and the
            // decision. Caught so the transaction can return rather than roll back a quarantine
            // it may have written, and answered as unbound: still no provider call.
            if (
              isConciergePersistenceError(error) &&
              (error.code === 'not_found' || error.code === 'conflict')
            ) {
              return { kind: 'unbound' };
            }
            throw error;
          }

          // A refusal wrote the quarantine row in this transaction. Returning commits it, so the
          // refusal and its evidence survive; a throw would erase them. An intact API, ambiguous
          // or below-ceiling binding is exactly this case: durable refusal, no provider write.
          return authority.allowed ? { kind: 'allowed' } : { kind: 'refused' };
        },
      );

      // Both refusals are reported after the transaction committed, as ordinary rejections: the
      // adapter returns its compiled result union, and no provider call or fallback path exists.
      if (decision.kind === 'unbound') {
        return { status: 'rejected', error: UNBOUND_REJECTION, observedAt: clock.now() };
      }
      if (decision.kind === 'refused') {
        return { status: 'rejected', error: ORIGIN_REFUSAL, observedAt: clock.now() };
      }

      return connector.execute(
        {
          parameters,
          parametersDigest: request.parametersDigest,
          ...(conditions === undefined ? {} : { conditions }),
        },
        context,
      );
    },
    lookupByOperationKey(operationKey, context): Promise<ConnectorLookupResult> {
      return connector.lookupByOperationKey(operationKey, context);
    },
  };
}

export function createExecutionWiring(options: ExecutionWiringOptions): ExecutionWiring {
  const { repositories, connector, clock, ids, claimLeaseMs, effectGuard, freshness } = options;
  const booking = connectorPort(connector, repositories, clock);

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

  const store: ExecutionStorePort = {
    transaction<T>(companyId: string, work: (scope: ExecutionScope) => Promise<T>): Promise<T> {
      return repositories.store.transaction(companyId, async (scope) => {
        const executionScope: ExecutionScope = {
          context: scope.context,
          deliveries: scope.deliveries,
          ownership: scope.ownership,
          audit: scope.audit,
          // The booking-capability fence is the store's own repository, taken from this
          // transaction, so a dispatch decision reads the origin row the case was opened with.
          origin: scope.origin,
          // The dispatch binding is written through the shared capture surface, in this
          // transaction, so it records the instant the claim was won.
          analytics: scope.analytics,
          policy: {
            async current(input) {
              const rows = await scope.policies.listEffective(input.companyId, clock.now(), input.action);
              if (rows.length !== 1) return null;
              return { policyId: rows[0].policyId, version: rows[0].version };
            },
          },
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
            reclaimDispatch: (input) => scope.operations.claimDispatch(input),
            readLease: async ({ companyId, operationId }): Promise<LeaseState> => {
              const row = await scope.operations.readLease(companyId, operationId);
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
            // Keep the token so an already-issued request can still record its result.
            cancelLease: (input) => scope.operations.expireLease({
              companyId: input.companyId,
              operationId: input.operationId,
              cancelledAt: input.cancelledAt,
              claimedBy: `handoff:${input.handoffId ?? input.reason}`.slice(0, 200),
            }),
            recordAttemptResult: (input) => scope.operations.recordAttemptResult(input),
            recordLookup: (input) => scope.operations.recordLookup(input),
          },
          // Guard reads and the decision append share this transaction, so an admitted
          // effect and the claim that issues it cannot diverge.
          guard: {
            readQuoteBinding: (callCompanyId, proposalId) =>
              scope.guard.quotes.find(callCompanyId, proposalId),
            readGuardSettings: (callCompanyId) => scope.guard.settings.readActive(callCompanyId),
            appendGuardDecision: async (decision) => {
              const result = await scope.guard.decisions.append(decision);
              return result.kind;
            },
            latestGuardDecision: (callCompanyId, callLogicalRequestId, stage) =>
              scope.guard.decisions.latest(callCompanyId, callLogicalRequestId, stage),
            // A refused dispatch is recorded here, in the transaction that refused it, under
            // the settings revision in force at that instant. The record links the operation,
            // the proposal and the business decision; no business or provider detail is added.
            recordDispatchRefusal: async (input) => {
              const active = await scope.guard.settings.readActive(input.companyId);
              const settingsRevision = active === null ? 0 : resolveGuardSettings(active).revision;
              return appendDispatchRefusal(scope.guard.decisions, { ...input, settingsRevision });
            },
          } satisfies EffectGuardScope,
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
    clock,
    ids,
    leaseTtlMs: claimLeaseMs,
    ...(effectGuard === undefined ? {} : { effectGuard }),
    ...(freshness === undefined ? {} : { freshness }),
  });
  const recovery = new RecoveryService({ store, execution, clock });
  const handoffs = new HandoffService({ store, clock, ids });

  return { store, execution, recovery, handoffs };
}

/** Stable id source: operation ids and claim tokens come from one generator. */
export const systemIds: IdSource = { uuid: () => randomUUID() };

export const systemClock: ExecutionClock = { now: () => new Date().toISOString() };

export type { DispatchOutcome };
