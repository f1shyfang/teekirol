/**
 * Owner- and challenge-scoped proof settlement rows of the Conversations API.
 *
 * A `VerificationRecord` does not say who asked for it, and the generic verification store is shared
 * with the browser path. This module owns the four additive relations that make an API challenge
 * distinguishable and its proof settlement durable, and it is the only place that writes them:
 *
 * - `ConversationProofScope` — the exact `(C, M, H)` tuple, the conversation's own case, the
 *   provider's issue key and the *original* effective attempt ceiling and deadline of one issued
 *   challenge. It is written once, by the activation that bound the provider's acceptance, and the
 *   migration refuses a scope on a case whose origin is not `conversations_v1`, a scope whose turn is
 *   not held, and any later rewrite. The reserve and settle paths in `verifications.ts` require it,
 *   which is what keeps the generic legacy reservation path off an API challenge;
 * - `ConversationProofVerdict` — the typed, immutable public verdict of one settled slot, keyed by
 *   the tenant, the challenge and the submission the server accepted, and once per numbered slot;
 * - `ConversationProofCompletion` — the outstanding completion a `verified` verdict writes in its own
 *   settlement transaction, carrying the same `(C, M, H)`, the slot and the grant instant. It moves
 *   `outstanding -> completed` exactly once (or `retired` for historical repair) and is never
 *   deleted;
 * - `ConversationContinuation` — the one held continuation a completed proof queues, unique by
 *   `(C, M, H)`, so a replayed acknowledgement of the same proof never queues a second turn.
 *
 * Nothing here calls a provider, publishes a prompt, records proof, writes a case, a link or an audit
 * event, or grants access. The app composes those with the transaction-scoped APIs it already has:
 * `tx.cases`, `tx.messages`, `tx.audit`, and the issuance repository's exact `clearHeld`/`releaseTurn`
 * for the terminal release of the held turn.
 *
 * No proof, code, hash, contact, subject or request is written by this module.
 */
import { Prisma } from '@prisma/client';
import { challengeSubmissionRequestId } from '@teekirol/guardrails';

import { assertCompany, type RepositoryContext, type TransactionClient } from '../context.js';
import { conflict, contractViolation } from '../errors.js';

/** The typed public verdict of one settled slot. There is no other value. */
export type ProofVerdictResult = 'verified' | 'mismatched' | 'locked' | 'expired' | 'unknown';

/** The state of one matched completion: written `outstanding`, then one terminal state. */
export type ProofCompletionState = 'outstanding' | 'completed' | 'retired';

/**
 * The state of one queued continuation: `queued`, then one of its two terminal states.
 *
 * `completed` is the held-turn reply: the transaction that published that reply moved the row, so a
 * continuation is never both finished and waiting. `retired` is the other terminal state — the
 * continuation was given up without running, because the grant it belonged to is no longer live or the
 * exact hold that earned it was released.
 */
export type ContinuationState = 'queued' | 'completed' | 'retired';

const VERDICT_RESULTS: ReadonlySet<string> = new Set<ProofVerdictResult>([
  'verified',
  'mismatched',
  'locked',
  'expired',
  'unknown',
]);

const COMPLETION_STATES: ReadonlySet<string> = new Set<ProofCompletionState>([
  'outstanding',
  'completed',
  'retired',
]);

const CONTINUATION_STATES: ReadonlySet<string> = new Set<ContinuationState>([
  'queued',
  'completed',
  'retired',
]);

/** A canonical server UUID, as every identity column of these tables is stored. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The issuance stages and verification statuses this release may describe, in stored spelling. */
const CHALLENGE_ISSUANCE_STATES: readonly ConversationChallengeIssuanceState[] = [
  'prepared',
  'contacting',
  'active',
  'expired',
  'unavailable',
];

const CHALLENGE_VERIFICATION_STATUSES: readonly ConversationChallengeVerificationStatus[] = [
  'pending',
  'succeeded',
  'failed',
  'expired',
  'locked',
  'abandoned',
];

/**
 * The accepted shape of an opaque submission reference, exactly as the verification store takes it.
 *
 * The value only selects which record a submission is, so it is bounded and opaque, and the same
 * gate is applied here as inside the slot store: a value this module derives a reference from is one
 * the slot could have written.
 */
const SUBMISSION_REF = /^[A-Za-z0-9._:-]{1,120}$/;

/** One issued challenge, as the proof store finds it. */
export interface ApiProofScope {
  readonly companyId: string;
  readonly verificationId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  /** The attempt ceiling the issuance committed. A settlement never exceeds it. */
  readonly attemptLimit: number;
  /** The issuance deadline. No settlement is applied at or after it. */
  readonly expiresAt: Date;
  readonly recordedAt: Date;
}

/** The exact authorized lookup of one already-issued challenge: the tenant, `C` and `H`. */
export interface ProofScopeLookupInput {
  readonly companyId: string;
  readonly conversationId: string;
  /** The public alias `H` of the challenge. No caller case, address or session is accepted. */
  readonly challengeAlias: string;
}

/**
 * One issued challenge, whether or not its proof scope has been written yet.
 *
 * Every fact is derived from the committed rows — the active issuance intent of this conversation and
 * alias, and its own pending verification — never from a caller. `scoped` says whether the proof
 * scope row already exists: a challenge that activated before this release has none, and its scope is
 * written from exactly these facts on first use, so a populated pre-release challenge stays usable.
 * The deadline is the earlier of the issuance's and the verification's, so a registered scope can only
 * tighten what the activation committed.
 */
export interface ApiChallengeBinding {
  readonly companyId: string;
  readonly verificationId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly attemptLimit: number;
  readonly expiresAt: Date;
  /** True when this challenge already has its persisted proof scope. */
  readonly scoped: boolean;
}

/** The trusted derivation of one challenge's scope: the tenant, the challenge and the instant. */
export interface RegisterProofScopeInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The server instant the scope was recorded at; it is also the registration's own deadline fence. */
  readonly at: Date;
}

/** The exact submission whose own record is asked for: the tenant, `C`, `M`, `H` and the public `S`. */
export interface ProofSubmissionLookupInput extends ProofCompletionLookupInput {
  /** The public submission identity `S` the caller presents. The scoped reference is derived from it. */
  readonly submissionId: string;
}

/**
 * One queued continuation, as a bounded non-locking scan reads it.
 *
 * Every field is a candidate and none is an authority: the scan takes no lock, and the dispatch
 * re-reads the binding, the receipt, the current credential and the case under the conversation's row
 * locks before it decides anything. `address` is the conversation's own stored private address — the
 * key of its session advisory lock — and `eligibleKidId` is the kid an explicit retry bound, which is
 * a hint the locked re-read confirms rather than trusts.
 *
 * `dueAt`, `attemptCount` and `scheduleVersion` are the row's persisted schedule: the instant it became
 * this page's work, the number of pauses that instant stands for, and the generation every write about
 * it has to name. The pass schedules a paused row only against that generation, so the row it read can
 * never be postponed by a worker that lost the race to another one.
 */
export interface ContinuationCandidate {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
  readonly admittingKidId: string | null;
  readonly eligibleKidId: string | null;
  readonly queuedAt: Date;
  readonly dueAt: Date;
  readonly attemptCount: number;
  readonly scheduleVersion: number;
}

export interface ReadDueContinuationsInput {
  readonly companyId: string;
  /** The instant the pass judges the schedule at; the injected clock, never the database's own. */
  readonly at: Date;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/**
 * What one submission of one issued challenge already has on record.
 *
 * The four states are kept apart because they answer differently: a settled submission answers from
 * its immutable verdict, an unresolved one may still settle, a spent one was retired without a
 * verdict, and an absent one never took a slot. Nothing here decides a status, calls a provider or
 * writes a row.
 */
export type ProofSubmissionState =
  | {
      readonly kind: 'verdict';
      readonly verdict: ApiProofVerdict;
      /** The completion of a `verified` verdict, which the completer repairs. */
      readonly completion: ApiProofCompletion | null;
    }
  /**
   * This submission holds a numbered slot the provider may still answer.
   *
   * `reservationId` is the opaque correlation the counted slot was committed under, and the two
   * instants bound the only observations that may ever settle it: one realized before `reservedAt` did
   * not belong to this slot, and one realized at or after `expiresAt` is out of date.
   */
  | {
      readonly kind: 'pending';
      readonly reservationId: string;
      readonly attemptNumber: number;
      /** The instant the slot was counted at. */
      readonly reservedAt: Date;
      /** The deadline the slot was counted under. */
      readonly expiresAt: Date;
    }
  /** This submission's slot was finished without a verdict: retired at the deadline, or otherwise. */
  | { readonly kind: 'spent'; readonly outcome: 'unknown' | 'matched' | 'mismatched' }
  /** No slot of this challenge belongs to this submission. */
  | { readonly kind: 'absent' };

/** The immutable verdict of one settled slot. */
export interface ApiProofVerdict {
  readonly companyId: string;
  readonly verificationId: string;
  /** The opaque submission identity the server derived for this slot. */
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly result: ProofVerdictResult;
  /** The bounded original ceiling this verdict was decided under. */
  readonly effectiveLimit: number;
  /** The bounded original deadline it was applied against. */
  readonly effectiveExpiresAt: Date;
  readonly settledAt: Date;
}

export interface InsertProofVerdictInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly result: ProofVerdictResult;
  readonly effectiveLimit: number;
  readonly effectiveExpiresAt: Date;
  readonly settledAt: Date;
}

