import {
  CONTRACT_VERSION,
  GUARD_RULESET_RELEASE,
  GUARD_SCHEMA_VERSION,
  guardDecisionSchema,
  type GuardDecision,
  type GuardOutcome,
  type GuardReasonCode,
} from '@teekirol/shared-types';

import { deterministicGuardId } from './ids.js';

/**
 * The append-only evidence of one numbered challenge slot.
 *
 * A proof check is a reservation and then a result. Both are recorded as ordinary guard
 * decisions, in the transaction that takes or settles the slot, so the audit trail of a
 * challenge is append-only evidence beside the mutable reservation row rather than a
 * second mutable state.
 *
 * The logical request is the opaque verification id and the evaluation sequence is the
 * reserved attempt number, which is exactly the scope key the ledger's unique constraint
 * already uses: one decision per stage per numbered slot. The result names the reservation
 * decision as its previous decision, so a slot's history is a linked pair.
 *
 * A refusal before any slot exists is numbered by the refuse stage's own event sequence instead,
 * so a challenge that keeps being submitted against while it cannot consume an attempt records
 * every distinct disposition it applied, in order, without inventing a cap on how many of those
 * there may be.
 *
 * Nothing here accepts the response, the challenge handle or any provider material. The
 * bounded unit is the attempt number against the limit in force; the reason is a typed code.
 */

/** The stage a slot is taken at. */
export const CHALLENGE_RESERVE_STAGE = 'verification_reserve' as const;
/** The stage the result of a taken slot is recorded at. */
export const CHALLENGE_SETTLE_STAGE = 'verification_settle' as const;
/** The stage a submission refused before any slot was taken is recorded at. */
export const CHALLENGE_REFUSE_STAGE = 'verification_refuse' as const;

export type ChallengeDecisionStage =
  | typeof CHALLENGE_RESERVE_STAGE
  | typeof CHALLENGE_SETTLE_STAGE
  | typeof CHALLENGE_REFUSE_STAGE;

/** The typed result a taken slot can settle with, including the two refusals of a late one. */
export type ChallengeResult = 'matched' | 'mismatched' | 'unknown' | 'expired' | 'not_pending';

/** Why a submission was refused before any slot was taken. */
export type ChallengeRefusal =
  | 'verification_expired'
  | 'attempts_exhausted'
  | 'verification_not_pending'
  | 'challenge_invalid';

/** The fields every challenge decision carries, whichever stage records it. */
export interface ChallengeDecisionFields {
  readonly companyId: string;
  readonly verificationId: string;
  /** The case the challenge belongs to, when it has one. */
  readonly caseId?: string;
  /** The effective attempt ceiling recorded with the decision. */
  readonly effectiveLimit: number;
  /** The tenant settings revision in force when the decision was taken. */
  readonly settingsRevision: number;
  readonly occurredAt: string;
}

export interface ChallengeDecisionScope extends ChallengeDecisionFields {
  /** The 1-based slot number the decision is about. */
  readonly attemptNumber: number;
}

/**
 * The scope of a refusal, where the ledger sequence and the spent count are different facts.
 *
 * A refused submission never takes a slot, so its decision is not numbered by an attempt. It is
 * numbered by the refuse stage's own event sequence: the next one after the refusal already
 * recorded, or the position the submission would have taken when this is the first record for
 * the challenge. The slots the challenge had already spent stay in the bounded unit, so the row
 * still says how far the challenge had got when the submission was refused.
 */
export interface ChallengeRefusalScope extends ChallengeDecisionFields {
  /** The next event sequence at the refuse stage. It is not an attempt number. */
  readonly sequence: number;
  /** The slots the challenge had already spent when the submission was refused. */
  readonly attemptsUsed: number;
}

/**
 * One client submission of a challenge that can no longer take an answer.
 *
 * The submission is named by the opaque reference the server accepted for it — a bounded
 * client correlation value, or one this server generated for that attempt — never by the
 * answer and never by a clock reading. Two submissions that arrive in the same instant are
 * therefore two submissions, and a retry that carries the same reference is the same one.
 */
