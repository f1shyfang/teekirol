import type {
  ActionKind,
  CaseOwner,
  CaseStatus,
  ConnectorError,
  ConnectorGuarantees,
  ConnectorLookupResult,
  DispatchBlockReason,
  Handoff,
  HandoffReason,
  Operation,
  OperationRetryPlan,
  OperationStatus,
  ResourceType,
  ServiceCase,
  Workflow,
} from '@teekirol/shared-types';

/**
 * Execution vocabulary.
 *
 * The wire contracts in `@teekirol/shared-types` describe what is recorded. This module
 * describes what the execution layer decides, and it deliberately keeps the shared
 * `DispatchBlockReason` as the coarse reason so a block can always be written into a
 * shared record, while `ExecutionBlockCode` names the precise check that refused the
 * write. A caller must never have to infer "which check" from free text.
 */

/**
 * The precise pre-dispatch check that refused a write.
 *
 * `contract_guard` means `evaluateDispatchGuard` from the shared contracts refused it;
 * every other code is one of the additional exact-identity checks this layer performs
 * on top of that guard (see `guard.ts`).
 */
export type ExecutionBlockCode =
  | 'contract_guard'
  | 'verification_subject_mismatch'
  | 'confirmation_subject_mismatch'
  | 'resource_binding_mismatch'
  | 'workflow_action_mismatch'
  | 'decision_scope_mismatch'
  | 'approval_scope_mismatch'
  | 'approval_role_unauthorized'
  | 'approval_expired'
  | 'case_status_blocked'
  | 'operation_key_unstable'
  /**
   * The immutable booking ceiling refused the effect. This is checked at dispatch as well as
   * at evaluation, so it holds in a build with no platform guard port injected.
   */
  | 'booking_ceiling_refused'
  /** The platform guard refused the effect; `reason` names the typed rule. */
  | 'guard_blocked'
  /** The guard could not be evaluated, so no write may be issued. */
  | 'guard_unavailable';

/** A refusal that must be recorded rather than retried. */
export interface DispatchBlock {
  readonly code: ExecutionBlockCode;
  /** The coarse shared reason, safe to store on a shared record. */
  readonly reason: DispatchBlockReason;
  readonly detail: string;
}

/**
 * Registry or policy state changed after the decision was recorded, so the decision no
 * longer describes the rules in force. The action is not dispatched; the decision is
 * re-evaluated and re-confirmed instead of being silently reused.
 */
export type ReEvaluationCode =
  | 'policy_version_superseded'
  | 'policy_registry_changed'
  /** The platform guard requires fresh authorization before this effect may be claimed. */
  | 'platform_guard_re_evaluate'
  /**
   * The authoritative booking, its availability or its quote no longer matches the confirmed
   * change, so the claim was stopped before any provider request existed.
   */
  | 'quote_changed_before_claim'
  /**
   * The authoritative read itself could not be taken, so the claim was stopped before any
   * provider request existed and the current terms are unknown.
   */
  | 'quote_unreadable_before_claim';

/** The exact resource a workflow writes to, taken from its typed parameters. */
export type ResourceBinding =
  | {
      readonly kind: 'bound';
      readonly workflow: Workflow;
      readonly action: ActionKind;
      readonly resourceType: ResourceType;
      readonly resourceId: string;
    }
  | { readonly kind: 'invalid'; readonly detail: string };

export type DispatchGuardVerdict =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly block: DispatchBlock }
  | { readonly kind: 're_evaluate'; readonly code: ReEvaluationCode; readonly detail: string };

export interface PrepareOperationRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly action: ActionKind;
  readonly parametersDigest: string;
  readonly connectorId: string;
  readonly guarantees: Omit<ConnectorGuarantees, 'connectorId'>;
  /**
   * Stable idempotency key for one logical write. Derived from the proposal when
   * omitted, so every channel and every retry of the same confirmed action reuses it.
   */
  readonly operationKey?: string;
}

export interface DispatchRequest {
  readonly companyId: string;
  readonly operationId: string;
  /** The authenticated actor whose verified scope authorises the write. */
  readonly actorId: string;
  readonly correlationId: string;
}

export interface RedispatchRequest extends DispatchRequest {
  /** The lease token the crashed or timed-out worker held. */
  readonly expiredClaimToken: string;
}

export type DispatchNextStep = 'lookup' | 'retry' | 'manual_review' | 'none';

/**
 * What happened to one dispatch attempt.
 *
 * `rejected` means the backend refused and nothing was written. `unknown` means the
 * request may have been applied: it is never reported as success or failure, and it is
 * resolved by the connector's lookup before any retry. `pending_review` means no safe
 * automated step remains, so a human owns the operation.
 */
export type DispatchOutcome =
  | {
      readonly kind: 'confirmed';
      readonly operation: Operation;
      readonly externalReference: string;
      readonly data?: Record<string, unknown>;
    }
  | { readonly kind: 'rejected'; readonly operation: Operation; readonly error: ConnectorError }
  | {
      readonly kind: 'failed';
      readonly operation: Operation;
      readonly error: ConnectorError;
      readonly retry: OperationRetryPlan;
    }
  | {
      readonly kind: 'unknown';
      readonly operation: Operation;
      readonly reason: 'timeout' | 'transport' | 'unparsable_response';
      readonly nextStep: DispatchNextStep;
    }
  | { readonly kind: 'blocked'; readonly operationId: string; readonly block: DispatchBlock }
  | {
      readonly kind: 're_evaluate';
      readonly operationId: string;
      readonly code: ReEvaluationCode;
      readonly detail: string;
    }
  | {
      readonly kind: 'concurrent_dispatch';
      readonly operationId: string;
      readonly claimedBy: string;
      readonly claimedAt: string;
    }
  | {
      /** An operator took the case between the claim and the connector call. */
      readonly kind: 'handoff_interrupted';
      readonly operation: Operation;
      readonly handoffId?: string;
      readonly reason: string;
    }
  | { readonly kind: 'lease_lost'; readonly operation: Operation }
  | { readonly kind: 'not_found'; readonly operationId: string };