/** The outstanding completion of one verified submission. */
export interface ApiProofCompletion {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  /** The instant the verified grant was applied. Immutable. */
  readonly grantedAt: Date;
  readonly state: ProofCompletionState;
  readonly completedAt: Date | null;
}

export interface InsertProofCompletionInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly grantedAt: Date;
}

/** The one held continuation a completed proof queues. */
export interface ApiProofContinuation {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly state: ContinuationState;
  readonly queuedAt: Date;
  readonly retiredAt: Date | null;
  /** When the continuation finished by publishing the held turn's reply, or null. */
  readonly completedAt: Date | null;
  /**
   * The instant this queued continuation may next be attempted, or null once it is terminal.
   *
   * A queued row always carries one: the instant it was queued while it has never paused, and a later
   * bounded instant after a pause. A terminal row carries none, because nothing attempts it again.
   */
  readonly dueAt: Date | null;
  /** How many paused attempts produced that instant. */
  readonly attemptCount: number;
  /** The scheduling generation a scheduling write has to name; it advances by exactly one per write. */
  readonly scheduleVersion: number;
}

/** The exact `(C, M, H)` of one completion, its continuation or its outstanding proof work. */
export interface ProofCompletionLookupInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
}

/** One guarded completion move: the exact tuple it was read at and the server instant it happened. */
export interface ProofCompletionMoveInput extends ProofCompletionLookupInput {
  readonly at: Date;
}

export interface EnqueueContinuationInput extends ProofCompletionLookupInput {
  readonly caseId: string;
  readonly at: Date;
}

/**
 * One schedule move of a queued continuation, compare-and-set against the generation it was read at.
 *
 * `dueAt` is the instant the row becomes attemptable again and `attemptCount` the number of pauses that
 * instant stands for; both are derived by the caller from the candidate it read, and neither can be
 * applied unless `expectedScheduleVersion` is still the stored generation. The generation is what makes
 * the move a fence: an explicit authorized rebind, a completion or another pass that already scheduled
 * this row advances it, so a delayed pass that read an older one writes nothing at all.
 */
export interface ScheduleContinuationInput extends ProofCompletionLookupInput {
  readonly expectedScheduleVersion: number;
  readonly dueAt: Date;
  readonly attemptCount: number;
}

/**
 * One explicit authorized rebind, applied to the queued continuations of the exact `(C, M)` it binds.
 *
 * A retry that re-binds a live read+send credential to an already admitted message makes that message's
 * queued continuations immediately attemptable again, in the retry's own transaction, resetting the
 * bounded schedule they were paused under. The generation still advances, so a pause a delayed pass is
 * about to write cannot land on top of the rebind.
 */
export interface ReauthorizeContinuationInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly at: Date;
}

/**
 * The enqueue answer: `queued` means this call queued it, `existing` that this exact `(C, M, H)` was
 * already queued and nothing was written.
 */
export type EnqueueContinuationResult =
  | { readonly kind: 'queued'; readonly continuation: ApiProofContinuation }
  | { readonly kind: 'existing'; readonly continuation: ApiProofContinuation };

/**
 * One outstanding completion, as a bounded internal scan reads it.
 *
 * Every field is a candidate and none is an authority: the scan takes no lock, presents no credential
 * and names no public submission identity. `address` is the conversation's own stored private address —
 * the key of its session advisory lock — and the repair re-reads the challenge, the completion, the
 * verdict, the case, its origin and the issuance under that lock before it writes anything.
 */
export interface OutstandingCompletionCandidate {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly verificationId: string;
  /** The opaque submission reference the settlement recorded. Never the customer's `S`. */
  readonly submissionRef: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly grantedAt: Date;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
}

export interface ReadOutstandingCompletionsInput {
  readonly companyId: string;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/**
 * One counted slot of one issued challenge, as a caller-free deadline scan reads it.
 *
 * Every field is a candidate and none is an authority: the scan takes no lock, presents no credential
 * and asks no provider, and the pass that retires a row re-reads the conversation, the challenge, the
 * case, the issuance and this exact slot under their own locks before it writes anything. `address` is
 * the conversation's own stored private address — the key of its session advisory lock — and
 * `reservationId` is the slot's server-generated correlation, which is what makes one counted slot
 * distinguishable from another. `expiresAt` is the canonical deadline this candidate is due at: the
 * earlier of the deadline the slot was counted under and the deadline the issuance committed.
 */
export interface ExpiredReservationCandidate {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  /** The issuance intent this challenge's scope belongs to: the hold the slot was counted on. */
  readonly intentId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly reservedAt: Date;
  /** The deadline the slot itself was counted under, as the reservation holds it. */
  readonly slotExpiresAt: Date;
  /** The canonical deadline: the earlier of that and the deadline the issuance committed. */
  readonly expiresAt: Date;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
}

export interface ReadExpiredReservationsInput {
  readonly companyId: string;
  /** The server instant the deadline is compared at. Never a caller's, and never read from a row. */
  readonly at: Date;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/** The exact counted slot of one challenge, as a caller-free pass re-reads it before writing. */
export interface PendingReservation {
  readonly reservationId: string;
  readonly verificationId: string;
  readonly attemptNumber: number;
  readonly reservedAt: Date;
  /** The deadline this slot was counted under. */
  readonly slotExpiresAt: Date;
}

/** One counted slot named by its own identity: the tenant, the challenge and the reservation. */
export interface PendingReservationLookupInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly reservationId: string;
}

/** The one completion outstanding work probe: the exact `(C, M)` of a challenge, without its alias. */
export interface ProofAttemptWorkInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}

/** The one conversation whose committed challenge a read reports. */
export interface ConversationChallengeLookupInput {
  readonly companyId: string;
  readonly conversationId: string;
}

/**
 * The stage of one issuance intent, as the challenge read reports it.
 *
 * The three live stages move forward and the two others are terminal, so a State projection can
 * describe a challenge that was never answered without inventing a stage.
 */
export type ConversationChallengeIssuanceState =
  | 'prepared'
  | 'contacting'
  | 'active'
  | 'expired'
  | 'unavailable';

/** The status of the verification record a challenge's own intent activated. */
export type ConversationChallengeVerificationStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'locked'
  | 'abandoned';

/**
 * The challenge of one conversation, as a State projection may describe it.
 *
 * Every field is a fact of the *issuance intent* that issued the challenge — the durable row that
 * already names this conversation's own case, contact and principal — joined with the proof scope the
 * first reservation wrote, the verification the intent activated and the one slot that may still be
 * waiting. Reading the intent rather than the scope is what makes an active, freshly earned challenge
 * answerable before anyone has attempted it: the scope is created lazily by the first reservation, so
 * a scope-only read reports nothing at all for a challenge the customer is looking at.
 *
 * The deadline is the canonical one: the earliest of the intent's own window, the verification's and
 * the scope's, since the challenge can be answered only while all three are open. It holds no verdict,
 * no submission reference and no authority: a caller that needs the verdict of a submission has the
 * authorized proof path, and a caller that needs current read authority has the locked rows.
 */
export interface ConversationChallengeState {
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly clientMessageId: string;
  readonly verificationId: string;
  /** The canonical deadline: the earliest of the intent's, the verification's and the scope's. */
  readonly expiresAt: Date;
  /** The stage the intent that issued this challenge has reached. */
  readonly issuanceState: ConversationChallengeIssuanceState;
  /** When the provider's acceptance was bound to the intent, or null while it never was. */
  readonly activatedAt: Date | null;
  /** When the one prompt for this challenge was published, or null while it was not. */
  readonly promptedAt: Date | null;
  /** The status of the verification record this intent activated. */
  readonly verificationStatus: ConversationChallengeVerificationStatus;
  /** The internal reservation id of the one slot still waiting, or null. */
  readonly pendingReservationId: string | null;
  /** The numbered attempt that slot occupies, or null. */
  readonly pendingAttemptNumber: number | null;
  /**
   * The exact public `S` that waiting slot was counted for, or null.
   *
   * It is the identifier the caller addressed the submission by, reported only after this read
   * re-derived the slot's stored scoped reference from it; a slot that stored no binding, or whose two
   * identities disagree, names nothing here.
   */
  readonly pendingSubmissionId: string | null;
  /** The deadline that waiting slot itself was counted under, or null when nothing waits. */
  readonly pendingSubmissionExpiresAt: Date | null;
  /**
   * The exact public `S` of the slot whose check matched, or null.
   *
   * A challenge's success is owed an audit, a link and a turn that only the submission that earned it
   * can finish, so the identifier it was counted for travels with the challenge. It obeys the same rule
   * as the waiting slot: re-derived here, and reported only when the derivation reproduces the stored
   * reference exactly.
   */
  readonly verifiedSubmissionId: string | null;
}

/** The immutable verdict of one completion's own submission reference. */
export interface ProofVerdictRefLookupInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
}

