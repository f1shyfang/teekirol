import type {
  ActionKind,
  AuditRepository,
  CaseRepository,
  ChannelAddress,
  ResourceType,
  ServiceCase,
  Verification,
  VerificationStatus,
  Workflow,
} from '@teekirol/shared-types';

export type { AuditRepository, CaseRepository };

/**
 * Ports the case/identity runtime depends on. Everything here is implemented by the
 * persistence owner (assignment B) or the composition root (assignment J); the runtime
 * itself performs no I/O and reads no process environment.
 */

/**
 * The verification provider boundary.
 *
 * Canonical definition: `packages/integrations/src/identity/types.ts`. This copy exists
 * because the runtime imports declared types only from `@teekirol/shared-types` until the
 * integrations package export is wired; the two declarations must stay structurally
 * identical, and the composition root passing one into the other is what proves it.
 *
 * Result semantics:
 * - `matched` is the only verdict that may produce `verification.status = "succeeded"`.
 * - `mismatched` is a definitive wrong answer against the slot it was asked under.
 * - `unknown` and `unavailable` are not rejections and authorise nothing. The slot is still
 *   spent: it was reserved before this call and it stays spent, so an outage can never raise
 *   the number of answers a challenge will consider.
 */
export type VerificationFactor = 'sms_otp' | 'email_otp' | 'voice_otp' | 'document' | 'operator_assisted';

export type VerificationProviderErrorCode =
  | 'challenge_unknown'
  | 'challenge_expired'
  | 'delivery_failed'
  | 'invalid_request'
  | 'provider_unavailable';

export interface VerificationProviderError {
  readonly code: VerificationProviderErrorCode;
  readonly detail: string;
  readonly retryable: boolean;
}

export interface VerificationConnectorContext {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly correlationId: string;
}

export interface StartChallengeCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly subjectActorId: string;
  readonly workflow: Workflow;
  readonly level: Verification['level'];
  readonly factor: VerificationFactor;
  readonly scope: Verification['scope'];
  /** Resolved from the company record for the subject, never from the presented address. */
  readonly deliveryAddress: ChannelAddress;
  readonly expiresAt: string;
}

export type StartChallengeResult =
  | {
      readonly status: 'started';
      readonly challengeHandle: string;
      readonly deliveryHint: string;
      readonly observedAt: string;
    }
  | { readonly status: 'rejected'; readonly error: VerificationProviderError; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly error: VerificationProviderError; readonly observedAt: string };

export interface CheckChallengeCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeHandle: string;
  /**
   * Supplied by the customer. Never persisted, returned, audited or logged, and never part of
   * the reservation that was taken for this call.
   */
  readonly response: string;
  readonly attemptedAt: string;
}

export type CheckChallengeResult =
  | { readonly status: 'matched'; readonly observedAt: string }
  | { readonly status: 'mismatched'; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly error: VerificationProviderError; readonly observedAt: string }
  | { readonly status: 'unknown'; readonly reason: 'timeout' | 'transport'; readonly observedAt: string };

export interface VerificationProvider {
  readonly connectorId: string;
  readonly adapter: 'fixture' | 'live';
  startChallenge(
    command: StartChallengeCommand,
    context: VerificationConnectorContext,
  ): Promise<StartChallengeResult>;
  checkChallenge(
    command: CheckChallengeCommand,
    context: VerificationConnectorContext,
  ): Promise<CheckChallengeResult>;
}

/**
 * A verification record plus the runtime metadata that is deliberately outside the shared
 * `verification` document: the challenge handle the provider issued, the connector that
 * issued it, and the channel address the attempt was started from.
 *
 * `channelAddress` is what binds a result to the conversation that started it: a result
 * submitted from another address is refused rather than accepted as continuity.
 */
export interface VerificationRecord {
  readonly verification: Verification;
  readonly channelAddress: ChannelAddress;
  readonly challengeHandle: string;
  readonly connectorId: string;
}

export type AttemptOutcome = 'matched' | 'mismatched' | 'unknown';

