import type {
  ActionKind,
  AuthoritativeQuote,
  ActionProposal,
  AuditEvent,
  GuardDecision,
  GuardQuoteBinding,
  GuardReasonCode,
  GuardSettingsRevision,
  GuardStage,
  CaseOriginRepository,
  CaseRepository,
  ClaimOperationDispatchInput,
  ConnectorExecutionResult,
  ConnectorGuarantees,
  ConnectorLookupResult,
  DispatchClaim,
  DispatchContext,
  ExecuteConnector,
  Operation,
  OperationLookupConnector,
  OperationStatus,
  RecordAttemptResultInput,
  RecordLookupInput,
  ServiceCase,
  TransactionScope,
} from '@teekirol/shared-types';

import type { ReEvaluationCode } from './types.js';

/**
 * Ports the execution layer needs.
 *
 * These are the contracts J wires and B implements. Everything the shared contracts
 * already describe (`TransactionScope`, `OperationRepository`, `CaseRepository`) is
 * reused unchanged; this file adds only what durable dispatch and recovery need and
 * cannot be expressed with the shared interfaces: an operation insert, a lease with an
 * expiry, a conditional reclaim, a case projection for pending actions, and a scan for
 * recoverable operations.
 */

/** Wall clock, injected so lease expiry and verification expiry are testable. */
export interface ExecutionClock {
  /** RFC 3339 timestamp with an offset, as the shared records require. */
  now(): string;
}

/** Identifier source for operation ids, audit event ids and claim tokens. */
export interface IdSource {
  uuid(): string;
}

/** The policy version currently in force for one company action. */
export interface CurrentPolicyRecord {
  readonly policyId: string;
  readonly version: string;
  /** Opaque revision of the whole company registry; changes when actions are reconfigured. */
  readonly registryRevision?: string;
}

/**
 * Reads the rules in force right now.
 *
 * This must use the dispatch transaction or be a local or cached read. Returning `null` means the action is not
 * enabled or has no policy, which is a registry change and forces re-evaluation.
 */
export interface PolicyRegistryPort {
  current(input: { readonly companyId: string; readonly action: ActionKind }): Promise<CurrentPolicyRecord | null>;
}

/** The scoped action a connector is asked to perform. */
export interface ExecutionCall {
  readonly action: ActionKind;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parametersDigest: string;
  /**
   * Freshness conditions the provider re-checks atomically with the write, read immediately
   * before the claim. They are not part of the confirmed parameters and are not hashed.
   */
  readonly conditions?: Readonly<Record<string, unknown>>;
}

/**
 * A company integration that can both execute a scoped write and report what happened
 * to an operation key.
 *
 * `guarantees` is the provider's real guarantee, not a preference: `idempotentWrite`
 * means a repeat of the same key cannot apply the write twice, and `lookupSupported`
 * means the provider can answer "did key K apply?" after a timeout. Where neither holds
 * the execution layer leaves an unknown outcome for a human instead of retrying.
 */
export interface ExecutionConnectorPort<Data = unknown>
  extends ExecuteConnector<ExecutionCall, Data>,
    OperationLookupConnector {}

/** Selects the connector for an action. Must be a pure, local lookup. */
export interface ExecutionConnectorResolver {
  forAction(action: ActionKind): ExecutionConnectorPort;
}

/** Result of assembling the records one dispatch needs, read inside its transaction. */
export type DispatchContextRecord =
  | { readonly kind: 'found'; readonly context: DispatchContext }
  | { readonly kind: 'operation_not_found' }
  | { readonly kind: 'actor_not_found' }
  | { readonly kind: 'case_not_found' }
  | { readonly kind: 'proposal_not_found' };

/** The dispatch lease held for one operation. */
export type LeaseState =
  | { readonly kind: 'held'; readonly claimToken: string; readonly expiresAt: string; readonly claimedBy: string }
  | { readonly kind: 'expired'; readonly claimToken: string; readonly expiresAt: string; readonly claimedBy: string }
  | {
      readonly kind: 'cancelled';
      readonly claimToken: string;
      readonly cancelledAt: string;
      readonly reason: string;
      readonly handoffId?: string;
    }
  | { readonly kind: 'none' };

export interface ClaimDispatchInput extends ClaimOperationDispatchInput {
  /**
   * When the claim stops being exclusive, so a crashed worker can be recovered. Optional
   * so an implementation of the shared `OperationRepository` still satisfies this port.
   */
  readonly leaseExpiresAt?: string;
}

export interface ReclaimDispatchInput extends ClaimDispatchInput {
  /** The exact expired token; a live or different lease loses the reclaim. */
  readonly expiredClaimToken: string;
}

export interface CancelLeaseInput {
  readonly companyId: string;
  readonly operationId: string;
  readonly reason: string;
  readonly cancelledAt: string;
  readonly handoffId?: string;
}