export interface ConversationProofRepository {
  /**
   * The exact scope of an already-issued challenge, resolved by authorized `C` and `H` only.
   *
   * The tuple is the caller's own conversation and the public alias it presents: no case, address,
   * session or subject is accepted, so a caller cannot adopt another conversation's case or address
   * by naming it. `null` means this tenant has no issued challenge under that pair.
   */
  readScope(input: ProofScopeLookupInput): Promise<ApiProofScope | null>;
  /**
   * The issued challenge of this authorized `(C, H)`, with or without its proof scope.
   *
   * It answers from the committed rows only: the persisted scope when one exists, and otherwise the
   * active issuance intent of this conversation and alias joined with its own pending verification.
   * A challenge whose intent is not active, whose alias names nothing, or whose verification does not
   * carry this case answers `null` — the caller refuses it without inventing a binding. `scoped` tells
   * the caller whether the write in `registerScope` still has to happen.
   */
  resolveChallenge(input: ProofScopeLookupInput): Promise<ApiChallengeBinding | null>;
  /**
   * Write the proof scope of one active challenge from its own committed binding, or read the one
   * that stands.
   *
   * The values are never the caller's: they are selected from the active issuance intent joined with
   * its own verification, and the scope's deadline is the earlier of the two. The insert is a
   * conditional one on the challenge's own key, so a concurrent registration writes nothing and the
   * first row stands; the migration refuses anything that is not this exact binding, and refuses any
   * later rewrite. `null` means this tenant has no active challenge under that verification whose
   * window is still open, so nothing was written.
   */
  registerScope(input: RegisterProofScopeInput): Promise<ApiProofScope | null>;
  /**
   * What this exact submission already has on this challenge: its verdict, its waiting slot, a spent
   * slot or nothing.
   *
   * The identity is the tenant, the challenge and the reference the shared derivation makes of `S`,
   * and every row is read through the challenge's own scope, so a submission of another conversation
   * or another challenge is absent. Nothing is written, no status is decided and no provider is asked.
   */
  readSubmission(input: ProofSubmissionLookupInput): Promise<ProofSubmissionState>;
  /**
   * A bounded, non-locking page of this company's queued continuations that are due now.
   *
   * It reads only work a later dispatch could progress: a queued continuation of a completed grant, in
   * a live conversation inside its retention window, whose receipt is still an accepted admission and
   * whose case is still the conversation's own — and whose own schedule has come round, `dueAt` at or
   * before the caller's instant. The page is ordered by that due instant and, inside one instant, by the
   * row's identity, so the order is total and two passes that read the same queue read the same order.
   * A row this pass pauses leaves the page until its own schedule brings it back, which is what keeps a
   * persistent row from starving the work behind it without a scan that walks the whole queue. Nothing
   * is locked and nothing is decided here.
   */
  readDueContinuations(input: ReadDueContinuationsInput): Promise<ContinuationCandidate[]>;
  /** The completion of this exact `(C, M, H)`, read without locking it. */
  readCompletion(input: ProofCompletionLookupInput): Promise<ApiProofCompletion | null>;
  /**
   * Lock the completion of this exact `(C, M, H)` for the completer transaction.
   *
   * The row is the completer's fence: two completers of the same success serialize here, and the one
   * that loses reads the state the winner committed instead of repeating its effects.
   */
  lockCompletion(input: ProofCompletionLookupInput): Promise<ApiProofCompletion | null>;
  /**
   * Mark `outstanding -> completed` exactly once, with the instant the completion committed.
   *
   * `null` means the completion was not outstanding — already completed, retired, or absent — so the
   * caller has nothing to do; the terminal state on record stands.
   */
  markComplete(input: ProofCompletionMoveInput): Promise<ApiProofCompletion | null>;
  /**
   * Mark `outstanding -> retired` exactly once, for the historical repair of a grant that is no longer
   * live. `null` means it had already moved, and nothing was granted.
   */
  retireCompletion(input: ProofCompletionMoveInput): Promise<ApiProofCompletion | null>;
  /** The continuation of this exact `(C, M, H)`, read without locking it. */
  readContinuation(input: ProofCompletionLookupInput): Promise<ApiProofContinuation | null>;
  /**
   * Queue the held continuation of this exact `(C, M, H)` once.
   *
   * The identity is the conditional insert's conflict target, so a replayed acknowledgement of the
   * same proof finds the continuation this `(C, M, H)` already has and writes nothing. The completion
   * it belongs to has to exist; the migration's foreign key is what refuses anything else.
   */
  enqueueContinuation(input: EnqueueContinuationInput): Promise<EnqueueContinuationResult>;
  /**
   * Retire a queued continuation exactly once, for a grant that will not run. `null` when it had
   * already been retired.
   */
  retireContinuation(input: ProofCompletionMoveInput): Promise<ApiProofContinuation | null>;
  /**
   * Finish a queued continuation exactly once, for the reply that was just published under it.
   *
   * `queued -> completed` with the instant the reply committed, in the same transaction as that reply,
   * its transcript stamp and the release of the held turn. `null` means the row was no longer queued —
   * another pass finished or retired it — so the caller must not claim its own reply as this turn's.
   */
  completeContinuation(input: ProofCompletionMoveInput): Promise<ApiProofContinuation | null>;
  /**
   * Move one queued continuation's schedule, compare-and-set against the generation it was read at.
   *
   * `null` means the row was no longer queued at that generation — another pass scheduled it, an explicit
   * authorized rebind reset it, or it reached a terminal state — so nothing was written and the caller's
   * pause simply does not stand. A returned row is the schedule this call committed, and its generation is
   * the one any later write about the row has to name.
   */
  pauseContinuation(input: ScheduleContinuationInput): Promise<ApiProofContinuation | null>;
  /**
   * Make the queued continuations of one exact `(C, M)` immediately attemptable, once.
   *
   * It is the queue's half of an explicit authorized rebind and runs in that retry's own transaction: the
   * `dueAt` of every queued continuation of this admission becomes the retry's instant, its counted pauses
   * go back to zero, and its generation advances by one so a delayed pause cannot be written over it.
   * `0` means this `(C, M)` has no queued continuation, which is every admission whose proof never
   * completed or whose turn already ran or was retired.
   */
  reauthorizeContinuation(input: ReauthorizeContinuationInput): Promise<number>;
  /**
   * Whether this challenge still has proof work or a completion outstanding.
   *
   * The next composition phase uses this to defer the issuance expiry that today calls the legacy
   * verification settle: a challenge with a pending check or an outstanding completion is still
   * doing work, and retiring it underneath that work would settle a slot the app may still answer.
   * One bounded read: a pending slot of the challenge's scope, or an outstanding completion of this
   * exact `(C, M)`.
   */
  hasOutstandingWork(input: ProofAttemptWorkInput): Promise<boolean>;
  /**
   * Whether this challenge's scope still holds a counted slot the provider may answer.
   *
   * It is the narrow probe the issuance deadline needs: the shared verification settle reconciles a
   * waiting reservation as `unknown`, and only the typed proof path at the deadline may end one, with
   * its own verdict and withholding. Nothing else is read and nothing is written.
   */
  hasPendingAttempt(input: ProofAttemptWorkInput): Promise<boolean>;
  /**
   * A bounded, non-locking page of this company's outstanding completions.
   *
   * One row is one success the app still owes its own history: a matched settlement wrote it, and it
   * stays an owed repair — including after the grant it records can no longer be used. The page is
   * ordered by the instant each grant was applied, so a row that cannot be repaired cannot starve the
   * work behind it, and every row is only a candidate: the repair re-reads all of it under the
   * conversation's own session lock and the rows that decision holds. Nothing is locked or decided
   * here.
   */
  readOutstandingCompletions(input: ReadOutstandingCompletionsInput): Promise<OutstandingCompletionCandidate[]>;
  /**
   * A bounded, non-locking page of this company's counted slots that are due at their own deadline.
   *
   * One row is one counted slot a caller may never come back for: it is still `pending`, its scope and
   * the issuance intent that issued it are joined, and the canonical deadline — the earlier of the
   * slot's own counted deadline and the issuance's — is at or before `at`. The page is ordered by the
   * instant each slot was counted, so a row that cannot be retired cannot starve the work behind it,
   * and every row is only a candidate: the retirement re-reads all of it under the conversation's own
   * session lock and the rows that decision holds. Nothing is locked, decided or written here.
   */
  readExpiredReservations(input: ReadExpiredReservationsInput): Promise<ExpiredReservationCandidate[]>;
  /**
   * The exact counted slot this pass may finish, or `null` when it is absent or no longer waiting.
   *
   * It is the caller-free counterpart of the submission lookup: a pass with no credential and no
   * public submission identity names the reservation the scan read, and this read proves that row is
   * still the waiting slot of this challenge before any settlement is written for it. Nothing is
   * locked and nothing is decided.
   */
  readPendingReservation(input: PendingReservationLookupInput): Promise<PendingReservation | null>;
  /**
   * The challenge this conversation most recently activated, and the slot it may still be waiting on.
   *
   * It is the one conversation-scoped read a State projection needs, and it takes no lock. The anchor
   * is the newest durable issuance intent of exactly this tenant and conversation whose provider
   * acceptance was bound to it — the row that already names this conversation's own case, principal
   * and contact — and the proof scope, the activated verification and the earliest still-`pending`
   * reservation are left-joined to it. The scope is created lazily by the first reservation, so
   * anchoring on it alone would report an unissued State for an active challenge nobody has answered
   * yet; the intent is committed before the prompt is published.
   *
   * It answers `null` when this conversation has activated no challenge at all, which is the
   * difference between an unissued state and one this read may describe. Nothing is decided, granted
   * or written here, and no submission identity leaves this port: the pending slot is reported by its
   * internal reservation and attempt, never by the opaque reference the caller presented.
   */
  readConversationChallenge(input: ConversationChallengeLookupInput): Promise<ConversationChallengeState | null>;
  /**
   * The immutable verdict of one completion's own recorded submission reference, or `null`.
   *
   * The repair of a historical grant has no caller and therefore no public `S`: it names the exact
   * reference the settlement wrote, and this read is how it proves the verdict it repairs is that
   * slot's own.
   */
  readVerdictForRef(input: ProofVerdictRefLookupInput): Promise<ApiProofVerdict | null>;
}