/**
 * The tenant's published challenge limits, when it publishes any.
 *
 * `null` means the company has never published a revision, so the deployment's own bounds
 * apply. A throw means the revision could not be read: the caller must refuse rather than fall
 * back to the default, because the missing revision may tighten the challenge.
 */
export interface ChallengeLimitsReader {
  read(companyId: string): Promise<{
    readonly attempts?: number;
    readonly lifetimeSeconds?: number;
  } | null>;
}

/** The deployment's own challenge bounds. The tenant revision in force may only tighten them. */
export interface ChallengePolicyBounds {
  readonly attempts: number;
  readonly lifetimeSeconds: number;
}

/**
 * One durable, numbered attempt reservation.
 *
 * The store issues it inside the transaction that spends the slot, before the provider is asked
 * anything. It holds a number, the limits in force and an instant — never the response, the
 * challenge handle or any provider material, so it can be stored, read and shown to an operator.
 */
export interface AttemptReservation {
  readonly reservationId: string;
  readonly companyId: string;
  readonly verificationId: string;
  /** 1-based slot number. The trusted identity of this reservation; never chosen by a caller. */
  readonly attemptNumber: number;
  readonly reservedAt: string;
  /** The effective limits in force when the slot was taken. The finish applies these. */
  readonly effectiveLimit: number;
  readonly effectiveExpiresAt: string;
}

export interface ReserveAttemptInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The server instant the answer arrived. The expiry comparison and the slot use it. */
  readonly attemptedAt: string;
  /**
   * The attempt count the caller last read. The spend only succeeds while this still holds, so
   * two answers arriving together cannot consume one slot twice.
   */
  readonly expectedAttemptsUsed: number;
  readonly policy: ChallengePolicyBounds;
  /**
   * The opaque submission reference the server accepted for this attempt, when the caller has one.
   *
   * It names the submission — never the offered answer — so a repeat of the same reference is
   * answered from the slot that submission already holds instead of taking a second one.
   */
  readonly submissionId?: string;
}

/** Why a stored challenge may not consume another attempt. */
export type ReservationBlockReason =
  | 'verification_expired'
  | 'attempts_exhausted'
  | 'verification_not_pending'
  | 'challenge_invalid';

/**
 * One submission offered to a challenge that can no longer take an answer.
 *
 * The identity is the tenant, the challenge and the opaque submission reference the server
 * accepted for this attempt — never the offered answer, the challenge handle or a clock
 * reading. A retry carrying the same reference is the same submission; a distinct reference is
 * a different one, even in the same tick.
 */
export interface RecordTerminalSubmissionInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionId: string;
  readonly reason: ReservationBlockReason;
  /** The server instant the submission arrived. Recorded once and never compared. */
  readonly at: string;
}

export type RecordTerminalSubmissionResult =
  /**
   * The submission has exactly one recorded disposition. `replayed` means this submission was
   * already recorded, so `reason` is the disposition on record rather than a fresh decision.
   */
  | { readonly kind: 'recorded'; readonly reason: ReservationBlockReason; readonly replayed: boolean }
  | { readonly kind: 'not_found' }
  /**
   * The disposition could not be appended, so the submission is not refused on the record.
   * The caller answers retryably instead of returning an unaudited refusal.
   */
  | { readonly kind: 'unavailable' };

/**
 * The state of one attempt slot: the typed result it reached, or `pending` while the provider may
 * still answer it.
 */
export type AttemptSlotState = AttemptOutcome | 'pending';

/** One submission's slot: its typed state and the attempt ceiling it was taken under. */
export interface AttemptSlotRecord {
  readonly outcome: AttemptSlotState;
  readonly effectiveLimit: number;
}

/**
 * One submission, asked which slot it already spent on this challenge.
 *
 * The identity is the tenant, the challenge and the opaque reference the server accepted for the
 * submission — never the offered answer. A reference the server never accepted names no slot.
 */
export interface AttemptOutcomeLookup {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionId: string;
}