/**
 * The shared `OperationRepository` plus the durable dispatch lease.
 *
 * `claimDispatch` is the single place that decides which channel wins a concurrent
 * confirmation: it must be one conditional update on the stored status and lease, never
 * a read followed by a write. `recordAttemptResult` is conditional on `claimToken`, and
 * must still accept the result of a request that was already issued when the lease was
 * cancelled by a handoff — losing that result would lose the only record of a real write.
 */
export interface ExecutionOperationRepository {
  findById(companyId: string, operationId: string): Promise<Operation | null>;
  findByOperationKey(companyId: string, operationKey: string): Promise<Operation | null>;
  /** Insert one operation; unique on (companyId, operationKey). */
  createOperation(operation: Operation): Promise<Operation>;
  claimDispatch(input: ClaimDispatchInput): Promise<DispatchClaim>;
  /** Claim only when the stored lease token still equals `expiredClaimToken` and has expired. */
  reclaimDispatch(input: ReclaimDispatchInput): Promise<DispatchClaim>;
  readLease(input: { readonly companyId: string; readonly operationId: string }): Promise<LeaseState>;
  /** Stop any new dispatch for this operation. The issued request's result is still recordable. */
  cancelLease(input: CancelLeaseInput): Promise<Operation>;
  recordAttemptResult(input: RecordAttemptResultInput): Promise<Operation>;
  recordLookup(input: RecordLookupInput): Promise<Operation>;
}

/** The shared case repository plus the projections execution has to keep current. */
export interface ExecutionCaseRepository extends CaseRepository {
  findProposal(companyId: string, caseId: string, proposalId: string): Promise<ActionProposal | null>;
  /** Keep the case's `pendingActions` list in step with the operation. */
  recordPendingAction(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly operationId: string;
    readonly action: ActionKind;
    readonly status: OperationStatus;
    readonly requiresReconciliation: boolean;
    readonly updatedAt: string;
  }): Promise<ServiceCase>;
}

/**
 * Transaction-scoped guard records.
 *
 * The deterministic rule lives in `@teekirol/guardrails`; the composition implements this
 * scope over the same transaction as the dispatch claim, so a fresh claim and the decision
 * that authorized it commit together or not at all.
 */
export interface EffectGuardScope {
  readQuoteBinding(companyId: string, proposalId: string): Promise<GuardQuoteBinding | null>;
  readGuardSettings(companyId: string): Promise<GuardSettingsRevision | null>;
  appendGuardDecision(decision: GuardDecision): Promise<'appended' | 'duplicate' | 'conflict'>;
  /**
   * The most recent decision recorded for one logical request at one stage.
   *
   * The stage is part of the ledger's natural key, so a caller that only ever asked for the
   * effect claim could not continue the sequence of a record kept at another stage. It is a
   * required, forwarded argument for that reason.
   */
  latestGuardDecision(
    companyId: string,
    logicalRequestId: string,
    stage: GuardStage,
  ): Promise<GuardDecision | null>;
  /**
   * Append the gate result for a dispatch this layer refused, in the transaction that refused
   * it, before the refusal is returned to the caller.
   *
   * The record is content-free by construction: the trusted scope the dispatch already
   * resolved (company, case, proposal, operation), one bounded reason code and the opaque
   * business decision reference. It says which rule stopped the attempt, never what anybody
   * wrote and never what a provider answered. A ledger that cannot take the row must throw:
   * the caller then fails retryably instead of acknowledging a refusal it never recorded.
   */
  recordDispatchRefusal(input: DispatchRefusalInput): Promise<DispatchRefusalAppend>;
}

/**
 * One refused dispatch, as the decision ledger needs it.
 *
 * Every reference is opaque and internal. There is no detail field on purpose: the precise
 * check is the reason code, and a provider message, an approval note or a business explanation
 * must not reach the ledger.
 */
export interface DispatchRefusalInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly operationId: string;
  readonly action: ActionKind;
  /** The bounded rule that refused the attempt. */
  readonly reasonCode: GuardReasonCode;
  /** The recorded business policy decision, when one was evaluated. */
  readonly businessDecisionId?: string;
  readonly occurredAt: string;
}

export type DispatchRefusalAppend =
  | { readonly kind: 'appended'; readonly decisionId: string }
  /** The same refusal was already recorded for this sequence. */
  | { readonly kind: 'duplicate'; readonly decisionId: string }
  /** Another decision already holds the sequence, so this refusal was not recorded. */
  | { readonly kind: 'conflict' };

/**
 * What a read taken just before the claim says about the authoritative quote.
 *
 * The read happens outside the claim transaction, so a provider call is never made while a
 * database transaction is open. The guard then compares this observation with the recorded
 * binding inside the transaction. `not_read` is not an allow: a booking change whose binding
 * exists but whose freshness was never established is blocked rather than written.
 */
export type EffectQuoteFreshness =
  | { readonly kind: 'not_read' }
  | { readonly kind: 'current'; readonly quote: AuthoritativeQuote }
  | { readonly kind: 'changed'; readonly code: string; readonly detail: string }
  | { readonly kind: 'unavailable'; readonly code: string; readonly detail: string };