interface ScopeRow {
  readonly companyId: string;
  readonly verificationId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly attemptLimit: number;
  readonly expiresAt: Date;
  readonly recordedAt: Date;
}

interface VerdictRow {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly result: string;
  readonly effectiveLimit: number;
  readonly effectiveExpiresAt: Date;
  readonly settledAt: Date;
}

interface CompletionRow {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly grantedAt: Date;
  readonly state: string;
  readonly completedAt: Date | null;
}

interface ContinuationRow {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly state: string;
  readonly queuedAt: Date;
  readonly retiredAt: Date | null;
  readonly completedAt: Date | null;
  readonly dueAt: Date | null;
  readonly attemptCount: number;
  readonly scheduleVersion: number;
}

/** One challenge's binding as the active intent and its own verification committed it. */
interface DerivedBindingRow {
  readonly verificationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly attemptLimit: number;
  readonly expiresAt: Date;
}

/** The state of one submission's slot, as the submission lookup reads it. */
interface ReservationRow {
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly reservedAt: Date;
  readonly effectiveExpiresAt: Date;
  readonly outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
}

/** One queued continuation as the bounded scan reads it, joined to the rows its dispatch re-reads. */
interface ContinuationCandidateRow {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
  readonly admittingKidId: string | null;
  readonly eligibleKidId: string | null;
  readonly queuedAt: Date;
  readonly dueAt: Date;
  readonly attemptCount: number;
  readonly scheduleVersion: number;
}

/** One outstanding completion as the bounded internal scan reads it, joined to its conversation. */
interface OutstandingCompletionRow {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly submissionRef: string;
  readonly reservationId: string;
  readonly attemptNumber: number;
  readonly grantedAt: Date;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
}

/** One counted slot due at its own deadline, as the bounded sweep reads it, with its conversation. */
interface ExpiredReservationRow {
  readonly reservationId: string;
  readonly verificationId: string;
  readonly attemptNumber: number;
  readonly reservedAt: Date;
  readonly slotExpiresAt: Date;
  readonly scopeExpiresAt: Date;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
  readonly caseId: string;
  readonly issueKey: string;
  readonly intentId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
}

/** At most this many queued continuations per scan, and the default page. */
const DEFAULT_CONTINUATION_SCAN = 16;
const MAX_CONTINUATION_SCAN = 64;

/** At most this many due counted slots per sweep, and the default page. */
const DEFAULT_RESERVATION_SCAN = 16;
const MAX_RESERVATION_SCAN = 64;

/** At most this many outstanding completions per repair scan, and the default page. */
const DEFAULT_COMPLETION_SCAN = 16;
const MAX_COMPLETION_SCAN = 64;

const SCOPE_COLUMNS = Prisma.sql`
  "companyId", "verificationId", "conversationId", "clientMessageId", "caseId", "challengeAlias",
  "issueKey", "attemptLimit", "expiresAt", "recordedAt"`;

const VERDICT_COLUMNS = Prisma.sql`
  "companyId", "verificationId", "submissionRef", "conversationId", "clientMessageId",
  "challengeAlias", "reservationId", "attemptNumber", "result", "effectiveLimit",
  "effectiveExpiresAt", "settledAt"`;

const COMPLETION_COLUMNS = Prisma.sql`
  "companyId", "verificationId", "submissionRef", "conversationId", "clientMessageId",
  "challengeAlias", "caseId", "reservationId", "attemptNumber", "grantedAt", "state", "completedAt"`;

const CONTINUATION_COLUMNS = Prisma.sql`
  "companyId", "conversationId", "clientMessageId", "challengeAlias", "caseId", "state", "queuedAt",
  "retiredAt", "completedAt", "dueAt", "attemptCount", "scheduleVersion"`;

function toScope(row: ScopeRow): ApiProofScope {
  return {
    companyId: row.companyId,
    verificationId: row.verificationId,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    caseId: row.caseId,
    challengeAlias: row.challengeAlias,
    issueKey: row.issueKey,
    attemptLimit: row.attemptLimit,
    expiresAt: row.expiresAt,
    recordedAt: row.recordedAt,
  };
}

function toVerdict(row: VerdictRow): ApiProofVerdict {
  if (!VERDICT_RESULTS.has(row.result)) {
    throw contractViolation('a stored proof verdict is not a result this release knows', {
      verificationId: row.verificationId,
      result: row.result,
    });
  }
  return {
    companyId: row.companyId,
    verificationId: row.verificationId,
    submissionRef: row.submissionRef,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    reservationId: row.reservationId,
    attemptNumber: row.attemptNumber,
    result: row.result as ProofVerdictResult,
    effectiveLimit: row.effectiveLimit,
    effectiveExpiresAt: row.effectiveExpiresAt,
    settledAt: row.settledAt,
  };
}

function toCompletion(row: CompletionRow): ApiProofCompletion {
  if (!COMPLETION_STATES.has(row.state)) {
    throw contractViolation('a stored proof completion is in a state this release does not know', {
      verificationId: row.verificationId,
      state: row.state,
    });
  }
  return {
    companyId: row.companyId,
    verificationId: row.verificationId,
    submissionRef: row.submissionRef,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    reservationId: row.reservationId,
    attemptNumber: row.attemptNumber,
    grantedAt: row.grantedAt,
    state: row.state as ProofCompletionState,
    completedAt: row.completedAt,
  };
}

function toContinuation(row: ContinuationRow): ApiProofContinuation {
  if (!CONTINUATION_STATES.has(row.state)) {
    throw contractViolation('a stored continuation is in a state this release does not know', {
      conversationId: row.conversationId,
      state: row.state,
    });
  }
  return {
    companyId: row.companyId,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    challengeAlias: row.challengeAlias,
    caseId: row.caseId,
    state: row.state as ContinuationState,
    queuedAt: row.queuedAt,
    retiredAt: row.retiredAt,
    completedAt: row.completedAt,
    dueAt: row.dueAt,
    attemptCount: row.attemptCount,
    scheduleVersion: row.scheduleVersion,
  };
}

function assertCanonicalUuid(value: string, message: string): void {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw contractViolation(message, {});
  }
}

function assertInstant(value: Date, message: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw contractViolation(message, {});
  }
  return value;
}

/**
 * The exact scope of one challenge by its own tenant and verification id.
 *
 * The reserve and settle paths in `verifications.ts` compare this row with the tuple their caller
 * presented, so they settle only the challenge they were given. It is not part of the public
 * repository surface: a caller outside this package reaches a scope by authorized `(C, H)`.
 */
export async function readProofScopeForVerification(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
): Promise<ApiProofScope | null> {
  const rows = await tx.$queryRaw<ScopeRow[]>(Prisma.sql`
    SELECT ${SCOPE_COLUMNS}
    FROM "ConversationProofScope"
    WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${verificationId}::uuid`);
  const row = rows[0];
  return row === undefined ? null : toScope(row);
}

/**
 * The immutable verdict one submission already has on one challenge, or `null`.
 *
 * It is the scoped read the finish and an exact retry answer from: a submission with a verdict is
 * never re-decided, and one without is the only thing a slot may still settle.
 */
export async function readProofVerdictForSubmission(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
  submissionRef: string,
): Promise<ApiProofVerdict | null> {
  const rows = await tx.$queryRaw<VerdictRow[]>(Prisma.sql`
    SELECT ${VERDICT_COLUMNS}
    FROM "ConversationProofVerdict"
    WHERE "companyId" = ${companyId}::uuid
      AND "verificationId" = ${verificationId}::uuid
      AND "submissionRef" = ${submissionRef}::uuid`);
  const row = rows[0];
  return row === undefined ? null : toVerdict(row);
}

/**
 * The outstanding completion one verified submission has, or `null`.
 *
 * A `verified` verdict always has one, written in its own settlement transaction, so an exact retry
 * reads the completion it must repair rather than inventing a second grant.
 */
