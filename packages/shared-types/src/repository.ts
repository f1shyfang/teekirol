import type { AuthenticatedActor } from './actor.js';
import type { AuditEvent, AuditExactAppend } from './audit.js';
import type { ActionProposal, Confirmation } from './action.js';
import type { AnalyticsCaptureScope } from './analytics.js';
import type { CaseOwner, CaseStatus, ServiceCase } from './case.js';
import type { CaseOriginRepository, NewCaseOrigin } from './case-origin.js';
import type { Operation, OperationStatus } from './operation.js';
import type { Approval, PolicyDecision } from './policy.js';
import type { Channel, ChannelAddress } from './primitives.js';
import type { Handoff } from './handoff.js';
import type { Verification } from './verification.js';

/**
 * Transaction-safe repository boundaries.
 *
 * Every write that must be all-or-nothing runs inside one `TransactionalRepository`
 * transaction for one company. Ownership changes, operation claims and inbound
 * delivery records are decided by the database (unique keys and conditional updates),
 * not by a read followed by a write, so two channels confirming at the same time can
 * produce at most one dispatch.
 *
 * The booking pilot is the first user of these boundaries; the other workflows need
 * the same guarantees and no additional methods.
 */

export interface UnitOfWorkContext {
  readonly transactionId: string;
  readonly companyId: string;
  readonly startedAt: string;
}

export interface RecordInboundDeliveryInput {
  readonly companyId: string;
  readonly messageId: string;
  /**
   * The authenticated endpoint the delivery arrived on: a provisioned number, a mailbox or a
   * chat session.
   *
   * It is part of the deduplication identity because a provider id is only unique inside the
   * endpoint that issued it. Two registered numbers of one company can legitimately deliver the
   * same provider id from the same sender, and those are two deliveries, not one. Absent means
   * the caller has no endpoint scope of its own; the store then records the delivery under the
   * empty scope, which is what rows written before this field existed hold.
   */
  readonly endpointRef?: string;
  readonly subscription: {
    readonly channel: Channel;
    readonly address: string;
    readonly deliveryId: string;
    readonly receivedAt: string;
  };
}

export type DeliveryOutcome =
  | { readonly kind: 'accepted'; readonly messageId: string }
  | { readonly kind: 'duplicate'; readonly messageId: string; readonly firstReceivedAt: string };

/**
 * Deduplicates inbound delivery. A delivery is identified by
 * (companyId, channel, endpointRef, address, deliveryId); a repeat returns `duplicate` and must
 * not append a case event or trigger a reply.
 *
 * The endpoint is part of the key because a provider's delivery id is scoped to the endpoint
 * that issued it: the same id from the same sender to two configured endpoints is two
 * deliveries. A row recorded before the endpoint was part of the identity keeps the empty
 * scope, and a store may only answer a fresh record from such a row when that scoped lookup
 * proves the row is the one delivery it is looking for.
 */
export interface InboundDeliveryRepository {
  recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome>;
}

export interface ClaimOperationDispatchInput {
  readonly companyId: string;
  readonly operationId: string;
  readonly claimedBy: string;
  readonly claimedAt: string;
  /** The status the caller observed; the claim only succeeds if it still holds. */
  readonly expectedStatus: OperationStatus;
}

export type DispatchBlockReason =
  | 'company_mismatch'
  | 'ownership_handoff'
  | 'authority_missing'
  | 'verification_expired'
  | 'policy_not_allowing'
  | 'awaiting_approval'
  | 'confirmation_stale'
  | 'terminal_operation'
  | 'requires_reconciliation';

export type DispatchClaim =
  | {
      readonly kind: 'claimed';
      readonly operation: Operation;
      readonly claimToken: string;
      readonly claimedAt: string;
    }
  | {
      readonly kind: 'already_claimed';
      readonly operationId: string;
      readonly claimedAt: string;
      readonly claimedBy: string;
    }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'blocked'; readonly reason: DispatchBlockReason; readonly detail: string };

export interface RecordAttemptResultInput {
  readonly companyId: string;
  readonly operationId: string;
  readonly claimToken: string;
  readonly attempt: {
    readonly attemptNumber: number;
    readonly operationKey: string;
    readonly startedAt: string;
    readonly finishedAt?: string;
    readonly outcome: 'succeeded' | 'rejected' | 'failed' | 'unknown';
  };
  readonly status: OperationStatus;
  readonly statusDetail: Operation['statusDetail'];
  readonly externalReference?: string;
  readonly requiresReconciliation: boolean;
}

export interface RecordLookupInput {
  readonly companyId: string;
  readonly operationId: string;
  readonly observedAt: string;
  readonly found: boolean;
  readonly status: OperationStatus;
  readonly externalReference?: string;
}

/**
 * Operations are claimed atomically by operation key. The claim is the single place
 * that decides which channel wins a concurrent confirmation, and the operation key is
 * reused for every retry so the provider can deduplicate a repeat.
 */
