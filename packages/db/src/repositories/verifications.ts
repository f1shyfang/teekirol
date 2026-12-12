/**
 * Scoped verification metadata and durable attempt reservations.
 *
 * The secrets of a verification (codes, responses, documents) are never stored:
 * the contract only allows `secretsRecorded: false`, and the row is rejected if it
 * ever says otherwise. `settle` moves a verification from one status to the next
 * conditionally, synchronizes the current case summary, and records the first
 * successful verification milestone while the case is still newly opened.
 *
 * `reserveAttempt` and `completeAttempt` are the proof-check path. A slot is counted and
 * numbered in one conditional statement *before* the provider is asked anything, so two
 * answers arriving together cannot make more provider calls than the challenge allows, and a
 * crash between the call and its result leaves the slot spent. The reservation carries no
 * proof material: a number, the limits in force, a typed outcome and the opaque identity of the
 * submission it was taken for. One submission therefore holds one slot: a repeat of the same
 * reference is answered from the slot it already has, and a success reconciles every sibling
 * slot that is still waiting in the same transaction that grants it.
 *
 * Beside that mutable state, each step appends typed, proof-free evidence to the company
 * decision ledger in the same transaction: a reserve decision when the slot is taken, a
 * settlement decision when it is finished or abandoned, and a refusal decision when a
 * submission is refused before any slot exists. The evidence is keyed by the opaque
 * verification id and the slot number, so a slot's history is a linked pair and a replay
 * appends nothing.
 */
import { randomUUID } from 'node:crypto';

import {
  CHALLENGE_REFUSE_STAGE,
  CHALLENGE_RESERVATION_IDLE_SECONDS,
  CHALLENGE_RESERVE_STAGE,
  challengeBlockReason,
  challengeDecisionId,
  challengeRefusalDecision,
  challengeReserveDecision,
  challengeResultDecision,
  effectiveChallengePolicy,
  evaluateChallengeUse,
  challengeRefusalOf,
  challengeSubmissionRefusalDecision,
  challengeSubmissionRequestId,
  resolveChallengePolicy,
  type ChallengeBlockReason,
  type ChallengeRefusal,
  type ChallengeResult,
} from '@teekirol/guardrails';
import {
  GUARD_DEFAULT_SETTINGS_REVISION,
  verificationSchema,
  type GuardDecision,
  type Verification,
  type VerificationStatus,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext, type TransactionClient } from '../context.js';
import { actionKindToDb, parseContract, toDate } from '../contract.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import { readVerification } from '../read.js';
import { toVerification } from '../serialize.js';
import {
  insertProofCompletion,
  insertProofVerdict,
  readProofCompletionForSubmission,
  readProofScopeForVerification,
  readProofVerdictForSubmission,
  type ApiProofCompletion,
  type ApiProofScope,
  type ApiProofVerdict,
  type ProofVerdictResult,
} from './conversation-proof.js';
import { createGuardRepository } from './guardrails.js';

export interface SettleVerificationInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The status the caller observed; a concurrent settle loses instead of overwriting. */
  readonly expectedStatus: VerificationStatus;
  /** When spending an attempt, require the observed count and a remaining slot. */
  readonly expectedAttemptsUsed?: number;
  readonly status: VerificationStatus;
  readonly attemptsUsed?: number;
  /**
   * When set, the conditional update also requires `expiresAt > this instant`, so an
   * expired challenge cannot consume an attempt even when two submissions race.
   */
  readonly notExpiredAfter?: string;
  readonly completedAt?: string;
  readonly failureReason?: Verification['failureReason'];
  /**
   * When set, the transition is refused while any reservation of this verification is still
   * waiting for a result. A challenge cannot be declared exhausted while a slot it already
   * gave out may still answer.
   */
  readonly requireNoPendingReservations?: boolean;
}

/** One durable, numbered proof-check slot. It holds no response and no provider material. */
export interface AttemptReservation {
  readonly reservationId: string;
  readonly companyId: string;
  readonly verificationId: string;
  /** 1-based slot number, assigned from the persisted count. The trusted reservation identity. */
  readonly attemptNumber: number;
  readonly reservedAt: string;
  /** The effective limits in force when the slot was taken. The finish applies these. */
  readonly effectiveLimit: number;
  readonly effectiveExpiresAt: string;
  readonly outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
  readonly completedAt?: string;
}

export interface ReserveAttemptStoreInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The server instant the answer arrived; the expiry comparison uses it. */
  readonly attemptedAt: string;
  /** The count the caller last read. The spend only succeeds while it still holds. */
  readonly expectedAttemptsUsed: number;
  /** The effective attempt ceiling: the smaller of the baseline, the tenant revision and code. */
  readonly attempts: number;
  /** The effective lifetime, applied from the challenge's own issue instant. */
  readonly lifetimeSeconds: number;
  /**
   * The opaque submission reference the server accepted for this attempt, when it had one.
   *
   * It names the submission, never the offered answer: the identity written with the slot is
   * derived from the tenant, the challenge and this value, so the same reference finds the slot
   * it already has instead of taking a second one.
   */
  readonly submissionId?: string;
}

export type ReserveAttemptStoreResult =
  | { readonly kind: 'reserved'; readonly verification: Verification; readonly reservation: AttemptReservation }
  | { readonly kind: 'not_found' }
  /** Another answer already spent this slot; the persisted count moved under the caller. */
  | { readonly kind: 'attempt_conflict'; readonly verification: Verification }
  /** The challenge may not consume an attempt: expired, exhausted, not pending or malformed. */
  | { readonly kind: 'blocked'; readonly reason: ChallengeBlockReason; readonly verification: Verification }
  /**
   * This submission already has a slot: nothing was spent, nothing was appended and the caller is
   * answered from the outcome on record, even when the challenge has since been locked.
   * `attemptsRemaining` is the budget the pure judgement reports under the policy in force now;
   * the slot's own recorded effective limit is left as recorded.
   */
  | {
      readonly kind: 'recorded';
      readonly verification: Verification;
      readonly reservation: AttemptReservation;
      readonly outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
      readonly attemptsRemaining: number;
    };

export interface CompleteAttemptStoreInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The reservation identity the store issued; never a value the caller invents. */
  readonly reservationId: string;
  readonly outcome: 'matched' | 'mismatched' | 'unknown';
  /** The server instant the result was known, or the instant the outcome was abandoned. */
  readonly completedAt: string;
  /**
   * Opt in to the proof-expiry fence, with the current effective lifetime in force.
   *
   * With a fence the finish is decided at an instant sampled from the transaction clock *after*
   * the verification and reservation row locks, and the deadline is re-derived from the current
   * lifetime as well as the record's and the slot's own expiry: a result that is late — because
   * the caller, an ownership check or a lock wait crossed the deadline — settles as `unknown`
   * instead of being applied. A caller that already fixed the instant for a replay of a
   * historical clock omits it and keeps the supplied `completedAt`.
   */
  readonly fence?: { readonly lifetimeSeconds: number };
  /**
   * The opaque submission reference the server accepted for this attempt, when it had one.
   *
   * It names the submission, never the offered answer: the successful reference written with a
   * match is derived from the tenant, the challenge and this value, and only a well-shaped
   * value can produce one. Absent — or not the accepted shape — leaves the success unattributed,
   * which answers no question about any submission instead of guessing at one.
   */
  readonly submissionId?: string;
}

export type CompleteAttemptStoreResult =
  | { readonly kind: 'settled'; readonly verification: Verification }
  /** The result is linked to the reservation, but the verification had already moved on. */
  | {
      readonly kind: 'superseded';
      readonly verification: Verification;
      readonly reason: 'verification_expired' | 'verification_not_pending';
    }
  /** This reservation is no longer the one that may finish: it is already complete. */
  | { readonly kind: 'stale_reservation'; readonly verification: Verification }
  | { readonly kind: 'not_found' };

/**
 * The exact API challenge/held tuple one issue of a Conversations challenge is proved under.
 *
 * It is the conversation `C`, the held message `M` and the public alias `H` of the challenge. The
 * tuple is compared with the scope the activation recorded, so the API path only ever settles the
 * challenge it was given: no caller case, address, session or subject can re-point it.
 */
export interface ApiChallengeTuple {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
}

/**
 * One counted attempt of an already-issued API challenge.
 *
 * It carries the same limits the generic path takes, resolved by the caller from the revision in
 * force, plus the exact API tuple. `submissionId` is required: every API submission has a public
 * identity `S`, and the verdict of the slot it takes is keyed by that identity.
 */
export interface ReserveApiAttemptStoreInput extends ApiChallengeTuple {
  readonly companyId: string;
  readonly verificationId: string;
  /** The server instant the answer arrived; the expiry comparison uses it. */
  readonly attemptedAt: string;
  /** The count the caller last read. The spend only succeeds while it still holds. */
  readonly expectedAttemptsUsed: number;
  /** The effective attempt ceiling: the smaller of the baseline, the tenant revision and code. */
  readonly attempts: number;
  /** The effective lifetime, applied from the challenge's own issue instant. */
  readonly lifetimeSeconds: number;
  /** The opaque submission reference the server accepted for this attempt. */
  readonly submissionId: string;
}