/** Reads the authoritative booking, availability and quote for one operation. */
export interface EffectFreshnessPort {
  observe(input: {
    readonly companyId: string;
    readonly operationId: string;
    readonly now: string;
  }): Promise<EffectQuoteFreshness>;
}

export interface EffectGuardInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly operationId: string;
  readonly operationKey: string;
  readonly proposal: ActionProposal;
  /** The recorded business policy decision, linked by opaque reference when present. */
  readonly businessDecisionId?: string;
  readonly actorId: string;
  readonly now: string;
  readonly tenantLimitMinor?: number;
  /**
   * The authoritative read taken immediately before the claim. Absent means this build has no
   * reader, which blocks a booking change that has a recorded binding.
   */
  readonly freshness?: EffectQuoteFreshness;
}

export type EffectGuardVerdict =
  | {
      readonly kind: 'allow';
      readonly decisionId: string;
      /** Conditions the provider must re-check with the write, when the action has any. */
      readonly conditions?: Readonly<Record<string, unknown>>;
      /**
       * The allow that admits exactly this claim, planned but not yet recorded.
       *
       * A refusal is evidence of a decision the platform already took, so the guard appends it
       * itself before the claim is attempted. An allow is evidence of a *claim*: appending it
       * up front would leave an admitted effect in the ledger for a claim the conditional update
       * then refused. The execution service therefore appends this staged decision only after
       * the claim was won, inside the same transaction, so a ledger fault rolls the claim back
       * and no allow exists without the attempt it authorized.
       */
      readonly pendingDecision?: GuardDecision;
    }
  | {
      readonly kind: 'block';
      readonly code: string;
      readonly detail: string;
      readonly decisionId?: string;
    }
  | {
      readonly kind: 're_evaluate';
      /**
       * A distinct typed code, so the caller can tell a stopped claim that left no provider
       * request behind from a policy or registry change. It travels into the dispatch outcome
       * unchanged.
       */
      readonly code: ReEvaluationCode;
      readonly detail: string;
      readonly decisionId?: string;
    };

/**
 * The last deterministic gate before a provider write.
 *
 * `authorize` runs inside the claim transaction and must append its decision through the
 * scope it is given. A missing scope or an unavailable guard is a block, never an implicit
 * allow. Returning `re_evaluate` stops the claim and leaves the operation for fresh
 * authorization; returning `block` stops it with a distinct reason.
 */
export interface EffectGuardPort {
  authorize(input: EffectGuardInput, scope: EffectGuardScope): Promise<EffectGuardVerdict>;
}

/** Everything readable and writable inside one execution transaction. */
export interface ExecutionScope extends TransactionScope {
  readonly cases: ExecutionCaseRepository;
  readonly operations: ExecutionOperationRepository;
  /**
   * The case origin and booking-capability fence, read in the same transaction as the dispatch.
   *
   * Required here although the shared scope leaves it optional: every scope the execution layer is
   * handed is a scope a booking path can reach, and a booking path that cannot resolve an origin
   * must refuse rather than assume one.
   */
  readonly origin: CaseOriginRepository;
  /** Policy reads that use the same transaction as the dispatch claim. */
  readonly policy?: PolicyRegistryPort;
  /** Guard reads and the decision append, in the same transaction as the claim. */
  readonly guard?: EffectGuardScope;
  /**
   * Read the actor, case, scoped verification, proposal, operation, current decision,
   * approval and handoff for one dispatch. Everything is read inside the transaction so
   * a fact that changed since confirmation stops the write.
   */
  loadDispatchContext(input: {
    readonly companyId: string;
    readonly operationId: string;
    readonly actorId: string;
    readonly now: string;
  }): Promise<DispatchContextRecord>;
}

/** The durable store the execution and recovery services run against. */
export interface ExecutionStorePort {
  /**
   * Run `work` in one transaction scoped to one company. Implementations take a row lock
   * or a conditional update for ownership and dispatch claims.
   */
  transaction<T>(companyId: string, work: (scope: ExecutionScope) => Promise<T>): Promise<T>;
  /**
   * Operations a recovery sweep must look at: an unknown outcome, or a status that is
   * not terminal with a lease that expired at or before `staleBefore`. Used by the
   * scheduler J owns; it never dispatches on its own.
   */
  listRecoverableOperations(input: {
    readonly companyId: string;
    readonly staleBefore: string;
    readonly limit?: number;
  }): Promise<Operation[]>;
}

/** Append-only audit sink, reused from the shared transaction scope. */
export type AuditSink = TransactionScope['audit'];

/** Convenience alias for the audit record written by this package. */
export type ExecutionAuditEvent = AuditEvent;

/** Connector guarantees as recorded on an operation. */
export type RecordedGuarantees = ConnectorGuarantees;

/** The typed execution result union from the shared contracts. */
export type ExecutionResult<Data = unknown> = ConnectorExecutionResult<Data>;
export type LookupResult = ConnectorLookupResult;
