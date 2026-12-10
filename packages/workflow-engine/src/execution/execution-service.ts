import {
  buildDispatchAuthorization,
  CONTRACT_VERSION,
  isTerminalOperationStatus,
  isUnknownOutcome,
  operationKeySchema,
  operationSchema,
  planOperationRetry,
} from '@teekirol/shared-types';
import type {
  ActionProposal,
  ConnectorError,
  ConnectorExecutionResult,
  ConnectorLookupResult,
  DispatchBlockReason,
  DispatchContext,
  GuardDecision,
  GuardReasonCode,
  Operation,
  OperationStatus,
  OperationStatusDetail,
  RecordAttemptResultInput,
} from '@teekirol/shared-types';

import { bookingChangeCeilingRefusal } from '../policy/ceiling.js';
import { addMillis, appendAudit, describeError } from './audit.js';
import { bindWorkflowResource } from './binding.js';
import { ExecutionConflictError, ExecutionStateError, ExecutionUnavailableError } from './errors.js';
import { evaluateExecutionGuard } from './guard.js';
import type {
  EffectFreshnessPort,
  EffectGuardPort,
  EffectGuardScope,
  EffectQuoteFreshness,
  ExecutionCall,
  ExecutionClock,
  ExecutionConnectorPort,
  ExecutionConnectorResolver,
  ExecutionScope,
  ExecutionStorePort,
  IdSource,
  PolicyRegistryPort,
} from './ports.js';
import {
  DEFAULT_CASE_STATUS_PROJECTION,
  type CaseStatusProjection,
  type DispatchOutcome,
  type DispatchRequest,
  type PrepareOperationRequest,
  type ReconcileOutcome,
  type ReconcileRequest,
  type RedispatchRequest,
  type ReEvaluationCode,
  type ResourceBinding,
} from './types.js';

/**
 * The bounded ledger code for each coarse business reason a dispatch can be refused on.
 *
 * The coarse reason stays what the caller and the shared records use; the ledger keeps one
 * exact code per rule so a refusal is readable without the free-text detail.
 */
function dispatchRefusalReason(reason: DispatchBlockReason): GuardReasonCode {
  switch (reason) {
    case 'company_mismatch':
      return 'dispatch_scope_mismatch';
    case 'ownership_handoff':
      return 'dispatch_ownership_handoff';
    case 'authority_missing':
      return 'authority_missing';
    case 'verification_expired':
      return 'dispatch_verification_expired';
    case 'confirmation_stale':
      return 'dispatch_confirmation_stale';
    case 'policy_not_allowing':
      return 'dispatch_policy_denied';
    case 'awaiting_approval':
      return 'dispatch_approval_missing';
    case 'terminal_operation':
      return 'dispatch_terminal_operation';
    case 'requires_reconciliation':
      return 'dispatch_reconciliation_required';
  }
}

/**
 * The bounded ledger code for a re-evaluation of the recorded business decision.
 *
 * `null` means the re-evaluation came from the platform guard, which appended its own decision
 * before returning it: recording a second one for the same stop would duplicate the evidence.
 */
function reEvaluationRefusalReason(code: ReEvaluationCode): GuardReasonCode | null {
  switch (code) {
    case 'policy_version_superseded':
      return 'dispatch_policy_superseded';
    case 'policy_registry_changed':
      return 'dispatch_policy_unavailable';
    case 'platform_guard_re_evaluate':
    case 'quote_changed_before_claim':
    case 'quote_unreadable_before_claim':
      return null;
  }
}
export interface ExecutionServiceDependencies {
  readonly store: ExecutionStorePort;
  readonly connectors: ExecutionConnectorResolver;
  /** Local policy source for stores that do not provide a transaction-scoped registry. */
  readonly policy?: PolicyRegistryPort;
  /**
   * Optional platform guard evaluated at every fresh claim and reclaim. When supplied and
   * the scope has no guard records, dispatch blocks rather than proceeding unguarded.
   */
  readonly effectGuard?: EffectGuardPort;
  /**
   * The authoritative re-read taken immediately before a claim or reclaim.
   *
   * A booking change is bound to a quote, and only the provider can say whether that quote is
   * still the authoritative one. The read happens before the claim transaction opens, so no
   * provider call is made while a transaction is held, and the guard compares the result with
   * the recorded binding inside it.
   */
  readonly freshness?: EffectFreshnessPort;
  readonly clock: ExecutionClock;
  readonly ids: IdSource;
  /** How long a dispatch claim stays exclusive before recovery may reclaim it. */
  readonly leaseTtlMs?: number;
  /** Case status projected after each outcome. The composition root may override it. */
  readonly caseStatusProjection?: CaseStatusProjection;
}

const DEFAULT_LEASE_TTL_MS = 30_000;

interface ClaimedDispatch {
  readonly kind: 'claimed';
  readonly claimToken: string;
  readonly claimedAt: string;
  readonly operation: Operation;
  readonly context: DispatchContext;
  readonly connector: ExecutionConnectorPort;
  readonly guaranteedIdempotent: boolean;
  readonly lookupSupported: boolean;
  /** Freshness conditions from the platform guard, re-checked by the provider at the write. */
  readonly conditions?: Readonly<Record<string, unknown>>;
}