export type ReserveApiAttemptStoreResult =
  | {
      readonly kind: 'reserved';
      readonly verification: Verification;
      readonly reservation: AttemptReservation;
      /** The API scope the slot was taken under. */
      readonly scope: ApiProofScope;
    }
  | { readonly kind: 'not_found' }
  /** The caller is not on this challenge's exact API tuple, or its case is not a proven API case. */
  | { readonly kind: 'scope_mismatch' }
  /** This exact submission already holds a slot: answered from its outcome, nothing was spent. */
  | {
      readonly kind: 'recorded';
      readonly verification: Verification;
      readonly reservation: AttemptReservation;
      readonly outcome: AttemptOutcomeState;
      readonly attemptsRemaining: number;
    }
  /** Another answer already spent this slot; the persisted count moved under the caller. */
  | { readonly kind: 'attempt_conflict'; readonly verification: Verification }
  /** The challenge may not consume an attempt: expired, exhausted, not pending or malformed. */
  | { readonly kind: 'blocked'; readonly reason: ChallengeBlockReason; readonly verification: Verification }
  /**
   * Another submission of this challenge is still waiting for its result.
   *
   * No slot is taken, nothing is appended and no provider is asked: one proof check per challenge is
   * in flight, and the fresh request is answered as temporarily unavailable until that slot settles
   * or the deadline retires it. The API path never relaxes this by retiring an idle slot: an
   * unresolved observation is looked up, never replaced.
   */
  | { readonly kind: 'pending'; readonly verification: Verification };

/** The finish of one counted API slot: the typed result its provider check reached. */
export interface SettleApiAttemptStoreInput extends ApiChallengeTuple {
  readonly companyId: string;
  readonly verificationId: string;
  /** The reservation identity the store issued; never a value the caller invents. */
  readonly reservationId: string;
  readonly outcome: 'matched' | 'mismatched' | 'unknown';
  /** The server instant the result was known, or the instant the outcome was abandoned. */
  readonly completedAt: string;
  /**
   * Opt in to the proof-expiry fence, with the current effective lifetime in force. The finish then
   * samples the trusted transaction clock after both row locks, and bounds the deadline by the
   * scope's own issuance deadline as well, so a result that is late settles as `unknown`.
   */
  readonly fence?: { readonly lifetimeSeconds: number };
}

export type SettleApiAttemptStoreResult =
  /**
   * The slot settled with its immutable verdict, and — on a match — the outstanding completion the
   * completer transaction repairs. `verified` is the only result that grants anything.
   */
  | {
      readonly kind: 'settled';
      readonly verification: Verification;
      readonly verdict: ApiProofVerdict;
      readonly completion: ApiProofCompletion | null;
    }
  /** This submission's verdict already stands: answered from it, nothing was re-decided. */
  | {
      readonly kind: 'recorded';
      readonly verification: Verification;
      readonly verdict: ApiProofVerdict;
      readonly completion: ApiProofCompletion | null;
    }
  /** The result was recorded against the slot, but the challenge had already moved on. */
  | {
      readonly kind: 'superseded';
      readonly verification: Verification;
      readonly verdict: ApiProofVerdict;
      readonly reason: 'verification_expired' | 'verification_not_pending';
    }
  /** This reservation is not the slot that may finish: it is absent or already complete. */
  | { readonly kind: 'stale_reservation'; readonly verification: Verification }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'scope_mismatch' };

export interface RecordTerminalSubmissionStoreInput {
  readonly companyId: string;
  readonly verificationId: string;
  /**
   * The opaque submission reference the server accepted for this attempt: a bounded client
   * correlation value, or one it generated for the attempt itself. It is routing metadata
   * only and never the offered answer.
   */
  readonly submissionId: string;
  /** The typed disposition this submission is refused with. It carries no proof material. */
  readonly reason: ChallengeRefusal;
  /** The server instant the submission arrived. Recorded once, never used for equality. */
  readonly at: string;
}

export type RecordTerminalSubmissionStoreResult =
  /**
   * The submission has one recorded disposition. `replayed` means this exact submission was
   * already recorded and nothing was appended; `reason` is then the disposition on record, not
   * the one the caller would have chosen now.
   */
  | { readonly kind: 'recorded'; readonly reason: ChallengeRefusal; readonly replayed: boolean }
  | { readonly kind: 'not_found' };

/** The typed state one slot can hold. `pending` means the provider may still answer it. */
export type AttemptOutcomeState = 'pending' | 'matched' | 'mismatched' | 'unknown';

/** One submission's slot, as the durable record holds it: its typed state and the ceiling it spent. */
export interface AttemptSlotRecord {
  readonly outcome: AttemptOutcomeState;
  /** The attempt ceiling recorded with the slot, which a remaining count is read from. */
  readonly effectiveLimit: number;
}

/**
 * One submission, asked which slot it already spent on this challenge.
 *
 * The identity is the tenant, the challenge and the opaque reference the server accepted for the
 * submission — never the offered answer, the challenge handle or a clock reading. The reference is
 * derived the same way the slot wrote it, so a repeat of a submission finds that submission's slot
 * and nothing else, in every process and after a restart.
 */
export interface AttemptOutcomeLookupInput {
  readonly companyId: string;
  readonly verificationId: string;
  readonly submissionId: string;
}

/**
 * One submission, asked whether it is the one this challenge succeeded on.
 *
 * The identity is the tenant, the challenge and the opaque reference the server accepted for the
 * submission — never the offered answer. The reference is derived the same way the success wrote
 * it, so the comparison is against an opaque scoped id, not against anything a caller sent.
 */
export interface HasSuccessfulProofSubmissionInput {
  readonly companyId: string;
  readonly verificationId: string;
  /** The opaque submission reference presented by the reader. Not proof material. */
  readonly submissionId: string;
}

interface ReservationRow {
  reservationId: string;
  companyId: string;
  verificationId: string;
  attemptNumber: number;
  reservedAt: Date;
  effectiveLimit: number;
  effectiveExpiresAt: Date;
  outcome: 'pending' | 'matched' | 'mismatched' | 'unknown';
  completedAt: Date | null;
  submissionRef: string | null;
}

function toReservation(row: ReservationRow): AttemptReservation {
  return {
    reservationId: row.reservationId,
    companyId: row.companyId,
    verificationId: row.verificationId,
    attemptNumber: row.attemptNumber,
    reservedAt: row.reservedAt.toISOString(),
    effectiveLimit: row.effectiveLimit,
    effectiveExpiresAt: row.effectiveExpiresAt.toISOString(),
    outcome: row.outcome,
    ...(row.completedAt === null ? {} : { completedAt: row.completedAt.toISOString() }),
  };
}

/**
 * The earliest instant at which this slot can no longer be applied.
 *
 * The record's own expiry, the expiry recorded with the slot and — when the caller supplies the
 * current lifetime — the issue instant plus that lifetime all bound the challenge, and the
 * earliest of them wins. A tenant that tightened the lifetime after the slot was taken therefore
 * shortens the deadline instead of being ignored, and an unreadable bound is dropped rather than
 * read as an unlimited challenge.
 */
function effectiveExpiry(
  verification: Verification,
  reservationExpiresAt: number,
  lifetimeSeconds?: number,
): number {
  const bounds = [Date.parse(verification.expiresAt), reservationExpiresAt];
  if (lifetimeSeconds !== undefined) {
    const issued = Date.parse(verification.startedAt);
    if (Number.isFinite(issued)) bounds.push(issued + lifetimeSeconds * 1000);
  }
  const finite = bounds.filter((bound) => Number.isFinite(bound));
  return finite.length === 0 ? Number.NEGATIVE_INFINITY : Math.min(...finite);
}

/**
 * The accepted shape of an opaque submission reference.
 *
 * The value only selects which record a submission is, so it is bounded and opaque: a caller can
 * name its own submission and nothing else. It is routing metadata and never proof material.
 */
const SUBMISSION_REF = /^[A-Za-z0-9._:-]{1,120}$/;

/**
 * The tenant- and challenge-scoped identity of one submission, or `null`.
 *
 * Derived with the guardrail's own submission scope from the tenant, the challenge and the
 * explicit reference the server accepted, so the value names the submission wherever it is
 * recomputed — in another process, after a restart — and a different submission of the same
 * challenge names a different one, even in the same tick. The same derivation writes the slot
 * the submission took and the success it earned, so the two can never disagree about which
 * submission they belong to. `null` means the caller named no usable submission: an absent value
 * or one outside the accepted shape is never attributed to a slot or a success.
 */
function deriveSubmissionRef(
  companyId: string,
  verificationId: string,
  submissionId: string | undefined,
): string | null {
  if (submissionId === undefined || !SUBMISSION_REF.test(submissionId)) return null;
  return challengeSubmissionRequestId(companyId, verificationId, submissionId);
}

/**
 * The exact public `S` one slot may record beside its derived reference, or `null`.
 *
 * The contract addresses a submission by a canonical lowercase UUIDv4 and by nothing else, so that
 * exact spelling is the only one this release stores: an opaque-but-accepted reference of any other
 * shape names a slot that has no public identity to report. The value is the caller's own routing
 * metadata — never the offered answer, the challenge handle, the subject or a hash of any of them —
 * and it is written in the same statement as the reference derived from it, so a reader can re-derive
 * the one from the other instead of trusting either alone.
 */
function publicSubmissionId(submissionId: string | undefined): string | null {
  if (submissionId === undefined) return null;
  return CANONICAL_PUBLIC_SUBMISSION.test(submissionId) ? submissionId : null;
}

/** The one public identifier shape `submitVerification` and `retryVerification` accept as `S`. */
const CANONICAL_PUBLIC_SUBMISSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Keep the case summary equal to the verification it summarizes. */
async function syncCaseSummary(
  tx: TransactionClient,
  companyId: string,
  verificationId: string,
  caseId: string | null,
  status: VerificationStatus,
  expiresAt: Date,
): Promise<void> {
  if (caseId === null) return;
  await tx.$queryRaw`
    UPDATE "ServiceCase" c
    SET "verificationStatus" = ${status}::"VerificationStatus",
        "verificationExpiresAt" = ${expiresAt}::timestamptz,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE c."companyId" = ${companyId}::uuid
      AND c."caseId" = ${caseId}::uuid
      AND c."verificationId" = ${verificationId}::uuid
  `;
}