export type ReserveAttemptResult =
  | { readonly kind: 'reserved'; readonly record: VerificationRecord; readonly reservation: AttemptReservation }
  /**
   * This exact submission already has a slot. Nothing was reserved, nothing was appended and the
   * provider was not asked: the slot's own state is the answer, and it is still answered when the
   * challenge has since run out of attempts or ended.
   *
   * `attemptsRemaining` is the budget the pure judgement reports under the policy in force now,
   * so a cap tightened or a challenge closed after the slot was taken still answers truthfully.
   * The slot's own recorded effective limit is untouched.
   */
  | {
      readonly kind: 'replayed';
      readonly record: VerificationRecord;
      readonly reservation: AttemptReservation;
      readonly outcome: AttemptSlotState;
      readonly attemptsRemaining: number;
    }
  | { readonly kind: 'not_found' }
  /** Another answer already spent this slot; nothing was sent to the provider. */
  | { readonly kind: 'attempt_conflict'; readonly record: VerificationRecord }
  /** The challenge cannot consume an attempt; nothing was sent to the provider. */
  | { readonly kind: 'blocked'; readonly reason: ReservationBlockReason; readonly record: VerificationRecord }
  /**
   * The tenant's published limits could not be read. Nothing was reserved and no provider was
   * called: an explicitly configured read that fails blocks rather than falling back to defaults.
   */
  | { readonly kind: 'settings_unavailable' };

export interface CompleteAttemptInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The identity the store issued for this call; a forged or stale one is refused. */
  readonly reservation: AttemptReservation;
  readonly outcome: AttemptOutcome;
  /**
   * The server instant the outcome was known, or the instant it was abandoned. This is the
   * caller's instant; the store decides the grant at its own trusted instant under its locks.
   */
  readonly completedAt: string;
  /**
   * The deployment's challenge bounds. The finish re-derives the effective lifetime from the
   * tenant revision in force, so a tightening published during the provider call shortens the
   * deadline the result is applied against.
   */
  readonly policy: ChallengePolicyBounds;
  /**
   * The opaque submission reference the server accepted for this attempt, when the caller
   * supplied a stable one. It names the submission — never the offered answer, the challenge
   * handle or a clock reading — and is what a successful result is attributed to. Absent means
   * the success names no submission.
   */
  readonly submissionId?: string;
}

export type CompleteAttemptResult =
  /** The reservation is consumed; for `matched`/`mismatched` the verification also moved. */
  | { readonly kind: 'settled'; readonly record: VerificationRecord }
  /**
   * The result is linked to the reservation, but the verification had already expired or
   * reached a terminal state: a late result never revives it.
   */
  | {
      readonly kind: 'superseded';
      readonly record: VerificationRecord;
      readonly reason: 'verification_expired' | 'verification_not_pending';
    }
  /** This reservation is already complete, or is not this verification's: the first result stands. */
  | { readonly kind: 'stale_reservation'; readonly record: VerificationRecord }
  /**
   * The tenant's published limits could not be read, so the deadline they may have tightened is
   * unknown. The slot is consumed as an `unknown` result — nothing is granted — and the caller
   * is told to retry rather than reading this as a verdict.
   */
  | { readonly kind: 'settings_unavailable'; readonly record: VerificationRecord }
  | { readonly kind: 'not_found' };

export interface TransitionVerificationInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly expectedStatus: VerificationStatus;
  readonly status: VerificationStatus;
  readonly at: string;
  readonly failureReason?: Verification['failureReason'];
  /**
   * When set, the transition is refused while any reservation of this verification is still
   * waiting for a result. A challenge is never declared exhausted while a slot it gave out may
   * still answer.
   */
  readonly requireNoPendingReservations?: boolean;
}

export type TransitionVerificationResult =
  | { readonly kind: 'transitioned'; readonly record: VerificationRecord }
  | { readonly kind: 'status_conflict'; readonly record: VerificationRecord }
  | { readonly kind: 'not_found' };

/**
 * Persisted verification state. Attempt limits and expiry are enforced against these
 * records, not against in-process counters, so a restart or a second API instance cannot
 * reset a subject's remaining attempts.
 *
 * A proof check is two writes: `reserveAttempt` spends and numbers a slot before any provider
 * I/O, and `completeAttempt` consumes that exact reservation with a typed result. There is no
 * way to spend a slot and ask the provider in one step, so every caller — the web gateway and
 * any direct caller of the runtime — gets the same durable budget.
 */
