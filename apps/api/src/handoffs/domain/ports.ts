import type {
  Approval,
  AuditEvent,
  AuthenticatedActor,
  CaseOwner,
  CaseSnapshot,
  CaseStatus,
  Handoff,
  Operation,
  ServiceCase,
  Workflow,
} from '@teekirol/shared-types';

import type { OperatorPrincipal } from './operator.js';

import type {
  CoordinationOperatorView,
  CoordinationReconciledView,
  CoordinationResumeResult,
} from '../../coordination/ports.js';

/** Injection tokens. J binds one provider per token; nothing has a production default. */
export const OPERATOR_AUTHENTICATOR = 'TEEKIROL_OPERATOR_AUTHENTICATOR';
export const OPERATOR_CASE_STORE = 'TEEKIROL_OPERATOR_CASE_STORE';
export const OPERATOR_OWNERSHIP = 'TEEKIROL_OPERATOR_OWNERSHIP';
export const OPERATOR_HANDOFF_RECORDS = 'TEEKIROL_OPERATOR_HANDOFF_RECORDS';
export const OPERATOR_APPROVALS = 'TEEKIROL_OPERATOR_APPROVALS';
export const OPERATION_REVIEW = 'TEEKIROL_OPERATION_REVIEW';
export const OPERATOR_AUDIT = 'TEEKIROL_OPERATOR_AUDIT';
export const OPERATOR_RUNTIME = 'TEEKIROL_OPERATOR_RUNTIME';
export const OPERATOR_TEXT_GUARD = 'TEEKIROL_OPERATOR_TEXT_GUARD';
export const OPERATOR_COORDINATION = 'TEEKIROL_OPERATOR_COORDINATION';


/**
 * Turns a bearer session token into an SSO-verified operator principal, or `null`.
 *
 * There is deliberately no fallback principal: without a bound authenticator the
 * operator routes answer 401, and no demo or header-based bypass exists in this module.
 */
export interface OperatorAuthenticator {
  authenticate(sessionToken: string): Promise<OperatorPrincipal | null>;
}

/** Counts a queue row needs without loading every record for every case. */
export interface CaseQueueSource {
  readonly case: ServiceCase;
  readonly handoff: Handoff | null;
  readonly pendingOperationCount: number;
  readonly inFlightOperationCount: number;
  readonly uncertainOperationCount: number;
  readonly pendingApprovalCount: number;
}

export interface CaseQueueStoreQuery {
  readonly companyId: string;
  readonly statuses?: readonly CaseStatus[];
  readonly workflow?: Workflow;
  readonly limit?: number;
}

/**
 * Company-scoped reads for the operator console.
 *
 * Every method takes `companyId` and must filter on it in the query itself, never after
 * loading. A case from another company returns `null`, which the service reports as
 * `not_found`, so the console cannot probe another tenant's case ids.
 */
export interface OperatorCaseStore {
  listQueue(query: CaseQueueStoreQuery): Promise<readonly CaseQueueSource[]>;
  findSnapshot(companyId: string, caseId: string, snapshotAt: string): Promise<CaseSnapshot | null>;
  listApprovals(companyId: string, caseId: string): Promise<readonly Approval[]>;
  listAudit(companyId: string, caseId: string): Promise<readonly AuditEvent[]>;
}

export interface ClaimCaseInput {
  readonly companyId: string;
  readonly caseId: string;
  /** The claim version the operator saw; the transition only wins if it still holds. */
  readonly expectedClaimVersion: number;
  readonly operatorId: string;
  readonly claimedAt: string;
  /** An open handoff is accepted in the same transition, never in a second write. */
  readonly handoffId?: string;
}

export type OwnershipBlockReason =
  | 'already_owned_by_operator'
  | 'company_mismatch'
  | 'case_not_awaiting_operator'
  | 'operation_in_flight';

export type ClaimCaseResult =
  | { readonly kind: 'claimed'; readonly owner: CaseOwner; readonly handoff: Handoff | null }
  | { readonly kind: 'stale'; readonly owner: CaseOwner }
  | { readonly kind: 'blocked'; readonly reason: OwnershipBlockReason; readonly detail: string };

export interface ReleaseCaseInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly expectedClaimVersion: number;
  readonly operatorId: string;
  readonly releasedAt: string;
  /** The accepted handoff is completed in the same transition. */
  readonly handoffId?: string;
}

export type ReleaseCaseResult =
  | { readonly kind: 'released'; readonly owner: CaseOwner; readonly handoff: Handoff | null }
  | { readonly kind: 'stale'; readonly owner: CaseOwner }
  | { readonly kind: 'blocked'; readonly reason: OwnershipBlockReason; readonly detail: string };

/**
 * Ownership transitions, coordinated with E's dispatch interlock.
 *
 * `claim` sets the owner to the operator and pauses automation in one conditional update
 * on `expectedClaimVersion`, accepting the open handoff at the same time; `release`
 * returns ownership to automation and completes the handoff. B's
 * `CaseOwnershipRepository.claim`/`release` are the intended implementation. An
 * implementation must run the ownership update, the handoff update and the audit append
 * in one transaction and must never dispatch a write.
 */
export interface OperatorOwnershipPort {
  claim(input: ClaimCaseInput): Promise<ClaimCaseResult>;
  release(input: ReleaseCaseInput): Promise<ReleaseCaseResult>;
}

/** Handoff records written before any operator owns the case. */
export interface HandoffRecordPort {
  /** Persist a `requested` handoff. */
  create(handoff: Handoff): Promise<Handoff>;
  /** The open handoff for a case, if one exists (`requested`, `accepted` or `in_progress`). */
  findActive(companyId: string, caseId: string): Promise<Handoff | null>;
}

