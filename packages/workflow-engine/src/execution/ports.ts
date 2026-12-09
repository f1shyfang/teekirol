import type {
  ActionKind,
  ActionProposal,
  AuditEvent,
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

/** Everything readable and writable inside one execution transaction. */
export interface ExecutionScope extends TransactionScope {
  readonly cases: ExecutionCaseRepository;
  readonly operations: ExecutionOperationRepository;
  /** Policy reads that use the same transaction as the dispatch claim. */
  readonly policy?: PolicyRegistryPort;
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