export interface ChallengeSubmissionScope extends ChallengeDecisionFields {
  /** Opaque, tenant- and challenge-scoped submission reference. Never proof material. */
  readonly submissionId: string;
  /** The slots the challenge had already spent when this submission was refused. */
  readonly attemptsUsed: number;
}

/**
 * The tenant- and challenge-scoped opaque identity of one submission.
 *
 * Derived from the tenant, the challenge it was submitted to and the submission reference
 * only, so the same retry names the same request in every process and after a restart, while
 * a distinct submission of the same challenge — even in the same tick — names a different one.
 */
export function challengeSubmissionRequestId(
  companyId: string,
  verificationId: string,
  submissionId: string,
): string {
  return deterministicGuardId('guard-challenge-submission-request', [
    companyId,
    verificationId,
    submissionId,
  ]);
}

/**
 * The stable identity of one decision at one stage.
 *
 * Derived from the opaque verification id, the stage and the recorded sequence only, so the same
 * event names the same decision in every process, a replay appends nothing, and a later stage
 * can link to the reservation decision without reading it back.
 */
export function challengeDecisionId(
  companyId: string,
  verificationId: string,
  stage: ChallengeDecisionStage,
  sequence: number,
): string {
  return deterministicGuardId('guard-challenge-slot', [
    companyId,
    verificationId,
    stage,
    String(sequence),
  ]);
}

const RESULT_REASONS: Readonly<Record<ChallengeResult, GuardReasonCode>> = {
  matched: 'allowed',
  mismatched: 'challenge_mismatched',
  unknown: 'challenge_unknown',
  expired: 'challenge_expired',
  not_pending: 'challenge_not_pending',
};

const REFUSAL_REASONS: Readonly<Record<ChallengeRefusal, GuardReasonCode>> = {
  verification_expired: 'challenge_expired',
  attempts_exhausted: 'challenge_attempts_exhausted',
  verification_not_pending: 'challenge_not_pending',
  challenge_invalid: 'challenge_ceiling_invalid',
};

function boundedAttempts(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new TypeError('the recorded attempt count is not a bounded integer');
  }
  return value;
}

function boundedSequence(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new TypeError('the recorded evaluation sequence is not a bounded integer');
  }
  return value;
}

function buildDecision(
  scope: ChallengeDecisionFields,
  stage: ChallengeDecisionStage,
  sequence: number,
  outcome: GuardOutcome,
  reason: GuardReasonCode,
  checked: number,
  previousDecisionId?: string,
  identity?: { readonly logicalRequestId: string; readonly decisionId: string },
): GuardDecision {
  return guardDecisionSchema.parse({
    contractVersion: CONTRACT_VERSION,
    schemaVersion: GUARD_SCHEMA_VERSION,
    decisionId:
      identity?.decisionId ?? challengeDecisionId(scope.companyId, scope.verificationId, stage, sequence),
    companyId: scope.companyId,
    logicalRequestId: identity?.logicalRequestId ?? scope.verificationId,
    evaluationSequence: boundedSequence(sequence),
    stage,
    actor: { kind: 'service' },
    ...(scope.caseId === undefined ? {} : { caseId: scope.caseId }),
    ...(previousDecisionId === undefined ? {} : { previousDecisionId }),
    settingsRevision: scope.settingsRevision,
    rulesetRelease: GUARD_RULESET_RELEASE,
    outcome,
    winningRule: reason,
    reasonCodes: [reason],
    checkedRules: [reason],
    matchCounts: [],
    ruleUnit: {
      unit: 'attempts',
      checked: boundedAttempts(checked),
      ceiling: boundedAttempts(scope.effectiveLimit),
    },
    occurredAt: scope.occurredAt,
  });
}