export interface DecideApprovalInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly approvalId: string;
  readonly proposalId: string;
  readonly parametersDigest: string;
  readonly actor: AuthenticatedActor;
  readonly decision: 'approved' | 'rejected';
  readonly note?: string;
  readonly decidedAt: string;
}

export type ApprovalDecisionResult =
  | { readonly kind: 'recorded'; readonly approval: Approval }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'stale'; readonly approval: Approval | null; readonly detail: string }
  | { readonly kind: 'not_authorized'; readonly detail: string }
  | { readonly kind: 'conflict'; readonly detail: string };

/**
 * D's approval API, as the operator console needs it.
 *
 * `decide` must re-check the approver role and the parameter digest against the stored
 * proposal and must not release any payment or write instruction; dispatch stays with E.
 * D's `apps/api/src/approvals` service should implement this interface directly, and its
 * implementation must audit the decision.
 */
export interface OperatorApprovalPort {
  listForCase(companyId: string, caseId: string): Promise<readonly Approval[]>;
  decide(input: DecideApprovalInput): Promise<ApprovalDecisionResult>;
}

export interface RequestReconciliationInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly operationId: string;
  readonly actorId: string;
  readonly requestedAt: string;
}

export interface RecordManualOutcomeInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly operationId: string;
  readonly outcome: 'confirmed' | 'not_applied';
  readonly externalReference?: string;
  readonly note: string;
  readonly actorId: string;
  readonly reviewedAt: string;
}

export type OperationReviewResult =
  | { readonly kind: 'updated'; readonly operation: Operation }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'not_reconcilable'; readonly detail: string }
  | { readonly kind: 'conflict'; readonly detail: string };

/**
 * E's operation API for an operator reviewing an uncertain write.
 *
 * `requestReconciliation` asks the connector's lookup again and applies the shared
 * `reconcileOperation` decision table; it never re-dispatches. `recordManualOutcome`
 * records the operator's own evidence when the provider cannot report a status, and must
 * keep the operation key and attempt history intact.
 */
export interface OperationReviewPort {
  requestReconciliation(input: RequestReconciliationInput): Promise<OperationReviewResult>;
  recordManualOutcome(input: RecordManualOutcomeInput): Promise<OperationReviewResult>;
}

/** Append-only operator audit. B's `AuditRepository` is the intended implementation. */
export interface OperatorAuditPort {
  append(event: AuditEvent): Promise<void>;
}

/** Clock and id source, injected so tests and replays are deterministic. */
export interface OperatorRuntime {
  now(): string;
  newId(): string;
}

/** A free-text value an operator wrote or is about to read. */
export interface OperatorTextInput {
  readonly companyId: string;
  readonly caseId: string;
  /** Stable name of the field, for example `approval.note:<approvalId>`. */
  readonly fieldKey: string;
  readonly text: string;
  /** The instant the value belongs to: the write time, or the read time. */
  readonly at: string;
  /**
   * True when masking any part of the value would change what it names. A reference or a
   * status is exact; a note is not.
   */
  readonly exact?: boolean;
}

export type OperatorTextVerdict =
  | {
      /** The value may be stored or shown, exactly as returned. */
      readonly kind: 'keep';
      readonly text: string;
      readonly redacted: boolean;
    }
  | {
      /** The value must not be stored or shown. The refusal carries fixed copy, never the text. */
      readonly kind: 'refuse';
      readonly code: string;
      readonly detail: string;
    };

/**
 * The guard for operator free text.
 *
 * Every note is decided under the company's current revision after the operator's
 * authorization and before anything durable holds it, and every projected value is decided
 * again before it is shown. A case can carry text written under an earlier revision, so a
 * stored value never speaks for the policy in force; nothing historical is rewritten.
 *
 * A service composed without it keeps no note and projects no free text.
 */
export interface OperatorTextGuard {
  review(input: OperatorTextInput): Promise<OperatorTextVerdict>;
}


/**
 * The outreach inquiry, as the operator console sees it.
 *
 * Optional: a deployment without the team flow registers no implementation, and the case
 * detail simply carries no coordination section. When it is registered, `view`, `cancel`,
 * `reconcile` and `releaseBlocker` all run inside the authenticated, company-scoped operator
 * request, so the same role and access model applies as for every other case action.
 */
export interface CoordinationOperatorPort {
  view(caseId: string): Promise<CoordinationOperatorView | null>;
  cancel(input: {
    readonly caseId: string;
    readonly actorId: string;
    readonly reason: string;
  }): Promise<CoordinationOperatorView | null>;
  /**
   * Ask the transport about this case's own sends, and report what the pass settled.
   *
   * The port is case-scoped on purpose: an operator action on one case may not reconcile,
   * expire, purge or dispatch another case's work, so there is no company-wide sweep here.
   * It answers with the case's updated view and the coordinator's own settlement count.
   */
  reconcile(input: {
    readonly caseId: string;
    readonly actorId: string;
  }): Promise<CoordinationReconciledView | null>;
  /**
   * Re-open this case's held inquiry as the operator who asked.
   *
   * It is the one transition that re-opens work a person stopped, so it takes the same
   * case-scoped actor and nothing else: the coordinator locks the case and re-checks every
   * gate before it moves the run, refuses while any send of the case may still be in flight,
   * and re-reads who owns the case. The caller has already required that the operator asking
   * is the one who claimed it, so this never stands in for taking the case. A refusal is
   * reported with its reason, never as a success.
   */
  resume(input: {
    readonly caseId: string;
    readonly actorId: string;
  }): Promise<CoordinationResumeResult>;
  releaseBlocker(caseId: string): Promise<string | null>;
}
