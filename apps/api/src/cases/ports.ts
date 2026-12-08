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
 * - `mismatched` is a definitive wrong answer and consumes exactly one attempt.
 * - `unknown` and `unavailable` are not rejections: they consume no attempt and
 *   authorise nothing.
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
  /** Supplied by the customer. Never persisted, returned, audited or logged. */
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

export type AttemptOutcome = 'matched' | 'mismatched';

export interface RecordAttemptInput {
  readonly companyId: string;
  readonly verificationId: string;
  /**
   * The attempt count the caller last read. The write only succeeds while this still
   * holds, so two guesses arriving together on two channels cannot spend one slot twice
   * and the persisted `attempts.used` can never pass `attempts.limit`.
   */
  readonly expectedAttemptsUsed: number;
  readonly outcome: AttemptOutcome;
  readonly attemptedAt: string;
  /** The status the record must reach in the same conditional write. */
  readonly nextStatus: VerificationStatus;
  readonly failureReason?: Verification['failureReason'];
  readonly completedAt?: string;
}

export type RecordAttemptResult =
  | { readonly kind: 'recorded'; readonly record: VerificationRecord }
  | { readonly kind: 'attempt_conflict'; readonly record: VerificationRecord }
  | { readonly kind: 'not_found' };

export interface TransitionVerificationInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly expectedStatus: VerificationStatus;
  readonly status: VerificationStatus;
  readonly at: string;
  readonly failureReason?: Verification['failureReason'];
}

export type TransitionVerificationResult =
  | { readonly kind: 'transitioned'; readonly record: VerificationRecord }
  | { readonly kind: 'status_conflict'; readonly record: VerificationRecord }
  | { readonly kind: 'not_found' };

/**
 * Persisted verification state. Attempt limits and expiry are enforced against these
 * records, not against in-process counters, so a restart or a second API instance cannot
 * reset a subject's remaining attempts.
 */
export interface VerificationRepository {
  insert(record: VerificationRecord): Promise<VerificationRecord>;
  find(companyId: string, verificationId: string): Promise<VerificationRecord | null>;
  /** A successful attempt also advances a newly opened case to identity verified. */
  recordAttempt(input: RecordAttemptInput): Promise<RecordAttemptResult>;
  transition(input: TransitionVerificationInput): Promise<TransitionVerificationResult>;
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
  next(kind: 'verification' | 'audit' | 'correlation'): string;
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