export interface OperationRepository {
  findById(companyId: string, operationId: string): Promise<Operation | null>;
  findByOperationKey(companyId: string, operationKey: string): Promise<Operation | null>;
  claimDispatch(input: ClaimOperationDispatchInput): Promise<DispatchClaim>;
  recordAttemptResult(input: RecordAttemptResultInput): Promise<Operation>;
  recordLookup(input: RecordLookupInput): Promise<Operation>;
}

export interface ClaimCaseOwnershipInput {
  readonly companyId: string;
  readonly caseId: string;
  /** The version the caller last read; a stale version loses the transition. */
  readonly expectedClaimVersion: number;
  readonly ownerId: string;
  readonly claimedAt: string;
}

export type OwnershipTransition =
  | { readonly kind: 'changed'; readonly owner: CaseOwner }
  | { readonly kind: 'stale'; readonly currentOwner: CaseOwner }
  | { readonly kind: 'forbidden'; readonly reason: string };

/**
 * Ownership moves between automation and an operator. The transition is conditional on
 * `expectedClaimVersion`, so an operator claim and an automated dispatch cannot both
 * win. Pausing automation is part of the same transition.
 */
export interface CaseOwnershipRepository {
  claim(input: ClaimCaseOwnershipInput): Promise<OwnershipTransition>;
  release(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly expectedClaimVersion: number;
    readonly releasedAt: string;
  }): Promise<OwnershipTransition>;
}

export interface CaseRepository {
  findById(companyId: string, caseId: string): Promise<ServiceCase | null>;
  /**
   * Create a case together with its durable origin, in the caller's transaction.
   *
   * The origin is required, is validated by `newCaseOriginSchema`, and is written before the
   * transaction commits: the database refuses a case without one. A caller cannot choose the
   * capability the origin implies.
   */
  insert(serviceCase: ServiceCase, origin: NewCaseOrigin): Promise<ServiceCase>;
  updateStatus(companyId: string, caseId: string, status: CaseStatus, updatedAt: string): Promise<ServiceCase>;
  linkChannel(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly channelAddress: ChannelAddress;
    readonly verificationId: string;
    readonly linkedAt: string;
  }): Promise<ServiceCase>;
  recordProposal(proposal: ActionProposal): Promise<ActionProposal>;
  recordConfirmation(confirmation: Confirmation): Promise<Confirmation>;
  recordDecision(decision: PolicyDecision): Promise<PolicyDecision>;
  recordApproval(approval: Approval): Promise<Approval>;
  recordHandoff(handoff: Handoff): Promise<Handoff>;
  recordConfirmedStep(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly stepId: string;
    readonly step: ServiceCase['lastConfirmedStep']['step'];
    readonly recordedAt: string;
    readonly operationId?: string;
  }): Promise<ServiceCase>;
}

export interface AuditRepository {
  append(event: AuditEvent): Promise<void>;
  /**
   * Append one event whose id is derived from the effect it records, and say what the ledger holds.
   *
   * `append` treats a repeated id as a no-op, which is right for a retried step but tells a caller
   * nothing about *which* row it collided with. An effect that must be proved exactly once — an
   * identity completion derived from one settlement, say — needs the difference between its own
   * history and somebody else's, so this answers `appended`, `replayed` or `conflict` by comparing
   * the standing row's every fact with the one this call would have written.
   *
   * Optional so an implementation that only ever appends keeps compiling; a caller that needs the
   * exactness must treat an absent method as an unavailable seam and write nothing.
   */
  appendExact?(event: AuditEvent): Promise<AuditExactAppend>;
  listForCase(companyId: string, caseId: string): Promise<AuditEvent[]>;
}

/** The repositories available inside one transaction. */
export interface TransactionScope {
  readonly context: UnitOfWorkContext;
  readonly cases: CaseRepository;
  readonly deliveries: InboundDeliveryRepository;
  readonly ownership: CaseOwnershipRepository;
  readonly operations: OperationRepository;
  readonly audit: AuditRepository;
  /**
   * The case origin and booking-capability fence. Absent only from scopes that no booking
   * path can reach.
   */
  readonly origin?: CaseOriginRepository;
  /**
   * Analytics side records, written in the same transaction as the turn or the dispatch
   * that proves them. Absent when a deployment has no analytics capture: nothing else in
   * this scope depends on it.
   */
  readonly analytics?: AnalyticsCaptureScope;
}

/**
 * Runs `work` in one database transaction scoped to one company. Implementations must
 * take a row lock or conditional update for ownership and dispatch claims rather than
 * reading and then writing.
 */
export interface TransactionalRepository {
  transaction<T>(companyId: string, work: (scope: TransactionScope) => Promise<T>): Promise<T>;
}

/**
 * The records one dispatch needs, all read inside the transaction that claims the
 * operation. `verification` is the scoped record, not the case summary: a summary
 * cannot authorise an action.
 */
export interface DispatchContext {
  readonly actor: AuthenticatedActor;
  readonly serviceCase: ServiceCase;
  readonly verification: Verification | null;
  readonly proposal: ActionProposal;
  readonly operation: Operation;
  readonly decision: PolicyDecision | null;
  readonly approval: Approval | null;
  readonly handoff: Handoff | null;
  readonly now: string;
}