/** The decision that takes a numbered slot, written in the reservation transaction. */
export function challengeReserveDecision(scope: ChallengeDecisionScope): GuardDecision {
  return buildDecision(
    scope,
    CHALLENGE_RESERVE_STAGE,
    scope.attemptNumber,
    'allow',
    'challenge_reserved',
    scope.attemptNumber,
  );
}

/**
 * The decision that settles a taken slot, written in the settlement transaction.
 *
 * A `matched` result is the only result that admits; a mismatch, an outage and a late result
 * whose challenge had already ended are all typed refusals of this slot.
 */
export function challengeResultDecision(
  scope: ChallengeDecisionScope,
  result: ChallengeResult,
  reservationDecisionId?: string,
): GuardDecision {
  return buildDecision(
    scope,
    CHALLENGE_SETTLE_STAGE,
    scope.attemptNumber,
    result === 'matched' ? 'allow' : 'block',
    RESULT_REASONS[result],
    scope.attemptNumber,
    reservationDecisionId,
  );
}

/**
 * The evidence of a submission refused before any slot was taken.
 *
 * The decision is numbered by `sequence` — the refuse stage's own event order — and its bounded
 * unit is `attemptsUsed`, the count the challenge had already spent. A refusal at the first
 * record of a challenge is numbered at the position the submission would have taken, so the row
 * still says where the challenge stood; a later distinct disposition continues the stage
 * sequence beside it and links the record already there. Nothing about the submission itself is
 * recorded beyond the typed reason.
 */
export function challengeRefusalDecision(
  scope: ChallengeRefusalScope,
  reason: ChallengeRefusal,
  previousDecisionId?: string,
): GuardDecision {
  return buildDecision(
    scope,
    CHALLENGE_REFUSE_STAGE,
    scope.sequence,
    'block',
    REFUSAL_REASONS[reason],
    scope.attemptsUsed,
    previousDecisionId,
  );
}

/**
 * The evidence of one terminal submission: an answer offered to a challenge that can no longer
 * take it, refused before any slot was even considered.
 *
 * The decision is keyed by the submission's own opaque request identity, not by an attempt and
 * not by an instant, so every distinct submission of a decided challenge leaves its own
 * record — two arriving together do not collapse into one — while an equal retry of the same
 * submission reads the record that already exists and appends nothing. Its bounded unit is the
 * count the challenge had spent, and its reason is a typed code chosen from the challenge's
 * status; nothing about the offered answer, the handle or the provider is carried.
 */
export function challengeSubmissionRefusalDecision(
  scope: ChallengeSubmissionScope,
  reason: ChallengeRefusal,
): GuardDecision {
  return buildDecision(
    scope,
    CHALLENGE_REFUSE_STAGE,
    1,
    'block',
    REFUSAL_REASONS[reason],
    scope.attemptsUsed,
    undefined,
    {
      logicalRequestId: challengeSubmissionRequestId(
        scope.companyId,
        scope.verificationId,
        scope.submissionId,
      ),
      decisionId: deterministicGuardId('guard-challenge-submission-decision', [
        scope.companyId,
        scope.verificationId,
        scope.submissionId,
      ]),
    },
  );
}

/**
 * The typed refusal a recorded decision stands for, or `null` when the decision is not a
 * proof-free challenge refusal.
 *
 * This is how a replay reports the disposition that was actually recorded instead of deciding
 * the refused submission again: the ledger row is the answer, and a row that is not a refusal
 * of this stage is an integrity fault rather than a disposition to reuse.
 */
export function challengeRefusalOf(decision: GuardDecision): ChallengeRefusal | null {
  if (decision.stage !== CHALLENGE_REFUSE_STAGE || decision.outcome !== 'block') return null;
  const rule = decision.winningRule;
  if (rule === undefined) return null;
  for (const [reason, code] of Object.entries(REFUSAL_REASONS) as [ChallengeRefusal, GuardReasonCode][]) {
    if (code === rule) return reason;
  }
  return null;
}