export interface VerificationRepository {
  insert(record: VerificationRecord): Promise<VerificationRecord>;
  find(companyId: string, verificationId: string): Promise<VerificationRecord | null>;
  /** Spend and number one attempt slot, atomically, before the provider is asked. */
  reserveAttempt(input: ReserveAttemptInput): Promise<ReserveAttemptResult>;
  /** A successful attempt also advances a newly opened case to identity verified. */
  completeAttempt(input: CompleteAttemptInput): Promise<CompleteAttemptResult>;
  transition(input: TransitionVerificationInput): Promise<TransitionVerificationResult>;
  /**
   * Record the typed refusal of one terminal submission, before the caller reports it.
   *
   * A submission to a challenge that can no longer take an answer takes no slot and asks the
   * provider nothing, but it is still a customer submission the platform decided, so it leaves
   * proof-free evidence of its own. An equal retry reads the recorded disposition and appends
   * nothing; two distinct submissions are two records.
   */
  recordTerminalSubmission(
    input: RecordTerminalSubmissionInput,
  ): Promise<RecordTerminalSubmissionResult>;
  /**
   * The typed state of the slot this exact submission already has, or `null`.
   *
   * One scoped read that writes nothing: a submission the server never accepted, one whose slot
   * predates the reference and one that never took a slot all answer `null`, which is how a caller
   * tells an undecided submission from one that was already answered.
   */
  attemptOutcomeForSubmission(input: AttemptOutcomeLookup): Promise<AttemptSlotRecord | null>;
  /** Pending records at or past `at`, oldest expiry first, for the expiry sweeper. */
  listDueForExpiry(companyId: string, at: string, limit?: number): Promise<readonly VerificationRecord[]>;
}

/** The company record that decides authority over exactly one resource. */
export interface ResourceOwnership {
  readonly companyId: string;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  /** Actor ids that may act on exactly this resource. Not a role or a case grant. */
  readonly ownerActorIds: readonly string[];
  /** Contacts registered to those actors in company records, never from the channel. */
  readonly registeredContacts: readonly ChannelAddress[];
}

export type ResourceLookup =
  | { readonly kind: 'found'; readonly ownership: ResourceOwnership }
  | { readonly kind: 'not_found' };

export interface ResourceDirectoryPort {
  describe(input: {
    readonly companyId: string;
    readonly resourceType: ResourceType;
    readonly resourceId: string;
  }): Promise<ResourceLookup>;
  /**
   * Subjects for which this address is a registered contact in this company. More than one
   * subject means the address is shared and may not be a verification factor or a case
   * link.
   */
  subjectsForContact(input: {
    readonly companyId: string;
    readonly channelAddress: ChannelAddress;
  }): Promise<readonly string[]>;
}

export interface Clock {
  now(): string;
}

export interface IdGenerator {
  next(kind: 'verification' | 'audit' | 'correlation' | 'submission'): string;
}

/** A secret-free projection of a verification record for replies, traces and the API. */
export interface VerificationView {
  readonly verificationId: string;
  readonly caseId: string;
  readonly status: VerificationStatus;
  readonly level: Verification['level'];
  readonly scope: Verification['scope'];
  readonly attemptsUsed: number;
  readonly attemptsRemaining: number;
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly completedAt?: string;
  readonly failureReason?: Verification['failureReason'];
}

export type CaseChannelLink =
  | { readonly kind: 'linked'; readonly channelAddress: ChannelAddress }
  | { readonly kind: 'already_linked'; readonly channelAddress: ChannelAddress }
  /** A shared address is never linked, even when the subject verified from it. */
  | { readonly kind: 'withheld'; readonly channelAddress: ChannelAddress; readonly reason: 'shared_contact' };

export interface CaseResumeState {
  readonly caseId: string;
  readonly status: ServiceCase['status'];
  readonly workflow: Workflow;
  readonly owner: ServiceCase['owner'];
  readonly lastConfirmedStep: ServiceCase['lastConfirmedStep'];
  readonly pendingActions: ServiceCase['pendingActions'];
}

export type PendingActionKind = ActionKind;