export interface ReconcileRequest {
  readonly companyId: string;
  readonly operationId: string;
  /**
   * Allow a lookup for an operation that is still `in_flight` because its worker is gone.
   * Recovery sets this after the lease expired; a normal dispatch never does.
   */
  readonly includeInterrupted?: boolean;
}

/**
 * The result of asking the provider what happened to an operation key.
 *
 * `pending_review` is the honest answer when the provider cannot report an outcome:
 * the operation stays unknown, no retry happens, and an operator resolves it.
 */
export type ReconcileOutcome =
  | { readonly kind: 'reconciled'; readonly operation: Operation; readonly lookup: ConnectorLookupResult }
  | {
      readonly kind: 'pending_review';
      readonly operation: Operation;
      /**
       * `origin_refused` means the case's durable origin does not admit acting on this operation,
       * so reconciliation was refused before anything was observed or written. The quarantine row
       * committed by that refusal is the evidence and an operator resolves it.
       */
      readonly reason: 'lookup_unsupported' | 'lookup_unavailable' | 'origin_refused';
      readonly error?: ConnectorError;
    }
  | { readonly kind: 'not_required'; readonly operation: Operation }
  | { readonly kind: 'not_found'; readonly operationId: string };

/**
 * What the receiving operator needs to continue. `verificationStatus` and the attempted
 * operations are derived from the case record rather than taken from the caller, so a
 * handoff cannot understate an uncertain operation.
 */
export interface HandoffSummaryInput {
  readonly request: string;
  readonly policyDecisionId?: string;
  readonly attemptedOperationIds?: readonly string[];
  readonly nextStep: string;
}

export interface OpenHandoffRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly handoffId: string;
  readonly operatorId: string;
  readonly queueId?: string;
  readonly reason: HandoffReason;
  readonly summary: HandoffSummaryInput;
  readonly requestedBy: Handoff['requestedBy'];
  /** The ownership version the caller last read; a stale version loses the transition. */
  readonly expectedClaimVersion: number;
}

export interface CloseHandoffRequest {
  /** The accepted handoff record, so the summary the operator saw is preserved. */
  readonly handoff: Handoff;
  readonly operatorId: string;
  readonly expectedClaimVersion: number;
  readonly outcome?: 'completed' | 'cancelled';
  /** The case status automation resumes with. Defaults to `open`. */
  readonly resumeStatus?: CaseStatus;
}

export type HandoffOutcome =
  | {
      readonly kind: 'handed_off';
      readonly handoff: Handoff;
      readonly serviceCase: ServiceCase;
      readonly cancelledOperationIds: readonly string[];
    }
  | {
      readonly kind: 'returned';
      readonly handoff: Handoff;
      readonly serviceCase: ServiceCase;
    }
  | { readonly kind: 'conflict'; readonly currentOwner: CaseOwner }
  | { readonly kind: 'forbidden'; readonly reason: string }
  | { readonly kind: 'not_found'; readonly caseId: string };

export interface RecoverRequest {
  readonly companyId: string;
  readonly operationId: string;
  /**
   * The verified subject that may redispatch. Without it recovery only reconciles; a
   * scheduled sweep never invents an actor to authorise a write.
   */
  readonly actorId?: string;
  readonly correlationId?: string;
}

export type RecoveryOutcome =
  | { readonly kind: 'settled'; readonly operation: Operation; readonly note: string }
  | { readonly kind: 'in_progress'; readonly operation: Operation }
  | { readonly kind: 'awaiting_dispatch'; readonly operation: Operation }
  | { readonly kind: 'reconciled'; readonly operation: Operation; readonly reconcile: ReconcileOutcome }
  | {
      readonly kind: 'redispatched';
      readonly operation: Operation;
      readonly dispatch: DispatchOutcome;
    }
  | { readonly kind: 'pending_review'; readonly operation: Operation; readonly reason: string }
  | { readonly kind: 'not_found'; readonly operationId: string };

export interface RecoverySweepRequest {
  readonly companyId: string;
  /** Leases that expired before this instant are recoverable. Defaults to now. */
  readonly staleBefore?: string;
  readonly limit?: number;
  readonly actorId?: string;
}

/** The case status automation projects after an outcome. Overridable by the composition root. */
export type CaseStatusProjection = Readonly<Record<'confirmed' | 'rejected' | 'failed' | 'unknown', CaseStatus>>;

export const DEFAULT_CASE_STATUS_PROJECTION: CaseStatusProjection = {
  confirmed: 'resolved',
  rejected: 'awaiting_customer',
  failed: 'awaiting_customer',
  unknown: 'awaiting_operator',
};

/** Statuses in which no automated write may start. */
export const BLOCKED_CASE_STATUSES: readonly CaseStatus[] = ['handed_off', 'closed', 'resolved'];

export interface OperationView {
  readonly operationId: string;
  readonly status: OperationStatus;
  readonly statusDetail: Operation['statusDetail'];
  readonly action: ActionKind;
  readonly externalReference?: string;
  readonly requiresReconciliation: boolean;
  readonly attemptCount: number;
  readonly lastAttemptAt?: string;
}