/**
 * Orchestrates one backend write and its recovery.
 *
 * The method names and their meaning, for the composition root:
 *
 * - `prepare` records one logical write with a stable operation id and idempotency key.
 *   Calling it again for the same proposal returns the same operation, so a retry or a
 *   second channel never creates a second write.
 * - `dispatch` revalidates identity, authority, ownership, policy, approval, the exact
 *   confirmation and the exact resource, claims the operation atomically, calls the
 *   connector outside the transaction, then records the durable outcome. Each check that
 *   refuses the effect appends its own typed gate decision in the same transaction before the
 *   refusal is returned, so a stopped dispatch is never only a log line.
 * - `redispatchAfterLease` is the only path that repeats a write. It requires the exact
 *   expired lease token, so two recovery workers cannot both dispatch.
 * - `reconcile` asks the provider what happened to an operation key and never writes
 *   unless the provider reports no record at all.
 * - `find` reads one operation inside the company boundary.
 *
 * At-most-once holds under the provider's guarantee: a repeat reuses the operation key,
 * and where the provider neither deduplicates the key nor reports its status, an unknown
 * outcome is left in `pending_review` for a human instead of being retried.
 */
export class ExecutionService {
  private readonly store: ExecutionStorePort;
  private readonly connectors: ExecutionConnectorResolver;
  private readonly policy?: PolicyRegistryPort;
  private readonly effectGuard?: EffectGuardPort;
  private readonly freshness?: EffectFreshnessPort;
  private readonly clock: ExecutionClock;
  private readonly ids: IdSource;
  private readonly leaseTtlMs: number;
  private readonly caseStatusProjection: CaseStatusProjection;

  constructor(dependencies: ExecutionServiceDependencies) {
    this.store = dependencies.store;
    this.connectors = dependencies.connectors;
    this.policy = dependencies.policy;
    this.effectGuard = dependencies.effectGuard;
    this.freshness = dependencies.freshness;
    this.clock = dependencies.clock;
    this.ids = dependencies.ids;
    this.leaseTtlMs = dependencies.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.caseStatusProjection = dependencies.caseStatusProjection ?? DEFAULT_CASE_STATUS_PROJECTION;
  }

  /** The default idempotency key for a confirmed action: stable for its proposal. */
  static operationKeyFor(action: string, proposalId: string): string {
    return `teekirol.${action}.${proposalId}`;
  }

  /**
   * Record the operation for one confirmed proposal. Idempotent on the operation key.
   * Throws `ExecutionConflictError` when the key already belongs to another write and
   * `ExecutionStateError` when the proposal is not recorded on the case.
   */
  async prepare(request: PrepareOperationRequest): Promise<Operation> {
    const requestedAt = this.clock.now();
    const operationKey = operationKeySchema.parse(
      request.operationKey ?? ExecutionService.operationKeyFor(request.action, request.proposalId),
    );

    return this.store.transaction(request.companyId, async (scope) => {
      const existing = await scope.operations.findByOperationKey(request.companyId, operationKey);
      if (existing !== null) {
        return this.assertSameWrite(existing, request);
      }

      const proposal = await scope.cases.findProposal(request.companyId, request.caseId, request.proposalId);
      if (proposal === null) {
        throw new ExecutionStateError(
          `proposal ${request.proposalId} is not recorded on case ${request.caseId}`,
        );
      }
      if (proposal.parametersDigest !== request.parametersDigest || proposal.action !== request.action) {
        throw new ExecutionStateError(
          `the proposal was confirmed for ${proposal.action} ${proposal.parametersDigest}, not the requested parameters`,
        );
      }

      const operation = operationSchema.parse({
        contractVersion: CONTRACT_VERSION,
        operationId: this.ids.uuid(),
        operationKey,
        companyId: request.companyId,
        caseId: request.caseId,
        proposalId: request.proposalId,
        action: request.action,
        parametersDigest: request.parametersDigest,
        requestedAt,
        status: 'pending',
        statusDetail: 'awaiting_dispatch',
        attempts: [],
        requiresReconciliation: false,
        connector: {
          connectorId: request.connectorId,
          idempotentWrite: request.guarantees.idempotentWrite,
          lookupSupported: request.guarantees.lookupSupported,
        },
      });

      return scope.operations.createOperation(operation);
    });
  }