/** The first successful challenge on a newly opened request advances the case step. */
async function recordFirstVerification(
  tx: TransactionClient,
  companyId: string,
  caseId: string,
  verificationId: string,
  completedAt: string,
): Promise<void> {
  await tx.serviceCase.updateMany({
    where: { companyId, caseId, lastStep: 'request_opened' },
    data: {
      lastStepId: `identity-verified:${verificationId}`,
      lastStep: 'identity_verified',
      lastStepRecordedAt: toDate(completedAt),
      lastStepOperationId: null,
    },
  });
}

/** Statuses after which a reserved but unanswered slot can never be applied. */
export const TERMINAL_VERIFICATION_STATUSES: readonly VerificationStatus[] = [
  'succeeded',
  'failed',
  'expired',
  'locked',
  'abandoned',
];

export interface VerificationRepository {
  record(verification: Verification): Promise<Verification>;
  findById(companyId: string, verificationId: string): Promise<Verification | null>;
  findForCase(companyId: string, caseId: string): Promise<Verification[]>;
  /**
   * Settle a challenge's status conditionally.
   *
   * This is the shared, legacy transition, and its terminal outcomes reconcile any waiting slot as
   * `unknown`. An API challenge still settles its record through it, but its expiry must not run
   * underneath outstanding proof work: the composition that calls this for a Conversations challenge
   * defers while `tx.proof.hasOutstandingWork` reports a pending check or an outstanding completion,
   * and only then lets the deadline retire the record. That deferral is the next composition phase's;
   * nothing in this store calls it yet.
   */
  settle(input: SettleVerificationInput): Promise<Verification>;
  /** Spend and number a slot before the provider is asked. */
  reserveAttempt(input: ReserveAttemptStoreInput): Promise<ReserveAttemptStoreResult>;
  /** Consume this reservation with the typed result, or with `unknown` when the outcome is not known. */
  completeAttempt(input: CompleteAttemptStoreInput): Promise<CompleteAttemptStoreResult>;
  /**
   * Spend and number one slot of an already-issued API challenge, before the provider is asked.
   *
   * This is the API path and only the API path: it requires the scope the activation recorded, the
   * exact `(C, M, H)` tuple, a proven API case and a submission identity, and it holds at most one
   * pending slot per challenge. It never retires an idle slot the way the shared legacy path does:
   * an unresolved observation is looked up by its correlation, so a check that is genuinely in
   * flight is never stolen by the next submission.
   */
  reserveApiAttempt(input: ReserveApiAttemptStoreInput): Promise<ReserveApiAttemptStoreResult>;
  /**
   * Consume one reserved API slot with its typed result and its immutable per-submission verdict.
   *
   * The slot, its guard decision, the public verdict and — on a match — the outstanding completion
   * commit together, fenced by the challenge status, the counted limits the slot was taken under and
   * the effective deadline (the earlier of the record's, the slot's and the scope's). A late result
   * records `expired` and grants nothing; an already settled submission is answered from its verdict.
   */
  settleApiAttempt(input: SettleApiAttemptStoreInput): Promise<SettleApiAttemptStoreResult>;
  findReservation(
    companyId: string,
    verificationId: string,
    reservationId: string,
  ): Promise<AttemptReservation | null>;
  /**
   * Record, once, the typed refusal of one submission to a challenge that can no longer take an
   * answer. An equal retry reads the recorded disposition and appends nothing.
   */
  recordTerminalSubmission(
    input: RecordTerminalSubmissionStoreInput,
  ): Promise<RecordTerminalSubmissionStoreResult>;
  /**
   * The typed outcome the slot of exactly this submission already has, or `null`.
   *
   * One scoped read, appending nothing: a submission that named no usable reference, one whose
   * slot predates the reference, and a submission that never took a slot all answer `null`, which
   * is the difference between "this submission is undecided" and "this submission was answered".
   * It reads under the same fence the reserve and the finish take — the challenge row, then the
   * slot — so a recorded answer is never read from under a write that is still in progress.
   */
  attemptOutcomeForSubmission(
    input: AttemptOutcomeLookupInput,
  ): Promise<AttemptSlotRecord | null>;
  /**
   * Whether this challenge's success belongs to exactly this submission.
   *
   * One scoped row is read: the challenge must have ended `succeeded` and its stored reference
   * must equal the one this submission derives. An absent submission, a success recorded before
   * references existed and a reference that names another submission all answer false.
   */
  hasSuccessfulProofSubmission(input: HasSuccessfulProofSubmissionInput): Promise<boolean>;
}