export async function readProofCompletionForSubmission(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
  submissionRef: string,
): Promise<ApiProofCompletion | null> {
  const rows = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
    SELECT ${COMPLETION_COLUMNS}
    FROM "ConversationProofCompletion"
    WHERE "companyId" = ${companyId}::uuid
      AND "verificationId" = ${verificationId}::uuid
      AND "submissionRef" = ${submissionRef}::uuid`);
  const row = rows[0];
  return row === undefined ? null : toCompletion(row);
}

/**
 * Append the verdict of one settled slot, or read the one that already stands for it.
 *
 * A conflict on either key is a replay only when every fact of the standing row is the fact this
 * call would have written; anything else is a slot or a submission being re-decided, which fails
 * closed instead of overwriting a settled verdict.
 */
export async function insertProofVerdict(
  tx: TransactionClient,
  input: InsertProofVerdictInput,
): Promise<ApiProofVerdict> {
  const inserted = await tx.$queryRaw<VerdictRow[]>(Prisma.sql`
    INSERT INTO "ConversationProofVerdict" (
      "companyId", "verificationId", "submissionRef", "conversationId", "clientMessageId",
      "challengeAlias", "reservationId", "attemptNumber", "result", "effectiveLimit",
      "effectiveExpiresAt", "settledAt")
    VALUES (
      ${input.companyId}::uuid, ${input.verificationId}::uuid, ${input.submissionRef}::uuid,
      ${input.conversationId}::uuid, ${input.clientMessageId}::uuid, ${input.challengeAlias}::uuid,
      ${input.reservationId}::uuid, ${input.attemptNumber}, ${input.result}::"ConversationProofResult",
      ${input.effectiveLimit}, ${input.effectiveExpiresAt}::timestamptz, ${input.settledAt}::timestamptz)
    ON CONFLICT ("companyId", "verificationId", "submissionRef") DO NOTHING
    RETURNING ${VERDICT_COLUMNS}`);
  const created = inserted[0];
  if (created !== undefined) return toVerdict(created);

  const standing = await tx.$queryRaw<VerdictRow[]>(Prisma.sql`
    SELECT ${VERDICT_COLUMNS}
    FROM "ConversationProofVerdict"
    WHERE "companyId" = ${input.companyId}::uuid
      AND "verificationId" = ${input.verificationId}::uuid
      AND "submissionRef" = ${input.submissionRef}::uuid`);
  const row = standing[0];
  if (row === undefined) {
    throw conflict('the proof verdict conflicted with a row that is no longer visible', {
      verificationId: input.verificationId,
    });
  }
  const verdict = toVerdict(row);
  if (
    verdict.reservationId !== input.reservationId ||
    verdict.attemptNumber !== input.attemptNumber ||
    verdict.result !== input.result ||
    verdict.settledAt.getTime() !== input.settledAt.getTime()
  ) {
    throw conflict('the recorded proof verdict differs from this settlement', {
      verificationId: input.verificationId,
      submissionRef: input.submissionRef,
      recorded: verdict.result,
      received: input.result,
    });
  }
  return verdict;
}

/**
 * Write the outstanding completion of one verified verdict, or read the one already recorded.
 *
 * It is written in the settlement transaction, under the same `(C, M, H)`, slot and grant instant, so
 * a success can never exist without the completion that records it or be granted twice.
 */
export async function insertProofCompletion(
  tx: TransactionClient,
  input: InsertProofCompletionInput,
): Promise<ApiProofCompletion> {
  const inserted = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
    INSERT INTO "ConversationProofCompletion" (
      "companyId", "verificationId", "submissionRef", "conversationId", "clientMessageId",
      "challengeAlias", "caseId", "reservationId", "attemptNumber", "grantedAt", "state")
    VALUES (
      ${input.companyId}::uuid, ${input.verificationId}::uuid, ${input.submissionRef}::uuid,
      ${input.conversationId}::uuid, ${input.clientMessageId}::uuid, ${input.challengeAlias}::uuid,
      ${input.caseId}::uuid, ${input.reservationId}::uuid, ${input.attemptNumber},
      ${input.grantedAt}::timestamptz, 'outstanding')
    ON CONFLICT ("companyId", "verificationId", "submissionRef") DO NOTHING
    RETURNING ${COMPLETION_COLUMNS}`);
  const created = inserted[0];
  if (created !== undefined) return toCompletion(created);

  const standing = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
    SELECT ${COMPLETION_COLUMNS}
    FROM "ConversationProofCompletion"
    WHERE "companyId" = ${input.companyId}::uuid
      AND "verificationId" = ${input.verificationId}::uuid
      AND "submissionRef" = ${input.submissionRef}::uuid`);
  const row = standing[0];
  if (row === undefined) {
    throw conflict('the proof completion conflicted with a row that is no longer visible', {
      verificationId: input.verificationId,
    });
  }
  const completion = toCompletion(row);
  if (
    completion.reservationId !== input.reservationId ||
    completion.conversationId !== input.conversationId ||
    completion.clientMessageId !== input.clientMessageId ||
    completion.challengeAlias !== input.challengeAlias
  ) {
    throw conflict('the recorded proof completion differs from this grant', {
      verificationId: input.verificationId,
      submissionRef: input.submissionRef,
    });
  }
  return completion;
}

/**
 * The tenant- and challenge-scoped identity of one submission, or `null` for an unusable one.
 *
 * It is the shared server derivation the slot store uses, applied to the tenant, the challenge and
 * the opaque reference the caller presented — never to the offered answer. The same reference is
 * therefore computed here as was written with the slot, in every process and after a restart.
 */
function submissionRefOf(
  companyId: string,
  verificationId: string,
  submissionId: string,
): string | null {
  if (typeof submissionId !== 'string' || !SUBMISSION_REF.test(submissionId)) return null;
  return challengeSubmissionRequestId(companyId, verificationId, submissionId);
}

/**
 * The exact public `S` one stored slot may be described by, or `null`.
 *
 * A slot holds two identities of the same submission: the public identifier the caller addressed it
 * by, and the scoped reference derived from that identifier, the tenant and the challenge. This read
 * reports the public one only when re-deriving it reproduces the stored reference exactly. A row whose
 * pair disagrees — a value written by something other than the reservation that owns both, or one this
 * release can no longer derive — describes no submission it may name, and a slot written before the
 * public column existed names none at all. Reporting nothing is the honest answer in both cases: the
 * customer is told no hint rather than one the platform cannot stand behind.
 */
export function exactSubmissionId(
  companyId: string,
  verificationId: string,
  apiSubmissionId: string | null,
  submissionRef: string | null,
): string | null {
  if (apiSubmissionId === null || submissionRef === null) return null;
  return submissionRefOf(companyId, verificationId, apiSubmissionId) === submissionRef
    ? apiSubmissionId
    : null;
}

export function createConversationProofRepository(
  context: RepositoryContext,
): ConversationProofRepository {
  const { tx, companyId } = context;

  /** The completion of one exact `(C, M, H)`, optionally locked. */
  async function completionOf(
    input: ProofCompletionLookupInput,
    lock: boolean,
  ): Promise<ApiProofCompletion | null> {
    const rows = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
      SELECT ${COMPLETION_COLUMNS}
      FROM "ConversationProofCompletion"
      WHERE "companyId" = ${companyId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        AND "clientMessageId" = ${input.clientMessageId}::uuid
        AND "challengeAlias" = ${input.challengeAlias}::uuid
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
    const row = rows[0];
    return row === undefined ? null : toCompletion(row);
  }

  /**
   * Whether this challenge's own scope holds a counted slot the provider may still answer.
   *
   * One existence probe over the exact `(C, M)`: a pending reservation of a scope the challenge wrote.
   * It appends nothing and decides nothing, and it is the read the deadline needs before it lets the
   * shared verification settle reconcile that slot.
   */
  async function pendingSlotOf(input: ProofAttemptWorkInput): Promise<boolean> {
    const rows = await tx.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
        FROM "ConversationProofScope" s
        JOIN "VerificationAttemptReservation" r
          ON r."companyId" = s."companyId"
         AND r."verificationId" = s."verificationId"
         AND r."outcome" = 'pending'::"VerificationAttemptOutcome"
        WHERE s."companyId" = ${companyId}::uuid
          AND s."conversationId" = ${input.conversationId}::uuid
          AND s."clientMessageId" = ${input.clientMessageId}::uuid
      ) AS "present"`;
    return rows[0]?.present === true;
  }

  /** The continuation of one exact `(C, M, H)`. */
  async function continuationOf(
    input: ProofCompletionLookupInput,
  ): Promise<ApiProofContinuation | null> {
    const rows = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
      SELECT ${CONTINUATION_COLUMNS}
      FROM "ConversationContinuation"
      WHERE "companyId" = ${companyId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        AND "clientMessageId" = ${input.clientMessageId}::uuid
        AND "challengeAlias" = ${input.challengeAlias}::uuid`);
    const row = rows[0];
    return row === undefined ? null : toContinuation(row);
  }

  return {
    async readScope(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.conversationId, 'a scope lookup names an exact conversation');
      assertCanonicalUuid(input.challengeAlias, 'a scope lookup names an exact challenge alias');
      const rows = await tx.$queryRaw<ScopeRow[]>(Prisma.sql`
        SELECT ${SCOPE_COLUMNS}
        FROM "ConversationProofScope"
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid`);
      const row = rows[0];
      return row === undefined ? null : toScope(row);
    },

    async resolveChallenge(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.conversationId, 'a challenge lookup names an exact conversation');
      assertCanonicalUuid(input.challengeAlias, 'a challenge lookup names an exact challenge alias');

      const scoped = await tx.$queryRaw<ScopeRow[]>(Prisma.sql`
        SELECT ${SCOPE_COLUMNS}
        FROM "ConversationProofScope"
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid`);
      const row = scoped[0];
      if (row !== undefined) {
        const stored = toScope(row);
        return {
          companyId: stored.companyId,
          verificationId: stored.verificationId,
          conversationId: stored.conversationId,
          clientMessageId: stored.clientMessageId,
          caseId: stored.caseId,
          challengeAlias: stored.challengeAlias,
          issueKey: stored.issueKey,
          attemptLimit: stored.attemptLimit,
          expiresAt: stored.expiresAt,
          scoped: true,
        };
      }

      // No scope yet: this challenge activated before the proof scope existed. The binding is taken
      // from the rows that committed it — the active intent of this conversation and alias, joined
      // with its own verification of the same case — so the caller learns `M` from the database and
      // never from a request field.
      const derived = await tx.$queryRaw<DerivedBindingRow[]>(Prisma.sql`
        SELECT i."verificationId", i."clientMessageId", i."caseId", i."challengeAlias",
               i."issueKey", i."attemptLimit",
               LEAST(i."expiresAt", v."expiresAt") AS "expiresAt"
        FROM "ConversationIssuanceIntent" i
        JOIN "VerificationRecord" v
          ON v."companyId" = i."companyId"
         AND v."verificationId" = i."verificationId"
         AND v."caseId" = i."caseId"
        WHERE i."companyId" = ${companyId}::uuid
          AND i."conversationId" = ${input.conversationId}::uuid
          AND i."challengeAlias" = ${input.challengeAlias}::uuid
          AND i."state" = 'active'::"ConversationIssuanceState"
          AND i."activatedAt" IS NOT NULL
        LIMIT 1`);
      const binding = derived[0];
      if (binding === undefined) return null;
      return {
        companyId,
        verificationId: binding.verificationId,
        conversationId: input.conversationId,
        clientMessageId: binding.clientMessageId,
        caseId: binding.caseId,
        challengeAlias: binding.challengeAlias,
        issueKey: binding.issueKey,
        attemptLimit: binding.attemptLimit,
        expiresAt: binding.expiresAt,
        scoped: false,
      };
    },

    async registerScope(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.verificationId, 'a scope registration names an exact challenge');
      const at = assertInstant(input.at, 'a scope registration needs the instant it happened at');

      // Every value is selected, never passed: the active intent of this challenge and its own
      // verification of the same case are the only source of the tuple, and the deadline is the
      // earlier of the two windows. A challenge whose window has already closed writes nothing, so
      // the bounded deadline check can never fail.
      const inserted = await tx.$queryRaw<ScopeRow[]>(Prisma.sql`
        INSERT INTO "ConversationProofScope" (
          "companyId", "verificationId", "conversationId", "clientMessageId", "caseId",
          "challengeAlias", "issueKey", "attemptLimit", "expiresAt", "recordedAt")
        SELECT i."companyId", i."verificationId", i."conversationId", i."clientMessageId", i."caseId",
               i."challengeAlias", i."issueKey", i."attemptLimit",
               LEAST(i."expiresAt", v."expiresAt"), ${at}::timestamptz
        FROM "ConversationIssuanceIntent" i
        JOIN "VerificationRecord" v
          ON v."companyId" = i."companyId"
         AND v."verificationId" = i."verificationId"
         AND v."caseId" = i."caseId"
        WHERE i."companyId" = ${companyId}::uuid
          AND i."verificationId" = ${input.verificationId}::uuid
          AND i."state" = 'active'::"ConversationIssuanceState"
          AND i."activatedAt" IS NOT NULL
          AND LEAST(i."expiresAt", v."expiresAt") > ${at}::timestamptz
        ON CONFLICT ("companyId", "verificationId") DO NOTHING
        RETURNING ${SCOPE_COLUMNS}`);
      const created = inserted[0];
      if (created !== undefined) return toScope(created);

      // A concurrent registration won, or the challenge is no longer active or open: the standing
      // row is the answer either way, and an absent one is nothing this call may invent.
      return readProofScopeForVerification(tx, companyId, input.verificationId);
    },

    async readSubmission(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.conversationId, 'a submission lookup names an exact conversation');
      assertCanonicalUuid(input.challengeAlias, 'a submission lookup names an exact challenge alias');

      const scopes = await tx.$queryRaw<ScopeRow[]>(Prisma.sql`
        SELECT ${SCOPE_COLUMNS}
        FROM "ConversationProofScope"
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid`);
      const scopeRow = scopes[0];
      if (scopeRow === undefined) return { kind: 'absent' };
      const scope = toScope(scopeRow);
      if (scope.clientMessageId !== input.clientMessageId) return { kind: 'absent' };

      const submissionRef = submissionRefOf(companyId, scope.verificationId, input.submissionId);
      if (submissionRef === null) return { kind: 'absent' };

      // One settled submission is answered from its own immutable verdict, and a `verified` one
      // carries the completion the app must finish. Nothing here re-decides either.
      const verdict = await readProofVerdictForSubmission(
        tx,
        companyId,
        scope.verificationId,
        submissionRef,
      );
      if (verdict !== null) {
        return {
          kind: 'verdict',
          verdict,
          completion:
            verdict.result === 'verified'
              ? await readProofCompletionForSubmission(tx, companyId, scope.verificationId, submissionRef)
              : null,
        };
      }

      const slots = await tx.$queryRaw<ReservationRow[]>(Prisma.sql`
        SELECT "reservationId", "attemptNumber", "reservedAt", "effectiveExpiresAt", "outcome"
        FROM "VerificationAttemptReservation"
        WHERE "companyId" = ${companyId}::uuid
          AND "verificationId" = ${scope.verificationId}::uuid
          AND "submissionRef" = ${submissionRef}::uuid`);
      const slot = slots[0];
      if (slot === undefined) return { kind: 'absent' };
      if (slot.outcome === 'pending') {
        return {
          kind: 'pending',
          reservationId: slot.reservationId,
          attemptNumber: slot.attemptNumber,
          reservedAt: slot.reservedAt,
          expiresAt: slot.effectiveExpiresAt,
        };
      }
      return { kind: 'spent', outcome: slot.outcome };
    },

    async readDueContinuations(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a due scan needs the instant it is judged at');
      const limit = Number.isInteger(input.limit)
        ? Math.min(Math.max(input.limit as number, 1), MAX_CONTINUATION_SCAN)
        : DEFAULT_CONTINUATION_SCAN;
      // One page of the rows whose own schedule has come round, ordered by that schedule and then by the
      // row's identity so the order is total: two passes at one instant read the same page in the same
      // order. The pass's instant is the caller's injected clock and never the database's, and it is also
      // the retention bound below, so a pass judges one instant throughout.
      const rows = await tx.$queryRaw<ContinuationCandidateRow[]>(Prisma.sql`
        SELECT c."conversationId", c."clientMessageId", c."challengeAlias", c."caseId",
               v."principalId", v."ownerId", v."address",
               r."admittingKidId", r."eligibleKidId", c."queuedAt",
               c."dueAt", c."attemptCount", c."scheduleVersion"
        FROM "ConversationContinuation" c
        JOIN "ConversationProofCompletion" p
          ON p."companyId" = c."companyId"
         AND p."conversationId" = c."conversationId"
         AND p."clientMessageId" = c."clientMessageId"
         AND p."challengeAlias" = c."challengeAlias"
         AND p."state" = 'completed'::"ConversationProofCompletionState"
        JOIN "Conversation" v
          ON v."companyId" = c."companyId"
         AND v."conversationId" = c."conversationId"
         AND v."caseId" = c."caseId"
        JOIN "ConversationReceipt" r
          ON r."conversationId" = c."conversationId"
         AND r."clientMessageId" = c."clientMessageId"
        WHERE c."companyId" = ${companyId}::uuid
          AND c."state" = 'queued'::"ConversationContinuationState"
          AND c."dueAt" <= ${at}::timestamptz
          AND v."retiredAt" IS NULL
          AND v."retireAt" > ${at}::timestamptz
          AND r."state" = 'accepted'::"ConversationReceiptState"
        ORDER BY c."dueAt" ASC, c."conversationId" ASC, c."clientMessageId" ASC, c."challengeAlias" ASC
        LIMIT ${limit}`);
      return rows.map((row) => ({
        companyId,
        conversationId: row.conversationId,
        clientMessageId: row.clientMessageId,
        challengeAlias: row.challengeAlias,
        caseId: row.caseId,
        principalId: row.principalId,
        ownerId: row.ownerId,
        address: row.address,
        admittingKidId: row.admittingKidId,
        eligibleKidId: row.eligibleKidId,
        queuedAt: row.queuedAt,
        dueAt: row.dueAt,
        attemptCount: row.attemptCount,
        scheduleVersion: row.scheduleVersion,
      }));
    },

    async pauseContinuation(input) {
      assertCompany(context, input.companyId);
      const dueAt = assertInstant(input.dueAt, 'a scheduling move needs the instant it is due at');
      if (!Number.isInteger(input.expectedScheduleVersion) || input.expectedScheduleVersion < 0) {
        throw contractViolation('a scheduling move names the generation it read', {});
      }
      if (!Number.isInteger(input.attemptCount) || input.attemptCount < 1) {
        throw contractViolation('a scheduling move counts the pause it commits', {});
      }
      // `(state, scheduleVersion)` is the compare-and-set: only a row this pass read, still queued at the
      // generation it read, takes the later instant. A row another pass scheduled, a row an explicit
      // authorized rebind reset and a row that reached a terminal state all write nothing, so a delayed
      // pass can never postpone work it no longer owns.
      const rows = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
        UPDATE "ConversationContinuation"
        SET "dueAt" = ${dueAt}::timestamptz,
            "attemptCount" = ${input.attemptCount},
            "scheduleVersion" = "scheduleVersion" + 1
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid
          AND "state" = 'queued'
          AND "scheduleVersion" = ${input.expectedScheduleVersion}
        RETURNING ${CONTINUATION_COLUMNS}`);
      const row = rows[0];
      return row === undefined ? null : toContinuation(row);
    },

    async reauthorizeContinuation(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a rebind needs the instant it happened at');
      // Every queued continuation of this exact `(C, M)`: the receipt the retry re-bound is the
      // admission of that pair, so its continuations are the ones the rebind makes runnable. Each one
      // becomes due at this instant with its counted pauses reset, and its generation advances exactly
      // once — which is what refuses a pause a delayed pass derived from the state before the rebind.
      const rows = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
        UPDATE "ConversationContinuation"
        SET "dueAt" = ${at}::timestamptz,
            "attemptCount" = 0,
            "scheduleVersion" = "scheduleVersion" + 1
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "state" = 'queued'
        RETURNING ${CONTINUATION_COLUMNS}`);
      return rows.length;
    },

    async readCompletion(input) {
      assertCompany(context, input.companyId);
      return completionOf(input, false);
    },

    async lockCompletion(input) {
      assertCompany(context, input.companyId);
      return completionOf(input, true);
    },

    async markComplete(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a completion move needs the instant it happened at');
      // One conditional statement: only an `outstanding` row of this exact tuple moves, so the second
      // completer of the same success changes nothing and reads the state the first one committed.
      const rows = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
        UPDATE "ConversationProofCompletion"
        SET "state" = 'completed', "completedAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid
          AND "state" = 'outstanding'
        RETURNING ${COMPLETION_COLUMNS}`);
      const row = rows[0];
      return row === undefined ? null : toCompletion(row);
    },

    async retireCompletion(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a completion move needs the instant it happened at');
      // A retired completion records no completion instant: nothing ran, and nothing may later claim
      // it did.
      const rows = await tx.$queryRaw<CompletionRow[]>(Prisma.sql`
        UPDATE "ConversationProofCompletion"
        SET "state" = 'retired', "completedAt" = NULL
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid
          AND "state" = 'outstanding'
        RETURNING ${COMPLETION_COLUMNS}`);
      const row = rows[0];
      if (row === undefined) return null;
      // The moved row keeps the grant instant it was written with; `retired` states no completion
      // instant, and the bounded audit of the repair is the caller's own event.
      return toCompletion(row);
    },

    async readContinuation(input) {
      assertCompany(context, input.companyId);
      return continuationOf(input);
    },

    async enqueueContinuation(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a continuation enqueue needs the instant it happened at');
      // The conflict target is the held continuation's own identity, so a replayed acknowledgement of
      // the same proof queues nothing a second time and the first row stands.
      // A new continuation is due at the instant it is queued: it has not paused, so its counted attempts
      // and its scheduling generation both start at zero.
      const inserted = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
        INSERT INTO "ConversationContinuation" (
          "companyId", "conversationId", "clientMessageId", "challengeAlias", "caseId", "state",
          "queuedAt", "dueAt", "attemptCount", "scheduleVersion")
        VALUES (
          ${companyId}::uuid, ${input.conversationId}::uuid, ${input.clientMessageId}::uuid,
          ${input.challengeAlias}::uuid, ${input.caseId}::uuid, 'queued', ${at}::timestamptz,
          ${at}::timestamptz, 0, 0)
        ON CONFLICT ("companyId", "conversationId", "clientMessageId", "challengeAlias") DO NOTHING
        RETURNING ${CONTINUATION_COLUMNS}`);
      const created = inserted[0];
      if (created !== undefined) return { kind: 'queued', continuation: toContinuation(created) };

      const existing = await continuationOf(input);
      if (existing === null) {
        throw conflict('the continuation conflicted with a row that is no longer visible', {
          conversationId: input.conversationId,
        });
      }
      return { kind: 'existing', continuation: existing };
    },

    async retireContinuation(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a continuation move needs the instant it happened at');
      // A retired continuation carries no schedule: the migration's check demands the due instant is
      // cleared in the same statement that stamps the terminal one, so nothing can attempt it again.
      const rows = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
        UPDATE "ConversationContinuation"
        SET "state" = 'retired', "retiredAt" = ${at}::timestamptz, "dueAt" = NULL
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid
          AND "state" = 'queued'
        RETURNING ${CONTINUATION_COLUMNS}`);
      const row = rows[0];
      return row === undefined ? null : toContinuation(row);
    },

    async completeContinuation(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a continuation move needs the instant it happened at');
      // `queued` is the compare-and-set: a continuation another pass already finished or retired is left
      // exactly as it stands, and the caller reads that as "not this turn's reply".
      // A finished continuation carries no schedule either: the same statement stamps the finish and
      // clears the due instant, so a finished turn is never this queue's work again.
      const rows = await tx.$queryRaw<ContinuationRow[]>(Prisma.sql`
        UPDATE "ConversationContinuation"
        SET "state" = 'completed', "completedAt" = ${at}::timestamptz, "dueAt" = NULL
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "challengeAlias" = ${input.challengeAlias}::uuid
          AND "state" = 'queued'
        RETURNING ${CONTINUATION_COLUMNS}`);
      const row = rows[0];
      return row === undefined ? null : toContinuation(row);
    },

    async hasPendingAttempt(input) {
      assertCompany(context, input.companyId);
      return pendingSlotOf(input);
    },

    async hasOutstandingWork(input) {
      assertCompany(context, input.companyId);
      // One existence probe over this exact `(C, M)`: a slot of its challenge that the provider may
      // still answer, or a verified completion the app has not repaired or completed yet.
      if (await pendingSlotOf(input)) return true;
      const rows = await tx.$queryRaw<{ present: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM "ConversationProofCompletion" c
          WHERE c."companyId" = ${companyId}::uuid
            AND c."conversationId" = ${input.conversationId}::uuid
            AND c."clientMessageId" = ${input.clientMessageId}::uuid
            AND c."state" = 'outstanding'
        ) AS "present"`;
      return rows[0]?.present === true;
    },

    async readOutstandingCompletions(input) {
      assertCompany(context, input.companyId);
      const limit = Number.isInteger(input.limit)
        ? Math.min(Math.max(input.limit as number, 1), MAX_COMPLETION_SCAN)
        : DEFAULT_COMPLETION_SCAN;
      // The conversation is joined on its own case so the session lock this row is repaired under is
      // the one its challenge belongs to; a conversation that moved to another case names no candidate
      // here and stays for the authorized completer instead.
      const rows = await tx.$queryRaw<OutstandingCompletionRow[]>(Prisma.sql`
        SELECT p."conversationId", p."clientMessageId", p."challengeAlias", p."caseId",
               p."verificationId", p."submissionRef", p."reservationId", p."attemptNumber",
               p."grantedAt", v."principalId", v."ownerId", v."address"
        FROM "ConversationProofCompletion" p
        JOIN "Conversation" v
          ON v."companyId" = p."companyId"
         AND v."conversationId" = p."conversationId"
         AND v."caseId" = p."caseId"
        WHERE p."companyId" = ${companyId}::uuid
          AND p."state" = 'outstanding'::"ConversationProofCompletionState"
        ORDER BY p."grantedAt" ASC, p."conversationId" ASC
        LIMIT ${limit}`);
      return rows.map((row) => ({
        companyId,
        conversationId: row.conversationId,
        clientMessageId: row.clientMessageId,
        challengeAlias: row.challengeAlias,
        caseId: row.caseId,
        verificationId: row.verificationId,
        submissionRef: row.submissionRef,
        reservationId: row.reservationId,
        attemptNumber: row.attemptNumber,
        grantedAt: row.grantedAt,
        principalId: row.principalId,
        ownerId: row.ownerId,
        address: row.address,
      }));
    },

    async readVerdictForRef(input) {
      assertCompany(context, input.companyId);
      if (!CANONICAL_UUID.test(input.verificationId)) return null;
      if (!CANONICAL_UUID.test(input.submissionRef)) return null;
      return readProofVerdictForSubmission(tx, companyId, input.verificationId, input.submissionRef);
    },

    async readExpiredReservations(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at, 'a deadline sweep needs the instant it is judged at');
      const limit = Number.isInteger(input.limit)
        ? Math.min(Math.max(input.limit as number, 1), MAX_RESERVATION_SCAN)
        : DEFAULT_RESERVATION_SCAN;
      // One page of slots that are still waiting at their own canonical deadline. The scope is the
      // challenge's own committed binding, the intent is the hold it was issued on and the
      // conversation is joined on that same case, so the session lock this row is retired under is
      // the one its challenge belongs to. `LEAST` is the canonical deadline: a slot whose counted
      // deadline or issuance deadline is at or before this instant can no longer be answered.
      const rows = await tx.$queryRaw<ExpiredReservationRow[]>(Prisma.sql`
        SELECT r."reservationId", r."verificationId", r."attemptNumber", r."reservedAt",
               r."effectiveExpiresAt" AS "slotExpiresAt", s."expiresAt" AS "scopeExpiresAt",
               s."conversationId", s."clientMessageId", s."challengeAlias", s."caseId", s."issueKey",
               i."intentId", v."principalId", v."ownerId", v."address"
        FROM "VerificationAttemptReservation" r
        JOIN "ConversationProofScope" s
          ON s."companyId" = r."companyId"
         AND s."verificationId" = r."verificationId"
        JOIN "ConversationIssuanceIntent" i
          ON i."companyId" = s."companyId"
         AND i."conversationId" = s."conversationId"
         AND i."clientMessageId" = s."clientMessageId"
         AND i."challengeAlias" = s."challengeAlias"
        JOIN "Conversation" v
          ON v."companyId" = s."companyId"
         AND v."conversationId" = s."conversationId"
         AND v."caseId" = s."caseId"
         AND v."principalId" = i."principalId"
        WHERE r."companyId" = ${companyId}::uuid
          AND r."outcome" = 'pending'::"VerificationAttemptOutcome"
          AND LEAST(r."effectiveExpiresAt", s."expiresAt") <= ${at.toISOString()}::timestamptz
        ORDER BY r."reservedAt" ASC, r."reservationId" ASC
        LIMIT ${limit}`);
      return rows.map((row) => ({
        companyId,
        conversationId: row.conversationId,
        clientMessageId: row.clientMessageId,
        challengeAlias: row.challengeAlias,
        caseId: row.caseId,
        verificationId: row.verificationId,
        issueKey: row.issueKey,
        intentId: row.intentId,
        reservationId: row.reservationId,
        attemptNumber: row.attemptNumber,
        reservedAt: row.reservedAt,
        slotExpiresAt: row.slotExpiresAt,
        expiresAt: new Date(
          Math.min(row.slotExpiresAt.getTime(), row.scopeExpiresAt.getTime()),
        ),
        principalId: row.principalId,
        ownerId: row.ownerId,
        address: row.address,
      }));
    },

    async readPendingReservation(input) {
      assertCompany(context, input.companyId);
      if (!CANONICAL_UUID.test(input.verificationId)) return null;
      if (!CANONICAL_UUID.test(input.reservationId)) return null;
      const rows = await tx.$queryRaw<
        {
          reservationId: string;
          verificationId: string;
          attemptNumber: number;
          reservedAt: Date;
          effectiveExpiresAt: Date;
        }[]
      >`SELECT "reservationId", "verificationId", "attemptNumber", "reservedAt", "effectiveExpiresAt"
        FROM "VerificationAttemptReservation"
        WHERE "companyId" = ${companyId}::uuid
          AND "verificationId" = ${input.verificationId}::uuid
          AND "reservationId" = ${input.reservationId}::uuid
          AND "outcome" = 'pending'::"VerificationAttemptOutcome"`;
      const row = rows[0];
      if (row === undefined) return null;
      return {
        reservationId: row.reservationId,
        verificationId: row.verificationId,
        attemptNumber: row.attemptNumber,
        reservedAt: row.reservedAt,
        slotExpiresAt: row.effectiveExpiresAt,
      };
    },

    async readConversationChallenge(input) {
      assertCompany(context, input.companyId);
      if (!CANONICAL_UUID.test(input.conversationId)) return null;
      // The newest activated challenge of this exact conversation. The anchor is the issuance intent,
      // not the proof scope: the intent is committed before the prompt is published and before any
      // attempt exists, while the scope is written lazily by the first reservation — so a scope-only
      // read reports nothing at all for the one challenge the customer is currently looking at.
      //
      // Every join repeats the intent's own binding instead of trusting a caller: the verification is
      // the one this intent activated for this case, the conversation is this intent's conversation
      // under this intent's principal, and the pending slot is a reservation of this verification. The
      // deadline is the canonical `LEAST` of the three windows, and the stage, activation, prompt and
      // verification statuses travel with it so the projection describes what was actually committed.
      //
      // The two slots travel as the identities they were counted under: the one still waiting, and the
      // one whose check matched — the submission each of them may be presented again by. Each pair is
      // returned only after this read re-derives the stored scoped reference from the stored public
      // identity, so a row whose two identities disagree describes no submission at all.
      // One statement, no lock: a read never waits on the writers it describes, and a slot that
      // settles while this runs simply stops being reported.
      const rows = await tx.$queryRaw<
        {
          challengeAlias: string;
          caseId: string;
          clientMessageId: string;
          verificationId: string;
          expiresAt: Date;
          issuanceState: string;
          activatedAt: Date | null;
          promptedAt: Date | null;
          verificationStatus: string;
          pendingReservationId: string | null;
          pendingAttemptNumber: number | null;
          pendingApiSubmissionId: string | null;
          pendingSubmissionRef: string | null;
          pendingExpiresAt: Date | null;
          verifiedApiSubmissionId: string | null;
          verifiedSubmissionRef: string | null;
        }[]
      >`SELECT i."challengeAlias", i."caseId", i."clientMessageId", i."verificationId",
               LEAST(i."expiresAt", v."expiresAt", COALESCE(s."expiresAt", v."expiresAt")) AS "expiresAt",
               i."state"::text AS "issuanceState", i."activatedAt", i."promptedAt",
               v."status"::text AS "verificationStatus",
               slot."reservationId" AS "pendingReservationId",
               slot."attemptNumber" AS "pendingAttemptNumber",
               slot."apiSubmissionId" AS "pendingApiSubmissionId",
               slot."submissionRef" AS "pendingSubmissionRef",
               slot."effectiveExpiresAt" AS "pendingExpiresAt",
               verified."apiSubmissionId" AS "verifiedApiSubmissionId",
               verified."submissionRef" AS "verifiedSubmissionRef"
        FROM "ConversationIssuanceIntent" i
        JOIN "VerificationRecord" v
          ON v."companyId" = i."companyId"
         AND v."verificationId" = i."verificationId"
         AND v."caseId" = i."caseId"
        JOIN "Conversation" c
          ON c."companyId" = i."companyId"
         AND c."conversationId" = i."conversationId"
         AND c."caseId" = i."caseId"
         AND c."principalId" = i."principalId"
        LEFT JOIN "ConversationProofScope" s
          ON s."companyId" = i."companyId"
         AND s."verificationId" = i."verificationId"
        LEFT JOIN LATERAL (
          SELECT r."reservationId", r."attemptNumber", r."apiSubmissionId", r."submissionRef",
                 r."effectiveExpiresAt"
          FROM "VerificationAttemptReservation" r
          WHERE r."companyId" = i."companyId"
            AND r."verificationId" = i."verificationId"
            AND r."outcome" = 'pending'::"VerificationAttemptOutcome"
          ORDER BY r."attemptNumber" ASC
          LIMIT 1
        ) slot ON TRUE
        LEFT JOIN LATERAL (
          SELECT r."apiSubmissionId", r."submissionRef"
          FROM "VerificationAttemptReservation" r
          WHERE r."companyId" = i."companyId"
            AND r."verificationId" = i."verificationId"
            AND r."outcome" = 'matched'::"VerificationAttemptOutcome"
          ORDER BY r."attemptNumber" DESC
          LIMIT 1
        ) verified ON TRUE
        WHERE i."companyId" = ${companyId}::uuid
          AND i."conversationId" = ${input.conversationId}::uuid
          AND i."activatedAt" IS NOT NULL
        ORDER BY i."activatedAt" DESC, i."intentId" DESC
        LIMIT 1`;
      const row = rows[0];
      if (row === undefined) return null;
      const issuanceState = CHALLENGE_ISSUANCE_STATES.find((state) => state === row.issuanceState);
      const verificationStatus = CHALLENGE_VERIFICATION_STATUSES.find(
        (status) => status === row.verificationStatus,
      );
      // A row whose stored stage or verification status this release does not know is not a challenge
      // it may describe: the relation's own enums make this unreachable, and the caller refuses.
      if (issuanceState === undefined || verificationStatus === undefined) return null;
      return {
        challengeAlias: row.challengeAlias,
        caseId: row.caseId,
        clientMessageId: row.clientMessageId,
        verificationId: row.verificationId,
        expiresAt: row.expiresAt,
        issuanceState,
        activatedAt: row.activatedAt,
        promptedAt: row.promptedAt,
        verificationStatus,
        pendingReservationId: row.pendingReservationId,
        pendingAttemptNumber: row.pendingAttemptNumber,
        pendingSubmissionId: exactSubmissionId(
          companyId,
          row.verificationId,
          row.pendingApiSubmissionId,
          row.pendingSubmissionRef,
        ),
        pendingSubmissionExpiresAt: row.pendingExpiresAt,
        verifiedSubmissionId: exactSubmissionId(
          companyId,
          row.verificationId,
          row.verifiedApiSubmissionId,
          row.verifiedSubmissionRef,
        ),
      };
    },
  };
}