  /** Revalidate, claim and dispatch one operation. */
  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    return this.run(request, { kind: 'claim' });
  }

  /** Repeat a write whose previous lease expired, conditional on that exact lease. */
  async redispatchAfterLease(request: RedispatchRequest): Promise<DispatchOutcome> {
    return this.run(request, { kind: 'reclaim', expiredClaimToken: request.expiredClaimToken });
  }

  /** Read one operation inside its company boundary. */
  async find(companyId: string, operationId: string): Promise<Operation | null> {
    return this.store.transaction(companyId, (scope) => scope.operations.findById(companyId, operationId));
  }

  /**
   * Resolve an ambiguous outcome through the connector's lookup.
   *
   * A confirmed or rejected operation is returned unchanged and the provider is not
   * called again. When the provider cannot report the outcome, the operation stays
   * unknown and is handed to a human: no retry happens on a guess.
   */
  async reconcile(request: ReconcileRequest): Promise<ReconcileOutcome> {
    const current = await this.find(request.companyId, request.operationId);
    if (current === null) return { kind: 'not_found', operationId: request.operationId };
    const interrupted = request.includeInterrupted === true && current.status === 'in_flight';
    if (isTerminalOperationStatus(current.status) || (!this.mustReconcile(current) && !interrupted)) {
      return { kind: 'not_required', operation: current };
    }

    const connector = this.connectors.forAction(current.action);
    if (!connector.guarantees.lookupSupported) {
      await this.recordUnresolved(request.companyId, current, 'lookup_unsupported');
      return { kind: 'pending_review', operation: current, reason: 'lookup_unsupported' };
    }

    const observedAt = this.clock.now();
    let lookup: ConnectorLookupResult;
    try {
      lookup = await connector.lookupByOperationKey(current.operationKey, {
        companyId: current.companyId,
        caseId: current.caseId,
        correlationId: `reconcile:${current.operationId}`,
        operationId: current.operationId,
        operationKey: current.operationKey,
      });
    } catch (error) {
      const unavailable: ConnectorError = {
        code: 'lookup_threw',
        detail: describeError(error),
        retryable: true,
      };
      await this.recordUnresolved(request.companyId, current, 'lookup_unavailable', unavailable);
      return { kind: 'pending_review', operation: current, reason: 'lookup_unavailable', error: unavailable };
    }

    if (lookup.status === 'unavailable') {
      await this.recordUnresolved(request.companyId, current, 'lookup_unavailable', lookup.error);
      return { kind: 'pending_review', operation: current, reason: 'lookup_unavailable', error: lookup.error };
    }

    const reconciled = await this.store.transaction(request.companyId, async (scope) => {
      const recordInput =
        lookup.status === 'found'
          ? {
              companyId: request.companyId,
              operationId: current.operationId,
              observedAt: lookup.observedAt,
              found: true,
              status: lookup.lookup.status,
              ...(lookup.lookup.externalReference === undefined
                ? {}
                : { externalReference: lookup.lookup.externalReference }),
            }
          : {
              companyId: request.companyId,
              operationId: current.operationId,
              observedAt: lookup.observedAt,
              found: false,
              status: 'failed' as OperationStatus,
            };

      const operation = await scope.operations.recordLookup(recordInput);
      await this.projectOutcome(scope, operation, lookup.observedAt);
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: operation.caseId,
        kind: 'operation_reconciled',
        occurredAt: observedAt,
        operationId: operation.operationId,
        details: {
          connectorId: connector.connectorId,
          operationKey: operation.operationKey,
          found: lookup.status === 'found',
          status: operation.status,
          statusDetail: operation.statusDetail,
          ...(operation.externalReference === undefined ? {} : { externalReference: operation.externalReference }),
        },
      });
      return operation;
    });

    return { kind: 'reconciled', operation: reconciled, lookup };
  }

  /**
   * The authoritative read for one claim, taken before the transaction opens.
   *
   * A reader that throws is `unavailable`, never an implicit allow: the guard still runs and
   * records its own block, so an outage cannot look like a fresh quote. The detail is fixed so
   * no provider message can reach a stored decision.
   */
  private async observeFreshness(
    request: DispatchRequest,
    now: string,
  ): Promise<EffectQuoteFreshness> {
    if (this.freshness === undefined) return { kind: 'not_read' };
    try {
      return await this.freshness.observe({
        companyId: request.companyId,
        operationId: request.operationId,
        now,
      });
    } catch {
      return {
        kind: 'unavailable',
        code: 'quote_unavailable',
        detail: 'the authoritative booking read failed before the claim',
      };
    }
  }

  /** True when an operation may not be dispatched again until its outcome is known. */
  private mustReconcile(operation: Operation): boolean {
    return isUnknownOutcome(operation) || operation.requiresReconciliation;
  }

  private async run(
    request: DispatchRequest,
    claimMode: { kind: 'claim' } | { kind: 'reclaim'; expiredClaimToken: string },
  ): Promise<DispatchOutcome> {
    const now = this.clock.now();
    const leaseExpiresAt = addMillis(now, this.leaseTtlMs);

    // The authoritative read is taken outside the claim transaction. A reader that is absent is
    // reported as `not_read`, which the guard treats as a block for a booked change rather than
    // as permission: the immutable ceiling below is enforced either way.
    const freshness = await this.observeFreshness(request, now);

    const claimed = await this.store.transaction<DispatchOutcome | ClaimedDispatch>(request.companyId, async (scope) => {
      const loaded = await scope.loadDispatchContext({
        companyId: request.companyId,
        operationId: request.operationId,
        actorId: request.actorId,
        now,
      });
      if (loaded.kind !== 'found') {
        return this.missingContext(request.operationId, loaded.kind);
      }
      const context = loaded.context;

      // The absolute platform ceiling is enforced here as well as at evaluation, because a
      // direct dispatch or lease reclaim can reach this point with no platform guard port
      // injected. Nothing above the ceiling can be written by any build.
      const ceiling = bookingChangeCeilingRefusal(context.proposal);
      if (ceiling !== null) {
        await appendAudit(scope.audit, this.ids, this.clock, {
          companyId: request.companyId,
          caseId: context.serviceCase.caseId,
          kind: 'operation_result_recorded',
          occurredAt: now,
          actorId: request.actorId,
          operationId: context.operation.operationId,
          details: {
            outcome: 'blocked',
            code: 'booking_ceiling_refused',
            reason: 'policy_not_allowing',
            dispatchAttempted: false,
          },
        });
        await this.recordRefusal(scope, context, ceiling.reason, now);
        return {
          kind: 'blocked',
          operationId: context.operation.operationId,
          block: {
            code: 'booking_ceiling_refused',
            reason: 'policy_not_allowing',
            detail: ceiling.detail,
          },
        };
      }

      // The connector's live guarantee decides what a repeat can do. A provider that now
      // offers less than the operation was prepared with is a registry change: re-evaluate.
      const connector = this.connectors.forAction(context.operation.action);
      if (
        (context.operation.connector.idempotentWrite && !connector.guarantees.idempotentWrite) ||
        (context.operation.connector.lookupSupported && !connector.guarantees.lookupSupported)
      ) {
        await appendAudit(scope.audit, this.ids, this.clock, {
          companyId: request.companyId,
          caseId: context.serviceCase.caseId,
          kind: 'operation_result_recorded',
          occurredAt: now,
          actorId: request.actorId,
          operationId: context.operation.operationId,
          details: { outcome: 're_evaluate', code: 'policy_registry_changed', connectorId: connector.connectorId },
        });
        await this.recordRefusal(scope, context, 'dispatch_connector_weakened', now);
        return {
          kind: 're_evaluate',
          operationId: context.operation.operationId,
          code: 'policy_registry_changed',
          detail: 'the connector now offers weaker guarantees than this operation was prepared with',
        };
      }

      const registry = scope.policy ?? this.policy;
      if (registry === undefined) throw new ExecutionStateError('no dispatch policy registry is configured');
      const policy = await registry.current({
        companyId: request.companyId,
        action: context.proposal.action,
      });
      const binding = bindWorkflowResource(
        context.proposal.workflow,
        context.proposal.action,
        context.proposal.parameters,
      );
      const verdict = evaluateExecutionGuard({ context, binding, policy });

      if (verdict.kind === 'blocked') {
        await appendAudit(scope.audit, this.ids, this.clock, {
          companyId: request.companyId,
          caseId: context.serviceCase.caseId,
          kind: 'operation_result_recorded',
          occurredAt: now,
          actorId: request.actorId,
          operationId: context.operation.operationId,
          details: {
            outcome: 'blocked',
            code: verdict.block.code,
            reason: verdict.block.reason,
            detail: verdict.block.detail,
            dispatchAttempted: false,
          },
        });
        await this.recordRefusal(scope, context, dispatchRefusalReason(verdict.block.reason), now);
        return { kind: 'blocked', operationId: context.operation.operationId, block: verdict.block };
      }
      if (verdict.kind === 're_evaluate') {
        await appendAudit(scope.audit, this.ids, this.clock, {
          companyId: request.companyId,
          caseId: context.serviceCase.caseId,
          kind: 'operation_result_recorded',
          occurredAt: now,
          actorId: request.actorId,
          operationId: context.operation.operationId,
          details: { outcome: 're_evaluate', code: verdict.code, detail: verdict.detail, dispatchAttempted: false },
        });
        const refusalReason = reEvaluationRefusalReason(verdict.code);
        if (refusalReason !== null) await this.recordRefusal(scope, context, refusalReason, now);
        return {
          kind: 're_evaluate',
          operationId: context.operation.operationId,
          code: verdict.code,
          detail: verdict.detail,
        };
      }

      // The platform guard runs inside this transaction, after the business policy verdict
      // and before any claim. Its decision commits with the claim.
      let guardConditions: Readonly<Record<string, unknown>> | undefined;
      // An allow is staged, not recorded: it is the evidence of the claim below, so it is
      // appended after that claim is won, in this same transaction.
      let guardAllow:
        | { readonly scope: EffectGuardScope; readonly decision: GuardDecision }
        | undefined;
      if (this.effectGuard !== undefined) {
        const guardScope = scope.guard;
        if (guardScope === undefined) {
          await appendAudit(scope.audit, this.ids, this.clock, {
            companyId: request.companyId,
            caseId: context.serviceCase.caseId,
            kind: 'operation_result_recorded',
            occurredAt: now,
            actorId: request.actorId,
            operationId: context.operation.operationId,
            details: {
              outcome: 'blocked',
              code: 'guard_unavailable',
              reason: 'guard_scope_missing',
              dispatchAttempted: false,
            },
          });
          return {
            kind: 'blocked',
            operationId: context.operation.operationId,
            block: {
              code: 'guard_unavailable',
              reason: 'policy_not_allowing',
              detail: 'the dispatch transaction has no guard records, so no write may be issued',
            },
          };
        }
        const guardVerdict = await this.effectGuard.authorize(
          {
            companyId: request.companyId,
            caseId: context.serviceCase.caseId,
            operationId: context.operation.operationId,
            operationKey: context.operation.operationKey,
            proposal: context.proposal,
            ...(context.decision === null
              ? {}
              : { businessDecisionId: context.decision.decisionId }),
            actorId: request.actorId,
            now,
            freshness,
          },
          guardScope,
        );
        if (guardVerdict.kind !== 'allow') {
          await appendAudit(scope.audit, this.ids, this.clock, {
            companyId: request.companyId,
            caseId: context.serviceCase.caseId,
            kind: 'operation_result_recorded',
            occurredAt: now,
            actorId: request.actorId,
            operationId: context.operation.operationId,
            details: {
              outcome: guardVerdict.kind === 'block' ? 'blocked' : 're_evaluate',
              code: guardVerdict.code,
              ...(guardVerdict.decisionId === undefined
                ? {}
                : { guardDecisionId: guardVerdict.decisionId }),
              dispatchAttempted: false,
            },
          });
          if (guardVerdict.kind === 'block') {
            return {
              kind: 'blocked',
              operationId: context.operation.operationId,
              block: {
                code: 'guard_blocked',
                reason: 'policy_not_allowing',
                detail: `platform guard ${guardVerdict.code}: ${guardVerdict.detail}`,
              },
            };
          }
          return {
            kind: 're_evaluate',
            operationId: context.operation.operationId,
            // The guard's own code travels unchanged: a stopped claim that left no provider
            // request behind is a different situation from a superseded decision, and the
            // channel that reads this outcome has to be able to say which one it was.
            code: guardVerdict.code,
            detail: `platform guard ${guardVerdict.code}: ${guardVerdict.detail}`,
          };
        }
        guardConditions = guardVerdict.conditions;
        if (guardVerdict.pendingDecision !== undefined) {
          guardAllow = { scope: guardScope, decision: guardVerdict.pendingDecision };
        }
      }

      const claim =
        claimMode.kind === 'reclaim'
          ? await scope.operations.reclaimDispatch({
              companyId: request.companyId,
              operationId: context.operation.operationId,
              claimedBy: request.actorId,
              claimedAt: now,
              expectedStatus: context.operation.status,
              expiredClaimToken: claimMode.expiredClaimToken,
              leaseExpiresAt,
            })
          : await scope.operations.claimDispatch({
              companyId: request.companyId,
              operationId: context.operation.operationId,
              claimedBy: request.actorId,
              claimedAt: now,
              expectedStatus: context.operation.status,
              leaseExpiresAt,
            });

      if (claim.kind === 'not_found') {
        return { kind: 'not_found', operationId: request.operationId };
      }
      if (claim.kind === 'already_claimed') {
        await appendAudit(scope.audit, this.ids, this.clock, {
          companyId: request.companyId,
          caseId: context.serviceCase.caseId,
          kind: 'operation_claimed',
          occurredAt: now,
          actorId: request.actorId,
          operationId: context.operation.operationId,
          details: {
            claim: 'already_claimed',
            claimedBy: claim.claimedBy,
            claimedAt: claim.claimedAt,
            duplicateConfirmation: true,
          },
        });
        return {
          kind: 'concurrent_dispatch',
          operationId: context.operation.operationId,
          claimedBy: claim.claimedBy,
          claimedAt: claim.claimedAt,
        };
      }
      if (claim.kind === 'blocked') {
        // The conditional claim itself refused the transition. That is a platform failure the
        // transaction can still name, so it takes its own decision before the refusal.
        await this.recordRefusal(scope, context, dispatchRefusalReason(claim.reason), now);
        return {
          kind: 'blocked',
          operationId: context.operation.operationId,
          block: { code: 'contract_guard', reason: claim.reason, detail: claim.detail },
        };
      }

      // The claim is won. Only now is the allow that admits it appended, so a claim the store
      // refused leaves no admitted effect behind and a ledger fault rolls the claim back.
      if (guardAllow !== undefined) {
        let appended: 'appended' | 'duplicate' | 'conflict';
        try {
          appended = await guardAllow.scope.appendGuardDecision(guardAllow.decision);
        } catch {
          throw new ExecutionUnavailableError(
            'the decision that admits this dispatch could not be recorded',
          );
        }
        if (appended === 'conflict') {
          // A different decision already holds this operation's effect slot: the ledger and this
          // attempt disagree, so the claim is rolled back rather than issued unrecorded.
          throw new ExecutionStateError(
            'the guard decision for this dispatch is not the one the ledger holds',
          );
        }
      }

      const operation = claim.operation;
      // Analytics observes the binding this guard just proved, in the same transaction as
      // the claim: the actor and subject, the confirmation instant and this dispatch
      // instant, the policy revision, the operation key and the resource. It is a record of
      // what was authorised, not a second authorisation decision.
      //
      // The confirmation instant is read from the record written when the customer
      // confirmed. If that record is missing, or it does not prove this confirmation, no
      // binding is written: the dispatch proceeds exactly as before, and the missing proof
      // stays missing instead of being manufactured from the case's current summary.
      if (
        scope.analytics !== undefined &&
        context.verification !== null &&
        context.decision !== null &&
        context.proposal.confirmation !== undefined &&
        binding.kind === 'bound'
      ) {
        const confirmation = context.proposal.confirmation;
        const confirmationBinding = await scope.analytics.confirmationBindings.find({
          companyId: request.companyId,
          proposalId: context.proposal.proposalId,
          parametersDigest: confirmation.parametersDigest,
        });
        if (confirmationBinding !== null) {
          await scope.analytics.dispatchAuthorizations.record(
            buildDispatchAuthorization({
              authorizationId: this.ids.uuid(),
              actor: context.actor,
              serviceCase: context.serviceCase,
              proposal: context.proposal,
              operation,
              verification: context.verification,
              confirmationBinding,
              decision: context.decision,
              ...(context.approval === null ? {} : { approvalId: context.approval.approvalId }),
              resource: { type: binding.resourceType, id: binding.resourceId },
              permittedActions: context.verification.scope.actions,
              claimToken: claim.claimToken,
              dispatchAt: claim.claimedAt,
              recordedAt: now,
            }),
          );
        }
      }
      const attemptNumber = operation.attempts.length + 1;
      await scope.cases.recordPendingAction({
        companyId: request.companyId,
        caseId: operation.caseId,
        operationId: operation.operationId,
        action: operation.action,
        status: 'in_flight',
        requiresReconciliation: false,
        updatedAt: now,
      });
      await scope.cases.updateStatus(request.companyId, operation.caseId, 'awaiting_backend', now);
      await scope.cases.recordConfirmedStep({
        companyId: request.companyId,
        caseId: operation.caseId,
        stepId: `dispatch-${attemptNumber}`,
        step: 'dispatched',
        recordedAt: now,
        operationId: operation.operationId,
      });
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: operation.caseId,
        kind: 'operation_claimed',
        occurredAt: now,
        actorId: request.actorId,
        operationId: operation.operationId,
        details: {
          claim: 'claimed',
          operationKey: operation.operationKey,
          attemptNumber,
          leaseExpiresAt,
        },
      });
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: operation.caseId,
        kind: 'operation_dispatched',
        occurredAt: now,
        actorId: request.actorId,
        operationId: operation.operationId,
        details: { operationKey: operation.operationKey, attemptNumber, connectorId: connector.connectorId },
      });

      return {
        kind: 'claimed',
        claimToken: claim.claimToken,
        claimedAt: claim.claimedAt,
        operation,
        context,
        connector,
        guaranteedIdempotent: context.operation.connector.idempotentWrite && connector.guarantees.idempotentWrite,
        lookupSupported: context.operation.connector.lookupSupported && connector.guarantees.lookupSupported,
        // The provider re-checks these atomically with the write. They were produced by the
        // guard from the fresh read, so the write is bound to a quote that is valid now.
        ...(guardConditions === undefined ? {} : { conditions: guardConditions }),
      };
    });

    if (claimed.kind !== 'claimed') return claimed;

    // A handoff may have taken the case between the claim and this line. Re-read the
    // lease, so no request is issued once an operator owns the case.
    const lease = await this.store.transaction(request.companyId, (scope) =>
      scope.operations.readLease({ companyId: request.companyId, operationId: request.operationId }),
    );
    if (lease.kind === 'cancelled') {
      await this.recordInterruption(request, claimed, lease.handoffId, lease.reason);
      return {
        kind: 'handoff_interrupted',
        operation: claimed.operation,
        ...(lease.handoffId === undefined ? {} : { handoffId: lease.handoffId }),
        reason: lease.reason,
      };
    }
    if (lease.kind !== 'held' || lease.claimToken !== claimed.claimToken) {
      await this.recordInterruption(request, claimed, undefined, `dispatching lease is ${lease.kind}`);
      return { kind: 'lease_lost', operation: claimed.operation };
    }

    const call: ExecutionCall = {
      action: claimed.context.proposal.action,
      parameters: claimed.context.proposal.parameters,
      parametersDigest: claimed.context.proposal.parametersDigest,
      ...(claimed.conditions === undefined ? {} : { conditions: claimed.conditions }),
    };

    let result: ConnectorExecutionResult<unknown>;
    try {
      result = await claimed.connector.execute(call, {
        companyId: request.companyId,
        caseId: claimed.context.serviceCase.caseId,
        correlationId: request.correlationId,
        operationId: claimed.operation.operationId,
        operationKey: claimed.operation.operationKey,
      });
    } catch (error) {
      // A thrown call is ambiguous, never a rejection: the request may have been applied.
      result = {
        status: 'unknown',
        observedAt: this.clock.now(),
        reason: 'transport',
        error: { code: 'connector_threw', detail: describeError(error), retryable: false },
      };
    }

    return this.recordResult(request, claimed, result);
  }

  private missingContext(operationId: string, kind: string): DispatchOutcome {
    if (kind === 'operation_not_found') {
      return { kind: 'not_found', operationId };
    }
    return {
      kind: 'blocked',
      operationId,
      block: {
        code: 'contract_guard',
        reason: 'company_mismatch',
        detail: `the dispatch context is incomplete: ${kind}`,
      },
    };
  }

  /**
   * Append the gate result for one refusal, before the caller is told about it.
   *
   * The trusted scope is already resolved at every call site — company, case, proposal and
   * operation — so the record names them and the bounded reason, never the business detail or
   * a provider answer. A build whose store exposes no decision ledger cannot record anything
   * and keeps its previous behaviour; where the ledger exists, a refusal that cannot be
   * recorded is not returned at all: the attempt fails retryably, nothing is claimed and
   * nothing is written. A sequence that already holds another decision is a state fault, not a
   * retry: the refusal is left unacknowledged for an operator.
   */
  private async recordRefusal(
    scope: ExecutionScope,
    context: DispatchContext,
    reasonCode: GuardReasonCode,
    occurredAt: string,
  ): Promise<void> {
    const guard = scope.guard;
    if (guard === undefined) return;

    let recorded;
    try {
      recorded = await guard.recordDispatchRefusal({
        companyId: context.serviceCase.companyId,
        caseId: context.serviceCase.caseId,
        proposalId: context.proposal.proposalId,
        operationId: context.operation.operationId,
        action: context.proposal.action,
        reasonCode,
        ...(context.decision === null ? {} : { businessDecisionId: context.decision.decisionId }),
        occurredAt,
      });
    } catch {
      throw new ExecutionUnavailableError('the dispatch decision ledger is unavailable');
    }
    if (recorded.kind === 'conflict') {
      throw new ExecutionStateError('another decision already holds this dispatch refusal');
    }
  }

  private async recordInterruption(
    request: DispatchRequest,
    claimed: ClaimedDispatch,
    handoffId: string | undefined,
    reason: string,
  ): Promise<void> {
    const now = this.clock.now();
    await this.store.transaction(request.companyId, async (scope) => {
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: claimed.context.serviceCase.caseId,
        kind: 'operation_result_recorded',
        occurredAt: now,
        actorId: request.actorId,
        operationId: claimed.operation.operationId,
        details: {
          outcome: 'not_dispatched',
          reason,
          ...(handoffId === undefined ? {} : { handoffId }),
          operationKey: claimed.operation.operationKey,
        },
      });
    });
  }

  private async recordResult(
    request: DispatchRequest,
    claimed: ClaimedDispatch,
    result: ConnectorExecutionResult<unknown>,
  ): Promise<DispatchOutcome> {
    const attemptNumber = claimed.operation.attempts.length + 1;
    const startedAt = claimed.claimedAt;

    const mapped = mapExecutionResult(result, claimed.lookupSupported, claimed.guaranteedIdempotent);

    const operation = await this.store.transaction(request.companyId, async (scope) => {
      const recordInput: RecordAttemptResultInput = {
        companyId: request.companyId,
        operationId: claimed.operation.operationId,
        claimToken: claimed.claimToken,
        attempt: {
          attemptNumber,
          operationKey: claimed.operation.operationKey,
          startedAt,
          finishedAt: result.observedAt,
          outcome: mapped.attemptOutcome,
        },
        status: mapped.status,
        statusDetail: mapped.statusDetail,
        ...(mapped.externalReference === undefined ? {} : { externalReference: mapped.externalReference }),
        requiresReconciliation: mapped.requiresReconciliation,
      };
      const recorded = await scope.operations.recordAttemptResult(recordInput);

      await this.projectOutcome(scope, recorded, result.observedAt);
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: recorded.caseId,
        kind: 'operation_result_recorded',
        occurredAt: result.observedAt,
        actorId: request.actorId,
        operationId: recorded.operationId,
        details: {
          connectorId: recorded.connector.connectorId,
          operationKey: recorded.operationKey,
          attemptNumber,
          status: recorded.status,
          statusDetail: recorded.statusDetail,
          requiresReconciliation: recorded.requiresReconciliation,
          ...(recorded.externalReference === undefined ? {} : { externalReference: recorded.externalReference }),
          ...(mapped.errorCode === undefined ? {} : { errorCode: mapped.errorCode }),
          ...(mapped.unknownReason === undefined ? {} : { unknownReason: mapped.unknownReason }),
        },
      });
      return recorded;
    });

    switch (mapped.outcomeKind) {
      case 'confirmed': {
        const externalReference = mapped.externalReference ?? '';
        if (result.status === 'confirmed' && result.data !== undefined) {
          return { kind: 'confirmed', operation, externalReference, data: result.data as Record<string, unknown> };
        }
        return { kind: 'confirmed', operation, externalReference };
      }
      case 'rejected':
        return { kind: 'rejected', operation, error: mapped.error as ConnectorError };
      case 'failed':
        return { kind: 'failed', operation, error: mapped.error as ConnectorError, retry: planOperationRetry(operation) };
      case 'unknown':
        return {
          kind: 'unknown',
          operation,
          reason: mapped.unknownReason ?? 'transport',
          nextStep: planOperationRetry(operation).retry === 'reconcile_first' ? 'lookup' : 'manual_review',
        };
    }
  }

  /**
   * Keep the case readable from the operation: pending action, confirmed step and status.
   * The status is only moved while automation owns the case; a handoff that landed during
   * the call keeps its own state and the recorded outcome stays visible to the operator.
   */
  private async projectOutcome(scope: ExecutionScope, operation: Operation, observedAt: string): Promise<void> {
    await scope.cases.recordPendingAction({
      companyId: operation.companyId,
      caseId: operation.caseId,
      operationId: operation.operationId,
      action: operation.action,
      status: operation.status,
      requiresReconciliation: operation.requiresReconciliation,
      updatedAt: observedAt,
    });

    if (operation.status === 'confirmed') {
      await scope.cases.recordConfirmedStep({
        companyId: operation.companyId,
        caseId: operation.caseId,
        stepId: `outcome-${operation.operationId}`,
        step: 'outcome_confirmed',
        recordedAt: observedAt,
        operationId: operation.operationId,
      });
    }

    const serviceCase = await scope.cases.findById(operation.companyId, operation.caseId);
    if (serviceCase === null) return;
    const automationOwnsCase =
      serviceCase.owner.kind === 'automation' &&
      !serviceCase.owner.automationPaused &&
      serviceCase.status !== 'handed_off';
    if (!automationOwnsCase) return;

    const statusKey = projectionKey(operation);
    if (statusKey === null) return;
    await scope.cases.updateStatus(operation.companyId, operation.caseId, this.caseStatusProjection[statusKey], observedAt);
  }

  private async recordUnresolved(
    companyId: string,
    operation: Operation,
    reason: 'lookup_unsupported' | 'lookup_unavailable',
    error?: ConnectorError,
  ): Promise<void> {
    const occurredAt = this.clock.now();
    await this.store.transaction(companyId, async (scope) => {
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId,
        caseId: operation.caseId,
        kind: 'operation_reconciled',
        occurredAt,
        operationId: operation.operationId,
        details: {
          resolved: false,
          reason,
          operationKey: operation.operationKey,
          ...(error === undefined ? {} : { errorCode: error.code, errorDetail: error.detail }),
        },
      });
    });
  }

  private assertSameWrite(existing: Operation, request: PrepareOperationRequest): Operation {
    if (
      existing.companyId !== request.companyId ||
      existing.caseId !== request.caseId ||
      existing.proposalId !== request.proposalId ||
      existing.action !== request.action ||
      existing.parametersDigest !== request.parametersDigest
    ) {
      throw new ExecutionConflictError(
        `operation key ${existing.operationKey} already belongs to ${existing.proposalId}`,
      );
    }
    return existing;
  }
}