export function createVerificationRepository(context: RepositoryContext): VerificationRepository {
  const { tx, companyId } = context;
  // The same transaction writes the slot and its evidence: the ledger repository is bound to
  // the company scope, so no other tenant's decision can be appended from here.
  const guard = createGuardRepository(context);

  async function current(verificationId: string): Promise<Verification | null> {
    return readVerification(tx, companyId, verificationId);
  }

  /**
   * Lock the challenge row before touching any reservation of it.
   *
   * `reserveAttempt`, `reserveApiAttempt`, `completeAttempt`, `settleApiAttempt` and `settle` all take
   * this row first and a reservation after, so two of them cannot deadlock against each other, and the
   * count one of them reads is conditional on the lock it holds.
   */
  async function lockVerificationRow(verificationId: string): Promise<void> {
    await tx.$queryRaw`
      SELECT "verificationId" FROM "VerificationRecord"
      WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${verificationId}::uuid
      FOR UPDATE
    `;
  }

  /** The slot one submission already holds on this challenge, if it holds one. */
  async function findReservationBySubmission(
    verificationId: string,
    submissionRef: string,
  ): Promise<ReservationRow | undefined> {
    const rows = await tx.$queryRaw<ReservationRow[]>`
      SELECT * FROM "VerificationAttemptReservation"
      WHERE "companyId" = ${companyId}::uuid
        AND "verificationId" = ${verificationId}::uuid
        AND "submissionRef" = ${submissionRef}::uuid
      FOR UPDATE
    `;
    return rows[0];
  }

  /**
   * The API scope of this challenge, when the caller is on its exact tuple.
   *
   * The tuple and the trusted origin are what make the row usable: a challenge with no scope is not an
   * API challenge at all, a scope that names another conversation, message or alias is not this
   * caller's, and a scope whose case is no longer a proven `conversations_v1` case is refused. A
   * `null` answer is a refusal, never a reason to fall back to the shared legacy path.
   */
  async function apiScopeOf(
    verificationId: string,
    tuple: ApiChallengeTuple,
  ): Promise<ApiProofScope | null> {
    const scope = await readProofScopeForVerification(tx, companyId, verificationId);
    if (scope === null) return null;
    if (
      scope.conversationId !== tuple.conversationId ||
      scope.clientMessageId !== tuple.clientMessageId ||
      scope.challengeAlias !== tuple.challengeAlias
    ) {
      return null;
    }
    const origin = await tx.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM "CaseOriginRecord" o
        WHERE o."companyId" = ${companyId}::uuid
          AND o."caseId" = ${scope.caseId}::uuid
          AND o."origin" = 'conversations_v1'::"CaseOriginKind"
          AND o."capability" = 'read_and_handoff'::"CaseCapability"
          AND o."classification" = 'proven'::"CaseOriginClassification"
      ) AS "present"
    `;
    return origin[0]?.present === true ? scope : null;
  }

  /**
   * Refuse to run a shared legacy reservation or finish against an API challenge.
   *
   * The API challenge has its own counted path, which requires the exact tuple, the trusted origin and
   * one pending slot per challenge, and which writes the immutable verdict and completion. A caller on
   * the legacy path reaching an API challenge is a composition defect, so it fails closed before any
   * slot is spent or any evidence is appended — never by quietly taking the local path instead.
   *
   * Two tests, and either one is enough. The proof scope is the ordinary answer. The case's proven
   * `conversations_v1` origin is the one that also covers a challenge which activated before the proof
   * scope existed: the scope is written on first use in a later release, and until then a Conversations
   * challenge has no row here at all. Origin is authoritative — the case was opened with it and the
   * database refuses a case without one — so a legacy reservation cannot reach an API challenge by
   * arriving before that write.
   */
  async function assertNotApiChallenge(verificationId: string): Promise<void> {
    const scope = await readProofScopeForVerification(tx, companyId, verificationId);
    if (scope !== null) {
      throw conflict('an API challenge is reserved and settled through its API proof path', {
        verificationId,
        conversationId: scope.conversationId,
      });
    }
    const apiCase = await tx.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
        FROM "VerificationRecord" v
        JOIN "CaseOriginRecord" o
          ON o."companyId" = v."companyId"
         AND o."caseId" = v."caseId"
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${verificationId}::uuid
          AND o."origin" = 'conversations_v1'::"CaseOriginKind"
      ) AS "present"
    `;
    if (apiCase[0]?.present === true) {
      throw conflict('an API challenge is reserved and settled through its API proof path', {
        verificationId,
      });
    }
  }

  /** The immutable verdict this submission already has on this challenge, if it has one. */
  async function verdictForSubmission(
    verificationId: string,
    submissionRef: string,
  ): Promise<ApiProofVerdict | null> {
    return readProofVerdictForSubmission(tx, companyId, verificationId, submissionRef);
  }

  /** The tenant settings revision in force, recorded with every challenge decision. */
  async function settingsRevision(): Promise<number> {
    const active = await tx.guardSettingsCurrent.findUnique({
      where: { companyId },
      select: { revision: true },
    });
    return active === null ? GUARD_DEFAULT_SETTINGS_REVISION : active.revision;
  }

  /**
   * Append one challenge decision inside the caller's transaction.
   *
   * An equal replay appends nothing and the recorded evidence stands. A *different* decision at
   * the same slot is not a replay: the slot already says something else about this attempt, so
   * the append throws and the transaction that would have advanced the reservation rolls back.
   * A reservation or a completion can therefore never commit without the decision that names it.
   */
  async function appendChallengeDecision(decision: GuardDecision): Promise<void> {
    const appended = await guard.decisions.append(decision);
    if (appended.kind === 'conflict') {
      throw conflict('the recorded challenge decision differs from this attempt', {
        decisionId: decision.decisionId,
        stage: decision.stage,
        attemptNumber: decision.evaluationSequence,
      });
    }
  }

  /** The reservation decision of one slot, when the ledger has one for it. */
  async function reservationDecisionLink(
    verificationId: string,
    attemptNumber: number,
  ): Promise<string | undefined> {
    const decisionId = challengeDecisionId(
      companyId,
      verificationId,
      CHALLENGE_RESERVE_STAGE,
      attemptNumber,
    );
    const row = await tx.guardDecisionRecord.findUnique({
      where: { companyId_decisionId: { companyId, decisionId } },
      select: { decisionId: true },
    });
    return row === null ? undefined : row.decisionId;
  }

  /**
   * Record every slot still waiting for a result as `unknown`, with one settlement decision
   * each, in the caller's transaction.
   *
   * A challenge that has just ended cannot apply such a slot: the finish would be superseded, so
   * leaving it `pending` would only keep an ambiguous row alive. The slot stays spent — only its
   * typed outcome is filled in. This is also the reconciliation for a reservation whose process
   * died before it could report, and it is deliberately not done while a provider answer may
   * still be in flight, unless the caller bounds it with `before`.
   */
  async function reconcilePendingReservations(input: {
    readonly verificationId: string;
    readonly caseId: string | null;
    readonly at: string;
    /** Only slots reserved at or before this instant, for an abandoned one found on reuse. */
    readonly before?: string;
  }): Promise<number> {
    const rows = await tx.$queryRaw<{ attemptNumber: number; effectiveLimit: number }[]>`
      UPDATE "VerificationAttemptReservation"
      SET "outcome" = 'unknown'::"VerificationAttemptOutcome",
          "completedAt" = ${input.at}::timestamptz
      WHERE "companyId" = ${companyId}::uuid
        AND "verificationId" = ${input.verificationId}::uuid
        AND "outcome" = 'pending'
        AND (${input.before ?? null}::timestamptz IS NULL
             OR "reservedAt" <= ${input.before ?? null}::timestamptz)
      RETURNING "attemptNumber", "effectiveLimit"
    `;
    if (rows.length === 0) return 0;
    const revision = await settingsRevision();
    for (const row of rows) {
      // The update matched a row that was `pending`, so exactly one settlement decision is
      // appended for it here; a second reconciliation finds no pending row and appends none.
      await appendChallengeDecision(
        challengeResultDecision(
          {
            companyId,
            verificationId: input.verificationId,
            ...(input.caseId === null ? {} : { caseId: input.caseId }),
            attemptNumber: row.attemptNumber,
            effectiveLimit: row.effectiveLimit,
            settingsRevision: revision,
            occurredAt: input.at,
          },
          'unknown',
          await reservationDecisionLink(input.verificationId, row.attemptNumber),
        ),
      );
    }
    return rows.length;
  }

  /**
   * Whether a recorded refusal is exactly the disposition this submission reached.
   *
   * Equality is the typed evidence, never the identifier alone: the stage, the decisive reason,
   * the spent count and limit in force, the settings revision and the instant. A repeat of the
   * same refusal at the same instant is that evidence and appends nothing.
   */
  function sameRefusal(recorded: GuardDecision, candidate: GuardDecision): boolean {
    const recordedUnit = recorded.ruleUnit;
    const candidateUnit = candidate.ruleUnit;
    return (
      recorded.stage === candidate.stage &&
      recorded.outcome === candidate.outcome &&
      recorded.winningRule === candidate.winningRule &&
      recorded.settingsRevision === candidate.settingsRevision &&
      recorded.occurredAt === candidate.occurredAt &&
      recorded.caseId === candidate.caseId &&
      recordedUnit?.unit === candidateUnit?.unit &&
      recordedUnit?.checked === candidateUnit?.checked &&
      recordedUnit?.ceiling === candidateUnit?.ceiling
    );
  }

  /**
   * The refusal evidence of a submission that never reached a slot.
   *
   * The decision is numbered by the refuse stage's own sequence, not by an attempt: a refused
   * submission consumes no slot, and a challenge that cannot take attempts can legitimately be
   * submitted against many times. The first record for a challenge is numbered at the position
   * the submission would have taken, and every later distinct disposition continues from the
   * latest one, linked to it. The caller holds the verification row lock, so one read of the
   * latest decision and its natural successor is enough; no stage is scanned and no per-position
   * cap limits how many dispositions a challenge may record.
   *
   * A repeat of the refusal already recorded is exactly equal, so it appends nothing and the
   * caller is refused as before. Each row's bounded unit is the spent count and the limit in
   * force, never the text of the submission.
   */
  async function appendRefusal(
    verification: Verification,
    reason: ChallengeRefusal,
    attemptedAt: string,
    effectiveLimit: number,
  ): Promise<void> {
    const revision = await settingsRevision();
    const latest = await guard.decisions.latest(
      companyId,
      verification.verificationId,
      CHALLENGE_REFUSE_STAGE,
    );
    const build = (sequence: number, previousDecisionId?: string): GuardDecision =>
      challengeRefusalDecision(
        {
          companyId,
          verificationId: verification.verificationId,
          ...(verification.caseId === undefined ? {} : { caseId: verification.caseId }),
          sequence,
          attemptsUsed: verification.attempts.used,
          effectiveLimit: Math.max(1, effectiveLimit),
          settingsRevision: revision,
          occurredAt: attemptedAt,
        },
        reason,
        previousDecisionId,
      );

    if (latest !== null && sameRefusal(latest, build(latest.evaluationSequence))) return;

    const sequence = latest === null ? verification.attempts.used + 1 : latest.evaluationSequence + 1;
    await appendChallengeDecision(build(sequence, latest?.decisionId));
  }

  return {
    async record(input: Verification): Promise<Verification> {
      const verification = parseContract(verificationSchema, input, 'verification');
      assertCompany(context, verification.companyId);

      try {
        await tx.verificationRecord.create({
          data: {
            verificationId: verification.verificationId,
            companyId: verification.companyId,
            caseId: verification.caseId ?? null,
            subjectActorId: verification.subjectActorId,
            workflow: verification.workflow,
            scopeResourceType: verification.scope.resourceType,
            scopeResourceId: verification.scope.resourceId,
            scopeActions: verification.scope.actions.map(actionKindToDb),
            level: verification.level,
            status: verification.status,
            attemptsUsed: verification.attempts.used,
            attemptsLimit: verification.attempts.limit,
            startedAt: toDate(verification.startedAt),
            expiresAt: toDate(verification.expiresAt),
            completedAt: verification.completedAt === undefined ? null : toDate(verification.completedAt),
            failureReason: verification.failureReason ?? null,
            secretsRecorded: false,
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the verification could not be recorded', {
          verificationId: verification.verificationId,
        });
      }

      const stored = await readVerification(tx, companyId, verification.verificationId);
      if (stored === null) {
        throw conflict('the verification was not persisted', { verificationId: verification.verificationId });
      }
      return stored;
    },

    async findById(callCompanyId: string, verificationId: string): Promise<Verification | null> {
      assertCompany(context, callCompanyId);
      return readVerification(tx, companyId, verificationId);
    },

    async findForCase(callCompanyId: string, caseId: string): Promise<Verification[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.verificationRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ startedAt: 'desc' }, { verificationId: 'asc' }],
      });
      return rows.map(toVerification);
    },

    async settle(input: SettleVerificationInput): Promise<Verification> {
      assertCompany(context, input.companyId);

      const updated = await tx.$queryRaw<{ caseId: string | null; expiresAt: Date }[]>`
        UPDATE "VerificationRecord" v
        SET "status" = ${input.status}::"VerificationStatus",
            "attemptsUsed" = COALESCE(${input.attemptsUsed ?? null}::integer, v."attemptsUsed"),
            "completedAt" = ${input.completedAt ?? null}::timestamptz,
            "failureReason" = ${input.failureReason ?? null}
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = ${input.expectedStatus}::"VerificationStatus"
          AND (${input.expectedAttemptsUsed ?? null}::integer IS NULL OR
               (v."attemptsUsed" = ${input.expectedAttemptsUsed ?? null}::integer AND
                v."attemptsUsed" < LEAST(v."attemptsLimit", 3)))
          AND (${input.notExpiredAfter ?? null}::timestamptz IS NULL OR
               v."expiresAt" > ${input.notExpiredAfter ?? null}::timestamptz)
          AND (${input.requireNoPendingReservations ?? false} = false OR NOT EXISTS (
                SELECT 1 FROM "VerificationAttemptReservation" r
                WHERE r."companyId" = ${companyId}::uuid
                  AND r."verificationId" = ${input.verificationId}::uuid
                  AND r."outcome" = 'pending'::"VerificationAttemptOutcome"))
        RETURNING v."caseId", v."expiresAt"
      `;

      if (updated.length === 0) {
        const row = await current(input.verificationId);
        if (row === null) {
          throw notFound('the verification does not exist in this company', {
            verificationId: input.verificationId,
          });
        }
        throw conflict('the verification changed since it was read', {
          verificationId: input.verificationId,
          expectedStatus: input.expectedStatus,
          currentStatus: row.status,
        });
      }

      const { caseId } = updated[0];
      // A verification that has just ended cannot apply a slot that is still waiting.
      if (TERMINAL_VERIFICATION_STATUSES.includes(input.status)) {
        await reconcilePendingReservations({
          verificationId: input.verificationId,
          caseId,
          at: input.completedAt ?? input.notExpiredAfter ?? context.clock().toISOString(),
        });
      }
      await syncCaseSummary(tx, companyId, input.verificationId, caseId, input.status, updated[0].expiresAt);

      if (input.status === 'succeeded' && input.completedAt !== undefined && caseId !== null) {
        await recordFirstVerification(tx, companyId, caseId, input.verificationId, input.completedAt);
      }

      const stored = await current(input.verificationId);
      if (stored === null) {
        throw notFound('the verification does not exist in this company', {
          verificationId: input.verificationId,
        });
      }
      return stored;
    },

    async reserveAttempt(input: ReserveAttemptStoreInput): Promise<ReserveAttemptStoreResult> {
      assertCompany(context, input.companyId);
      // An API challenge has its own reservation path, which requires the exact tuple, the trusted
      // origin and one pending slot per challenge. The shared legacy path refuses it outright, so no
      // booking-path caller can take a slot — or append evidence — under a Conversations challenge.
      await assertNotApiChallenge(input.verificationId);
      // The effective ceiling and lifetime are supplied by the caller from the revision in
      // force; `resolveChallengePolicy` refuses anything above the code ceiling rather than
      // clamping it, so a wider configuration cannot be slipped in through this path.
      const policy = resolveChallengePolicy({
        attempts: input.attempts,
        lifetimeSeconds: input.lifetimeSeconds,
      });

      const before = await current(input.verificationId);
      if (before === null) return { kind: 'not_found' };

      // Lock the verification before touching any reservation of it. `completeAttempt`,
      // `settle` and `transition` all take the verification row first and a reservation after,
      // so reconciling reservations first here could deadlock a finishing attempt against a new
      // one. The lock is also what makes the count below conditional on this exact read.
      await tx.$queryRaw`
        SELECT "verificationId" FROM "VerificationRecord"
        WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${input.verificationId}::uuid
        FOR UPDATE
      `;

      // A slot that no caller can still settle — its process died before the result was
      // reported — is recorded as unknown before another slot is taken. The cutoff keeps a
      // call that is genuinely in flight untouched: only a slot older than the provider bound
      // is abandoned, and it stays spent.
      const idleCutoff = new Date(
        Date.parse(input.attemptedAt) - CHALLENGE_RESERVATION_IDLE_SECONDS * 1000,
      ).toISOString();
      await reconcilePendingReservations({
        verificationId: input.verificationId,
        caseId: before.caseId ?? null,
        at: input.attemptedAt,
        before: idleCutoff,
      });

      // The count is read under the lock: a finishing attempt may have changed the status or
      // the spent count between the read above and this point.
      const locked = await current(input.verificationId);
      if (locked === null) return { kind: 'not_found' };

      const decision = evaluateChallengeUse({
        status: locked.status,
        issuedAt: locked.startedAt,
        expiresAt: locked.expiresAt,
        attemptsUsed: locked.attempts.used,
        attemptsLimit: locked.attempts.limit,
        now: input.attemptedAt,
        policy,
      });

      // A repeat of a submission this challenge already gave a slot to is answered from that
      // slot. The count, the provider budget and the slot's evidence are all spent once per
      // submission, so the same reference must not take a second slot or append a second
      // decision. The pure judgement above runs first, so a repeat also reports the budget in
      // force now — after a cap was tightened or the challenge ended — and the hit returns
      // before any refusal is appended.
      const submissionRef = deriveSubmissionRef(companyId, input.verificationId, input.submissionId);
      if (submissionRef !== null) {
        const recorded = await findReservationBySubmission(input.verificationId, submissionRef);
        if (recorded !== undefined) {
          return {
            kind: 'recorded',
            verification: locked,
            reservation: toReservation(recorded),
            outcome: recorded.outcome,
            attemptsRemaining: decision.kind === 'usable' ? decision.attemptsRemaining : 0,
          };
        }
      }

      if (decision.kind === 'block') {
        const reason = challengeBlockReason(decision.code);
        await appendRefusal(locked, reason, input.attemptedAt, Math.min(locked.attempts.limit, policy.attempts));
        return { kind: 'blocked', reason, verification: locked };
      }
      if (locked.attempts.used !== input.expectedAttemptsUsed) {
        return { kind: 'attempt_conflict', verification: locked };
      }

      // One conditional statement spends the slot. Every condition the decision above checked
      // is re-checked here, under the row lock, so the count cannot pass the effective limit and
      // a legacy row with a longer stored lifetime cannot outlive the current one.
      const spent = await tx.$queryRaw<{ attemptsUsed: number }[]>`
        UPDATE "VerificationRecord" v
        SET "attemptsUsed" = v."attemptsUsed" + 1
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = 'pending'::"VerificationStatus"
          AND v."attemptsUsed" = ${locked.attempts.used}
          AND v."attemptsUsed" < ${decision.attemptsRemaining + locked.attempts.used}
          AND v."expiresAt" > ${input.attemptedAt}::timestamptz
          AND v."startedAt" + make_interval(secs => ${policy.lifetimeSeconds}::double precision)
              > ${input.attemptedAt}::timestamptz
        RETURNING v."attemptsUsed"
      `;

      if (spent.length === 0) {
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        const retried = evaluateChallengeUse({
          status: after.status,
          issuedAt: after.startedAt,
          expiresAt: after.expiresAt,
          attemptsUsed: after.attempts.used,
          attemptsLimit: after.attempts.limit,
          now: input.attemptedAt,
          policy,
        });
        if (retried.kind === 'block') {
          const reason = challengeBlockReason(retried.code);
          await appendRefusal(after, reason, input.attemptedAt, Math.min(after.attempts.limit, policy.attempts));
          return { kind: 'blocked', reason, verification: after };
        }
        return { kind: 'attempt_conflict', verification: after };
      }

      const reservations = await tx.$queryRaw<ReservationRow[]>`
        INSERT INTO "VerificationAttemptReservation" (
          "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
          "effectiveLimit", "effectiveExpiresAt", "outcome", "submissionRef"
        )
        VALUES (
          ${randomUUID()}::uuid, ${companyId}::uuid, ${input.verificationId}::uuid,
          ${spent[0].attemptsUsed}, ${input.attemptedAt}::timestamptz,
          ${decision.attemptsRemaining + locked.attempts.used}, ${decision.expiresAt}::timestamptz,
          'pending', ${submissionRef}::uuid
        )
        RETURNING *
      `;

      const verification = await current(input.verificationId);
      if (verification === null || reservations[0] === undefined) {
        throw conflict('the attempt reservation was not recorded', {
          verificationId: input.verificationId,
          attemptNumber: spent[0].attemptsUsed,
        });
      }
      const reservation = toReservation(reservations[0]);
      // The slot and its evidence commit together: a reserved slot always names the attempt,
      // the limit in force and the case it belongs to, and never the answer.
      await appendChallengeDecision(
        challengeReserveDecision({
          companyId,
          verificationId: input.verificationId,
          ...(verification.caseId === undefined ? {} : { caseId: verification.caseId }),
          attemptNumber: reservation.attemptNumber,
          effectiveLimit: reservation.effectiveLimit,
          settingsRevision: await settingsRevision(),
          occurredAt: input.attemptedAt,
        }),
      );
      return { kind: 'reserved', verification, reservation };
    },

    async completeAttempt(input: CompleteAttemptStoreInput): Promise<CompleteAttemptStoreResult> {
      assertCompany(context, input.companyId);
      // Same fence as the reservation: an API slot is settled by `settleApiAttempt`, which writes the
      // immutable verdict and the completion the success owes. A legacy finish would settle the slot
      // without either, so it is refused before any row is locked.
      await assertNotApiChallenge(input.verificationId);

      // Lock the verification, then the reservation: this is the same order `settle`, `transition`
      // and `reserveAttempt` take, so a finish cannot deadlock against them, and two finishers
      // are serialized on the verification row before either touches a reservation.
      await tx.$queryRaw`
        SELECT "verificationId" FROM "VerificationRecord"
        WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${input.verificationId}::uuid
        FOR UPDATE
      `;
      const locked = await tx.$queryRaw<ReservationRow[]>`
        SELECT * FROM "VerificationAttemptReservation"
        WHERE "companyId" = ${companyId}::uuid AND "reservationId" = ${input.reservationId}::uuid
        FOR UPDATE
      `;
      const row = await current(input.verificationId);
      if (row === null) return { kind: 'not_found' };

      const reservation = locked[0];
      if (reservation === undefined || reservation.verificationId !== input.verificationId) {
        // No such slot, or not this verification's: nothing may be applied to it.
        return { kind: 'stale_reservation', verification: row };
      }
      if (reservation.outcome !== 'pending') {
        // This slot already carries its answer, so nothing may be applied twice and no decision is
        // appended for it a second time. That answer stands: a replay of a slot that matched or
        // mismatched — and of any slot written before this reference existed — is a stale
        // reservation, whatever the challenge has done since. The one exception is a slot this
        // store reconciled as `unknown` when the challenge succeeded: the late answer it belongs to
        // can no longer affect the challenge, and observation of a later provider verdict is
        // uncertain, so it is reported as superseded rather than replayed.
        if (reservation.outcome === 'unknown' && row.status === 'succeeded') {
          return { kind: 'superseded', reason: 'verification_not_pending', verification: row };
        }
        return { kind: 'stale_reservation', verification: row };
      }

      // The result may only be applied while the challenge is live at *this* instant: a fenced
      // finish samples the trusted transaction clock here, after both row locks and as close to
      // the write as the decision can be made, so a caller's earlier instant — taken before an
      // ownership reread or these locks — cannot grant a challenge that has ended since. The
      // deadline includes the lifetime in force now, so a revision published during the provider
      // call tightens it. A verdict that arrives at or after the effective expiry is recorded as
      // a refusal, never as an applied result.
      const settledAt = input.fence === undefined ? input.completedAt : context.clock().toISOString();
      const finishedAt = Date.parse(settledAt);
      const expiry = effectiveExpiry(row, reservation.effectiveExpiresAt.getTime(), input.fence?.lifetimeSeconds);
      const live = row.status === 'pending' && Number.isFinite(finishedAt) && finishedAt < expiry;
      const recordedOutcome = live ? input.outcome : 'unknown';

      // Consume the reservation. `pending` in the predicate means the transition happens once,
      // even if a caller repeats this call.
      const finished = await tx.$queryRaw<{ attemptNumber: number }[]>`
        UPDATE "VerificationAttemptReservation"
        SET "outcome" = ${recordedOutcome}::"VerificationAttemptOutcome",
            "completedAt" = ${settledAt}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "reservationId" = ${input.reservationId}::uuid
          AND "outcome" = 'pending'
        RETURNING "attemptNumber"
      `;
      if (finished.length === 0) return { kind: 'stale_reservation', verification: row };

      const result: ChallengeResult = live
        ? input.outcome
        : row.status !== 'pending'
          ? 'not_pending'
          : 'expired';
      // One settlement decision per slot, appended in the same transaction as the outcome it
      // describes. A superseded or abandoned result is a typed refusal, so a late match can
      // never read as an allow.
      await appendChallengeDecision(
        challengeResultDecision(
          {
            companyId,
            verificationId: input.verificationId,
            ...(row.caseId === null ? {} : { caseId: row.caseId }),
            attemptNumber: reservation.attemptNumber,
            effectiveLimit: Math.min(row.attempts.limit, reservation.effectiveLimit),
            settingsRevision: await settingsRevision(),
            occurredAt: settledAt,
          },
          result,
          await reservationDecisionLink(input.verificationId, reservation.attemptNumber),
        ),
      );

      if (recordedOutcome === 'unknown' && live) {
        // Unavailable, timed out or interrupted: the slot stays spent and nothing is granted.
        return { kind: 'settled', verification: row };
      }

      if (!live) {
        // The answer is recorded against the reservation, so the result link survives, but a
        // late result never revives an expired or already terminal challenge.
        return {
          kind: 'superseded',
          reason: row.status !== 'pending' ? 'verification_not_pending' : 'verification_expired',
          verification: row,
        };
      }

      if (input.outcome === 'mismatched') {
        // The slot was counted when it was reserved: a mismatch only decides what the challenge
        // has left, never how many times it was counted. A sibling slot that is still in flight
        // may still answer, so reaching the reserved count alone does not lock the challenge.
        const effectiveLimit = Math.min(row.attempts.limit, reservation.effectiveLimit);
        const outstanding = await tx.verificationAttemptReservation.count({
          where: { companyId, verificationId: input.verificationId, outcome: 'pending' },
        });
        const exhausted = row.attempts.used >= effectiveLimit && outstanding === 0;
        const updated = await tx.$queryRaw<{ expiresAt: Date }[]>`
          UPDATE "VerificationRecord" v
          SET "status" = ${exhausted ? 'locked' : 'pending'}::"VerificationStatus",
              "failureReason" = ${exhausted ? 'attempts_exhausted' : null},
              "completedAt" = ${exhausted ? settledAt : null}::timestamptz
          WHERE v."companyId" = ${companyId}::uuid
            AND v."verificationId" = ${input.verificationId}::uuid
            AND v."status" = 'pending'::"VerificationStatus"
          RETURNING v."expiresAt"
        `;
        if (updated.length === 0) {
          const after = await current(input.verificationId);
          if (after === null) return { kind: 'not_found' };
          return { kind: 'superseded', reason: 'verification_not_pending', verification: after };
        }
        await syncCaseSummary(
          tx,
          companyId,
          input.verificationId,
          row.caseId ?? null,
          exhausted ? 'locked' : 'pending',
          updated[0].expiresAt,
        );
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        return { kind: 'settled', verification: after };
      }

      // A match succeeds even when this was the last reserved slot: the count was spent at
      // reservation time, so the finish never has to increment it again. The grant is only good
      // until the deadline it was actually applied against — the stored expiry, the expiry the
      // slot was reserved under and the lifetime in force now — so the earliest of those bounds
      // is written back with it. Leaving the originally stored instant in place would report a
      // deadline the grant no longer has, which a reader (the API's view, the case summary)
      // would take as still open. `live` above guarantees this bound is finite.
      //
      // The submission that earned the success is written in the same statement, so no reader
      // can see a succeeded challenge apart from the submission it belongs to, and a concurrent
      // finish can never attach a second one. It is the submission the slot itself names: a
      // completion that arrives with a different reference cannot reattribute a slot that already
      // holds one. Only a slot written without a reference — a legacy row, or a caller that named
      // no usable submission — falls back to the validated completion input, and a record that
      // succeeded before this column existed keeps the reference null.
      const appliedExpiresAt = new Date(expiry).toISOString();
      const successfulRef =
        reservation.submissionRef ??
        deriveSubmissionRef(companyId, input.verificationId, input.submissionId);
      const updated = await tx.$queryRaw<{ caseId: string | null; expiresAt: Date }[]>`
        UPDATE "VerificationRecord" v
        SET "status" = 'succeeded'::"VerificationStatus",
            "completedAt" = ${settledAt}::timestamptz,
            "failureReason" = NULL,
            "successfulSubmissionRef" = ${successfulRef}::uuid,
            "expiresAt" = LEAST(v."expiresAt", ${appliedExpiresAt}::timestamptz)
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = 'pending'::"VerificationStatus"
        RETURNING v."caseId", v."expiresAt"
      `;
      if (updated.length === 0) {
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        return { kind: 'superseded', reason: 'verification_not_pending', verification: after };
      }

      // The challenge has just succeeded, so no sibling slot it gave out can still be applied, and
      // the sibling can no longer affect the challenge: each one is reconciled here, in this
      // transaction, as a proof-free `unknown` with exactly one linked settlement decision — the
      // observation of a later provider verdict is uncertain, so nothing waits for one. The sibling
      // keeps the slot it spent and every decision already recorded for it, and the grant itself is
      // not touched. A settlement that fails throws, so the success, its grant and the
      // reconciliation roll back together instead of leaving a succeeded challenge beside a slot
      // that still reads as waiting.
      await reconcilePendingReservations({
        verificationId: input.verificationId,
        caseId: updated[0].caseId,
        at: settledAt,
      });

      await syncCaseSummary(tx, companyId, input.verificationId, updated[0].caseId, 'succeeded', updated[0].expiresAt);
      if (updated[0].caseId !== null) {
        await recordFirstVerification(tx, companyId, updated[0].caseId, input.verificationId, settledAt);
      }
      const after = await current(input.verificationId);
      if (after === null) return { kind: 'not_found' };
      return { kind: 'settled', verification: after };
    },

    async reserveApiAttempt(
      input: ReserveApiAttemptStoreInput,
    ): Promise<ReserveApiAttemptStoreResult> {
      assertCompany(context, input.companyId);
      // The effective limits are the caller's, resolved from the revision in force under the same
      // per-company fence a publication takes; `resolveChallengePolicy` refuses anything above the
      // code ceiling rather than clamping it.
      const policy = resolveChallengePolicy({
        attempts: input.attempts,
        lifetimeSeconds: input.lifetimeSeconds,
      });

      // Every API submission has a public identity, and the verdict of its slot is keyed by it. The
      // slot records both the identity the caller addressed and the reference this derivation makes of
      // it, in one statement, so no later reader has to guess one from the other.
      const submissionRef = deriveSubmissionRef(companyId, input.verificationId, input.submissionId);
      if (submissionRef === null) return { kind: 'scope_mismatch' };
      const apiSubmissionId = publicSubmissionId(input.submissionId);

      // The challenge row is the fence every writer of this challenge takes, and it is what makes the
      // count and the one-pending rule below conditional on this read.
      await lockVerificationRow(input.verificationId);

      // The count and every rule below are read under that lock. This is deliberately not the shared
      // path's idle reconciliation: an unresolved slot of an API challenge is an observation the
      // provider may still answer, so it is looked up by its own correlation and never abandoned to
      // free the challenge for a different submission.
      const locked = await current(input.verificationId);
      if (locked === null) return { kind: 'not_found' };
      const scope = await apiScopeOf(input.verificationId, input);
      if (scope === null) return { kind: 'scope_mismatch' };

      const decision = evaluateChallengeUse({
        status: locked.status,
        issuedAt: locked.startedAt,
        expiresAt: locked.expiresAt,
        attemptsUsed: locked.attempts.used,
        attemptsLimit: locked.attempts.limit,
        now: input.attemptedAt,
        policy,
      });

      // A repeat of this exact submission is answered from the slot it already holds. The pure
      // judgement above runs first, so the repeat also reports the budget in force now — after a cap
      // was tightened or the challenge ended — and the hit returns before any refusal is appended.
      const recorded = await findReservationBySubmission(input.verificationId, submissionRef);
      if (recorded !== undefined) {
        return {
          kind: 'recorded',
          verification: locked,
          reservation: toReservation(recorded),
          outcome: recorded.outcome,
          attemptsRemaining: decision.kind === 'usable' ? decision.attemptsRemaining : 0,
        };
      }

      if (decision.kind === 'block') {
        const reason = challengeBlockReason(decision.code);
        await appendRefusal(
          locked,
          reason,
          input.attemptedAt,
          Math.min(locked.attempts.limit, scope.attemptLimit, policy.attempts),
        );
        return { kind: 'blocked', reason, verification: locked };
      }

      // The deadline the issuance committed bounds every settlement of this challenge, whatever the
      // record's own stored expiry says. A submission at or after it takes no slot at all.
      if (scope.expiresAt.getTime() <= Date.parse(input.attemptedAt)) {
        const reason = 'verification_expired';
        await appendRefusal(
          locked,
          reason,
          input.attemptedAt,
          Math.min(locked.attempts.limit, scope.attemptLimit, policy.attempts),
        );
        return { kind: 'blocked', reason, verification: locked };
      }

      // One pending proof check per challenge. A fresh submission for another identity takes no slot,
      // asks no provider and appends nothing while the reserved one may still answer; the caller
      // reports temporary unavailability and leaves the exact retry of the reserved submission as the
      // only live path.
      const waiting = await tx.verificationAttemptReservation.count({
        where: { companyId, verificationId: input.verificationId, outcome: 'pending' },
      });
      if (waiting > 0) return { kind: 'pending', verification: locked };

      if (locked.attempts.used !== input.expectedAttemptsUsed) {
        return { kind: 'attempt_conflict', verification: locked };
      }

      // The slot's own deadline is the earliest of the ceiling in force now and the deadline the
      // issuance committed, so a settlement of this slot can never outlive either.
      const slotExpiresAt = new Date(
        Math.min(Date.parse(decision.expiresAt), scope.expiresAt.getTime()),
      ).toISOString();
      const effectiveLimit = Math.min(
        decision.attemptsRemaining + locked.attempts.used,
        scope.attemptLimit,
      );

      // One conditional statement spends the slot. Every condition the decision above checked is
      // re-checked here, under the row lock, so neither the count nor the deadline can pass either
      // bound.
      const spent = await tx.$queryRaw<{ attemptsUsed: number }[]>`
        UPDATE "VerificationRecord" v
        SET "attemptsUsed" = v."attemptsUsed" + 1
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = 'pending'::"VerificationStatus"
          AND v."attemptsUsed" = ${locked.attempts.used}
          AND v."attemptsUsed" < ${effectiveLimit}
          AND v."expiresAt" > ${input.attemptedAt}::timestamptz
          AND ${scope.expiresAt.toISOString()}::timestamptz > ${input.attemptedAt}::timestamptz
          AND v."startedAt" + make_interval(secs => ${policy.lifetimeSeconds}::double precision)
              > ${input.attemptedAt}::timestamptz
        RETURNING v."attemptsUsed"
      `;

      if (spent.length === 0) {
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        const retried = evaluateChallengeUse({
          status: after.status,
          issuedAt: after.startedAt,
          expiresAt: after.expiresAt,
          attemptsUsed: after.attempts.used,
          attemptsLimit: after.attempts.limit,
          now: input.attemptedAt,
          policy,
        });
        if (retried.kind === 'block') {
          const reason = challengeBlockReason(retried.code);
          await appendRefusal(
            after,
            reason,
            input.attemptedAt,
            Math.min(after.attempts.limit, scope.attemptLimit, policy.attempts),
          );
          return { kind: 'blocked', reason, verification: after };
        }
        return { kind: 'attempt_conflict', verification: after };
      }

      const reservations = await tx.$queryRaw<ReservationRow[]>`
        INSERT INTO "VerificationAttemptReservation" (
          "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
          "effectiveLimit", "effectiveExpiresAt", "outcome", "submissionRef", "apiSubmissionId"
        )
        VALUES (
          ${randomUUID()}::uuid, ${companyId}::uuid, ${input.verificationId}::uuid,
          ${spent[0].attemptsUsed}, ${input.attemptedAt}::timestamptz,
          ${effectiveLimit}, ${slotExpiresAt}::timestamptz,
          'pending', ${submissionRef}::uuid, ${apiSubmissionId}::uuid
        )
        RETURNING *
      `;

      const verification = await current(input.verificationId);
      if (verification === null || reservations[0] === undefined) {
        throw conflict('the attempt reservation was not recorded', {
          verificationId: input.verificationId,
          attemptNumber: spent[0].attemptsUsed,
        });
      }
      const reservation = toReservation(reservations[0]);
      // The slot and its evidence commit together: a reserved API slot always names the attempt, the
      // bounded limit in force and the case it belongs to, and never the answer.
      await appendChallengeDecision(
        challengeReserveDecision({
          companyId,
          verificationId: input.verificationId,
          caseId: scope.caseId,
          attemptNumber: reservation.attemptNumber,
          effectiveLimit: reservation.effectiveLimit,
          settingsRevision: await settingsRevision(),
          occurredAt: input.attemptedAt,
        }),
      );
      return { kind: 'reserved', verification, reservation, scope };
    },

    async settleApiAttempt(
      input: SettleApiAttemptStoreInput,
    ): Promise<SettleApiAttemptStoreResult> {
      assertCompany(context, input.companyId);

      // The same lock order as every other writer of this challenge: the verification row, then the
      // reservation. Two finishers are serialized here before either touches a slot.
      await lockVerificationRow(input.verificationId);
      const row = await current(input.verificationId);
      if (row === null) return { kind: 'not_found' };
      const scope = await apiScopeOf(input.verificationId, input);
      if (scope === null) return { kind: 'scope_mismatch' };

      const reserved = await tx.$queryRaw<ReservationRow[]>`
        SELECT * FROM "VerificationAttemptReservation"
        WHERE "companyId" = ${companyId}::uuid
          AND "verificationId" = ${input.verificationId}::uuid
          AND "reservationId" = ${input.reservationId}::uuid
        FOR UPDATE
      `;
      const reservation = reserved[0];
      if (reservation === undefined) return { kind: 'stale_reservation', verification: row };
      const submissionRef = reservation.submissionRef;
      if (submissionRef === null) {
        throw contractViolation('an API proof slot names the submission it was taken for', {
          verificationId: input.verificationId,
          reservationId: input.reservationId,
        });
      }

      // A verdict that already stands is the answer: this submission is never re-decided, and a
      // duplicate or conflicting late result cannot change what the slot settled with. The caller
      // applies the public rules of a retry — the live deadline and the current authority — to the
      // verdict it reads back here.
      const standing = await verdictForSubmission(input.verificationId, submissionRef);
      if (standing !== null) {
        return {
          kind: 'recorded',
          verification: row,
          verdict: standing,
          completion:
            standing.result === 'verified'
              ? await readProofCompletionForSubmission(
                  tx,
                  companyId,
                  input.verificationId,
                  submissionRef,
                )
              : null,
        };
      }
      if (reservation.outcome !== 'pending') return { kind: 'stale_reservation', verification: row };

      // The result may only be applied while the challenge is live at *this* instant. A fenced finish
      // samples the trusted transaction clock here, after both row locks and as close to the write as
      // the decision can be made, and the deadline is the earliest of the record's own, the slot's,
      // the lifetime in force now and the deadline the issuance committed.
      const settledAt = input.fence === undefined ? input.completedAt : context.clock().toISOString();
      const finishedAt = Date.parse(settledAt);
      const expiry = Math.min(
        effectiveExpiry(row, reservation.effectiveExpiresAt.getTime(), input.fence?.lifetimeSeconds),
        scope.expiresAt.getTime(),
      );
      const live = row.status === 'pending' && Number.isFinite(finishedAt) && finishedAt < expiry;
      const recordedOutcome = live ? input.outcome : 'unknown';
      const boundedExpiresAt = Number.isFinite(expiry) ? new Date(expiry) : scope.expiresAt;
      // The limits the verdict is recorded under are the bounded originals: the record's own ceiling,
      // the ceiling the slot was counted with and the ceiling the issuance committed.
      const effectiveLimit = Math.min(
        row.attempts.limit,
        reservation.effectiveLimit,
        scope.attemptLimit,
      );

      const finished = await tx.$queryRaw<{ attemptNumber: number }[]>`
        UPDATE "VerificationAttemptReservation"
        SET "outcome" = ${recordedOutcome}::"VerificationAttemptOutcome",
            "completedAt" = ${settledAt}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "reservationId" = ${input.reservationId}::uuid
          AND "outcome" = 'pending'
        RETURNING "attemptNumber"
      `;
      if (finished.length === 0) return { kind: 'stale_reservation', verification: row };

      const result: ChallengeResult = live
        ? input.outcome
        : row.status !== 'pending'
          ? 'not_pending'
          : 'expired';
      // One settlement decision per slot, appended in the transaction that writes its verdict. A
      // superseded or abandoned result is a typed refusal, so a late match can never read as an allow.
      await appendChallengeDecision(
        challengeResultDecision(
          {
            companyId,
            verificationId: input.verificationId,
            caseId: scope.caseId,
            attemptNumber: reservation.attemptNumber,
            effectiveLimit,
            settingsRevision: await settingsRevision(),
            occurredAt: settledAt,
          },
          result,
          await reservationDecisionLink(input.verificationId, reservation.attemptNumber),
        ),
      );

      const settleVerdict = (verdict: ProofVerdictResult) =>
        insertProofVerdict(tx, {
          companyId,
          verificationId: input.verificationId,
          submissionRef,
          conversationId: scope.conversationId,
          clientMessageId: scope.clientMessageId,
          challengeAlias: scope.challengeAlias,
          reservationId: input.reservationId,
          attemptNumber: reservation.attemptNumber,
          result: verdict,
          effectiveLimit,
          effectiveExpiresAt: boundedExpiresAt,
          settledAt: new Date(settledAt),
        });

      if (!live) {
        // The answer is recorded against the slot and its verdict, but a late result never revives an
        // expired or already terminal challenge, and it grants nothing.
        const verdict = await settleVerdict(
          result === 'expired' ? 'expired' : 'unknown',
        );
        return {
          kind: 'superseded',
          reason: row.status !== 'pending' ? 'verification_not_pending' : 'verification_expired',
          verification: row,
          verdict,
        };
      }

      if (input.outcome === 'mismatched') {
        // The slot was counted when it was reserved: a mismatch only decides what the challenge has
        // left. A sibling slot that is still in flight could still answer — the one-pending rule means
        // there is none for an API challenge — so the fenced count decides whether this is the final
        // allowed mismatch.
        const outstanding = await tx.verificationAttemptReservation.count({
          where: {
            companyId,
            verificationId: input.verificationId,
            outcome: 'pending',
          },
        });
        const exhausted = row.attempts.used >= effectiveLimit && outstanding === 0;
        const updated = await tx.$queryRaw<{ expiresAt: Date }[]>`
          UPDATE "VerificationRecord" v
          SET "status" = ${exhausted ? 'locked' : 'pending'}::"VerificationStatus",
              "failureReason" = ${exhausted ? 'attempts_exhausted' : null},
              "completedAt" = ${exhausted ? settledAt : null}::timestamptz
          WHERE v."companyId" = ${companyId}::uuid
            AND v."verificationId" = ${input.verificationId}::uuid
            AND v."status" = 'pending'::"VerificationStatus"
          RETURNING v."expiresAt"
        `;
        if (updated.length === 0) {
          // The challenge moved between the locked read and this update: the mismatch is recorded
          // against the slot, but the verdict stays `unknown`, which grants nothing.
          const afterVerdict = await settleVerdict('unknown');
          return {
            kind: 'superseded',
            reason: 'verification_not_pending',
            verification: row,
            verdict: afterVerdict,
          };
        }
        await syncCaseSummary(
          tx,
          companyId,
          input.verificationId,
          scope.caseId,
          exhausted ? 'locked' : 'pending',
          updated[0].expiresAt,
        );
        const verdict = await settleVerdict(exhausted ? 'locked' : 'mismatched');
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        return { kind: 'settled', verification: after, verdict, completion: null };
      }

      if (input.outcome === 'unknown') {
        // Unavailable, timed out or interrupted: the slot stays spent and nothing is granted, and the
        // verdict records that this submission has no answer rather than waiting for one.
        const verdict = await settleVerdict('unknown');
        const after = await current(input.verificationId);
        if (after === null) return { kind: 'not_found' };
        return { kind: 'settled', verification: after, verdict, completion: null };
      }

      // A match succeeds even when this was the last reserved slot: the count was spent at reservation
      // time. The grant is good only until the deadline it was applied against, the submission that
      // earned it is written in the same statement, and the sibling reconciliation is the API path's
      // own: every pending slot of this challenge becomes `unknown` in this transaction, and its
      // verdict is written only when the app settles that slot with an authoritative result.
      const appliedExpiresAt = boundedExpiresAt.toISOString();
      const updated = await tx.$queryRaw<{ caseId: string | null; expiresAt: Date }[]>`
        UPDATE "VerificationRecord" v
        SET "status" = 'succeeded'::"VerificationStatus",
            "completedAt" = ${settledAt}::timestamptz,
            "failureReason" = NULL,
            "successfulSubmissionRef" = ${submissionRef}::uuid,
            "expiresAt" = LEAST(v."expiresAt", ${appliedExpiresAt}::timestamptz)
        WHERE v."companyId" = ${companyId}::uuid
          AND v."verificationId" = ${input.verificationId}::uuid
          AND v."status" = 'pending'::"VerificationStatus"
        RETURNING v."caseId", v."expiresAt"
      `;
      if (updated.length === 0) {
        const afterVerdict = await settleVerdict('unknown');
        return {
          kind: 'superseded',
          reason: 'verification_not_pending',
          verification: row,
          verdict: afterVerdict,
        };
      }

      await reconcilePendingReservations({
        verificationId: input.verificationId,
        caseId: updated[0].caseId,
        at: settledAt,
      });
      await syncCaseSummary(
        tx,
        companyId,
        input.verificationId,
        scope.caseId,
        'succeeded',
        updated[0].expiresAt,
      );
      if (updated[0].caseId !== null) {
        await recordFirstVerification(
          tx,
          companyId,
          updated[0].caseId,
          input.verificationId,
          settledAt,
        );
      }

      const verdict = await settleVerdict('verified');
      // The outstanding completion commits with the grant it owes, under the same `(C, M, H)`, slot
      // and instant: an exact retry of this submission reads this row and repairs it, and no reader can
      // see a verified verdict without the completion the app must finish.
      const completion = await insertProofCompletion(tx, {
        companyId,
        verificationId: input.verificationId,
        submissionRef,
        conversationId: scope.conversationId,
        clientMessageId: scope.clientMessageId,
        challengeAlias: scope.challengeAlias,
        caseId: scope.caseId,
        reservationId: input.reservationId,
        attemptNumber: reservation.attemptNumber,
        grantedAt: new Date(settledAt),
      });
      const after = await current(input.verificationId);
      if (after === null) return { kind: 'not_found' };
      return { kind: 'settled', verification: after, verdict, completion };
    },

    async findReservation(
      callCompanyId: string,
      verificationId: string,
      reservationId: string,
    ): Promise<AttemptReservation | null> {
      assertCompany(context, callCompanyId);
      const rows = await tx.$queryRaw<ReservationRow[]>`
        SELECT * FROM "VerificationAttemptReservation"
        WHERE "companyId" = ${companyId}::uuid
          AND "verificationId" = ${verificationId}::uuid
          AND "reservationId" = ${reservationId}::uuid
      `;
      return rows[0] === undefined ? null : toReservation(rows[0]);
    },

    async recordTerminalSubmission(
      input: RecordTerminalSubmissionStoreInput,
    ): Promise<RecordTerminalSubmissionStoreResult> {
      assertCompany(context, input.companyId);
      // Lock this challenge's own row before reading the ledger, the same order `reserveAttempt`,
      // `completeAttempt` and `settle` take. An identical retry that arrives concurrently waits
      // here instead of racing the first one to the decision row, so it reads the disposition
      // that record committed — with the instant the first submission arrived — and appends
      // nothing, rather than disagreeing about `occurredAt` and failing the write. The lock is
      // per verification, so distinct challenges never contend with each other.
      await tx.$queryRaw`
        SELECT "verificationId" FROM "VerificationRecord"
        WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${input.verificationId}::uuid
        FOR UPDATE
      `;
      // The submission's own opaque scope: tenant, challenge and the server-accepted reference.
      // It is derived, never stored as a client string, so no submitted text, case or clock
      // reading names this row.
      const logicalRequestId = challengeSubmissionRequestId(
        companyId,
        input.verificationId,
        input.submissionId,
      );
      // A retry of this exact submission reads the disposition that was recorded for it and
      // appends nothing. Two distinct submissions of the same challenge produce different
      // scopes even when they arrive in the same tick, so neither can be mistaken for the
      // other's replay.
      const existing = await guard.decisions.find(
        companyId,
        logicalRequestId,
        CHALLENGE_REFUSE_STAGE,
        1,
      );
      if (existing !== null) {
        const recorded = challengeRefusalOf(existing);
        if (recorded === null) {
          // A row at this scope that is not a challenge refusal cannot stand for one.
          throw conflict('the recorded submission decision is not a challenge refusal', {
            logicalRequestId,
          });
        }
        return { kind: 'recorded', reason: recorded, replayed: true };
      }

      const verification = await current(input.verificationId);
      if (verification === null) return { kind: 'not_found' };
      // The record and its evidence commit together: a submission refused before any slot was
      // taken still leaves a linked, proof-free decision naming the attempt count it did not
      // change.
      await appendChallengeDecision(
        challengeSubmissionRefusalDecision(
          {
            companyId,
            verificationId: input.verificationId,
            ...(verification.caseId === undefined ? {} : { caseId: verification.caseId }),
            submissionId: input.submissionId,
            attemptsUsed: verification.attempts.used,
            effectiveLimit: Math.max(1, verification.attempts.limit),
            settingsRevision: await settingsRevision(),
            occurredAt: input.at,
          },
          input.reason,
        ),
      );
      return { kind: 'recorded', reason: input.reason, replayed: false };
    },

    async attemptOutcomeForSubmission(
      input: AttemptOutcomeLookupInput,
    ): Promise<AttemptSlotRecord | null> {
      assertCompany(context, input.companyId);
      // The same derived identity the slot wrote: a repeat of a submission names that submission's
      // slot and nothing else, and a value outside the accepted shape names no slot at all.
      const submissionRef = deriveSubmissionRef(
        companyId,
        input.verificationId,
        input.submissionId,
      );
      if (submissionRef === null) return null;
      // The same fence every writer of this challenge takes, in the same order: the challenge row
      // first, then the slot. The caller holds the per-company settings fence around this read, as
      // the reserve and the finish do, so a same-reference answer to a challenge that is already
      // locked or terminal cannot be read from under a reserve or a settlement in progress.
      await tx.$queryRaw`
        SELECT "verificationId" FROM "VerificationRecord"
        WHERE "companyId" = ${companyId}::uuid AND "verificationId" = ${input.verificationId}::uuid
        FOR UPDATE
      `;
      const rows = await tx.$queryRaw<{ outcome: AttemptOutcomeState; effectiveLimit: number }[]>`
        SELECT r."outcome", r."effectiveLimit"
        FROM "VerificationAttemptReservation" r
        WHERE r."companyId" = ${companyId}::uuid
          AND r."verificationId" = ${input.verificationId}::uuid
          AND r."submissionRef" = ${submissionRef}::uuid
      `;
      const row = rows[0];
      return row === undefined ? null : { outcome: row.outcome, effectiveLimit: row.effectiveLimit };
    },

    async hasSuccessfulProofSubmission(
      input: HasSuccessfulProofSubmissionInput,
    ): Promise<boolean> {
      assertCompany(context, input.companyId);
      // The comparison is against the derived opaque scope, never against anything the reader
      // sent: a submission outside the accepted shape cannot name a recorded success at all.
      const successfulRef = deriveSubmissionRef(
        companyId,
        input.verificationId,
        input.submissionId,
      );
      if (successfulRef === null) return false;
      // One existence probe inside the company and challenge, answered by the existing
      // (company, verification) key: a success only counts when it is `succeeded` *and* carries
      // exactly this submission's reference. A null reference (a legacy success) or another
      // submission's reference is absent here, which reads as false.
      const rows = await tx.$queryRaw<{ present: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM "VerificationRecord" v
          WHERE v."companyId" = ${companyId}::uuid
            AND v."verificationId" = ${input.verificationId}::uuid
            AND v."status" = 'succeeded'::"VerificationStatus"
            AND v."successfulSubmissionRef" = ${successfulRef}::uuid
        ) AS "present"
      `;
      return rows[0]?.present === true;
    },

  };
}