function projectionKey(operation: Operation): 'confirmed' | 'rejected' | 'failed' | 'unknown' | null {
  switch (operation.status) {
    case 'confirmed':
      return 'confirmed';
    case 'rejected':
      return 'rejected';
    case 'failed':
      return 'failed';
    case 'unknown':
      return 'unknown';
    default:
      return null;
  }
}

interface MappedResult {
  readonly outcomeKind: 'confirmed' | 'rejected' | 'failed' | 'unknown';
  readonly status: OperationStatus;
  readonly statusDetail: OperationStatusDetail;
  readonly attemptOutcome: 'succeeded' | 'rejected' | 'failed' | 'unknown';
  readonly requiresReconciliation: boolean;
  readonly externalReference?: string;
  readonly error?: ConnectorError;
  readonly errorCode?: string;
  readonly unknownReason?: 'timeout' | 'transport' | 'unparsable_response';
}

function mapExecutionResult(
  result: ConnectorExecutionResult<unknown>,
  lookupSupported: boolean,
  idempotentWrite: boolean,
): MappedResult {
  switch (result.status) {
    case 'confirmed':
      return {
        outcomeKind: 'confirmed',
        status: 'confirmed',
        statusDetail: 'dispatched',
        attemptOutcome: 'succeeded',
        requiresReconciliation: false,
        externalReference: result.externalReference,
      };
    case 'rejected':
      return {
        outcomeKind: 'rejected',
        status: 'rejected',
        statusDetail: result.error.code === 'policy_denied' ? 'policy_denied' : 'validation_failed',
        attemptOutcome: 'rejected',
        requiresReconciliation: false,
        error: result.error,
        errorCode: result.error.code,
      };
    case 'failed':
      return {
        outcomeKind: 'failed',
        status: 'failed',
        statusDetail: 'provider_error',
        attemptOutcome: 'failed',
        // A failed write is only safely repeatable when the provider deduplicates the key.
        // Otherwise somebody has to confirm it was not applied first.
        requiresReconciliation: lookupSupported && !idempotentWrite,
        error: result.error,
        errorCode: result.error.code,
      };
    case 'unknown':
      return {
        outcomeKind: 'unknown',
        status: 'unknown',
        statusDetail: 'timeout_after_write',
        attemptOutcome: 'unknown',
        requiresReconciliation: true,
        error: result.error,
        errorCode: result.error?.code,
        unknownReason: result.reason,
      };
  }
}

/** The exact resource a proposal writes to, for callers that hold the proposal. */
export function proposalBinding(proposal: ActionProposal): ResourceBinding {
  return bindWorkflowResource(proposal.workflow, proposal.action, proposal.parameters);
}
