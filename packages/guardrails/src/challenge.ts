import { CODE_CEILINGS, type GuardReasonCode, type VerificationStatus } from '@teekirol/shared-types';

/**
 * Challenge limits and expiry.
 *
 * A challenge allows at most three submissions and lives at most 900 seconds from its
 * server-recorded issue instant; a shorter configured limit or lifetime wins, and a
 * configured value above the ceiling is rejected rather than silently clamped. The expiry
 * instant itself is invalid: at `expiresAt` the challenge is expired.
 *
 * Attempts are spent by the persisted conditional update that takes the numbered reservation
 * in the store, not by this module; this module decides what the stored record means before
 * such an update is attempted and what a legacy record with a longer lifetime or a higher cap
 * is allowed to do. The decision is taken inside the reservation transaction, so it is the
 * same decision whether the answer arrives on a web session or through a direct caller.
 */

export interface ResolvedChallengePolicy {
  readonly attempts: number;
  readonly lifetimeSeconds: number;
}

/**
 * How long a reserved slot may stay unfinished before an abandoned one is recorded as unknown.
 *
 * A reservation is taken before the provider is asked, so a process that dies in between
 * leaves a slot that no caller will ever settle. Once it is older than this bound the slot is
 * recorded as `unknown` — still spent, and now unambiguous — the next time the challenge is
 * used. The bound is far above any provider call this platform allows; a challenge lifetime is
 * at most 900 seconds, so a slot this old can never be applied successfully anyway.
 */
export const CHALLENGE_RESERVATION_IDLE_SECONDS = 60;

export interface ConfiguredChallengePolicy {
  readonly attempts?: number;
  readonly lifetimeSeconds?: number;
}

export class ChallengePolicyError extends Error {
  constructor(readonly code: 'attempts_above_ceiling' | 'lifetime_above_ceiling' | 'invalid_policy') {
    super(code);
    this.name = 'ChallengePolicyError';
  }
}

/** Validate configured values against the code ceilings. Content-free error codes only. */
export function resolveChallengePolicy(configured: ConfiguredChallengePolicy = {}): ResolvedChallengePolicy {
  const attempts = configured.attempts ?? CODE_CEILINGS.challengeAttempts;
  const lifetimeSeconds = configured.lifetimeSeconds ?? CODE_CEILINGS.challengeLifetimeSeconds;
  if (!Number.isInteger(attempts) || attempts < 1) throw new ChallengePolicyError('invalid_policy');
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 1) {
    throw new ChallengePolicyError('invalid_policy');
  }
  if (attempts > CODE_CEILINGS.challengeAttempts) throw new ChallengePolicyError('attempts_above_ceiling');
  if (lifetimeSeconds > CODE_CEILINGS.challengeLifetimeSeconds) {
    throw new ChallengePolicyError('lifetime_above_ceiling');
  }
  return { attempts, lifetimeSeconds };
}

/** The expiry a freshly issued challenge receives, from the server's issue instant. */
export function challengeExpiry(issuedAt: string, policy: ResolvedChallengePolicy): string {
  const issued = Date.parse(issuedAt);
  if (!Number.isFinite(issued)) throw new TypeError('the issue instant is not a valid timestamp');
  return new Date(issued + policy.lifetimeSeconds * 1000).toISOString();
}

export type ChallengeUseOutcome =
  | {
      readonly kind: 'usable';
      readonly attemptsRemaining: number;
      readonly expiresAt: string;
      readonly checkedRules: readonly GuardReasonCode[];
    }
  | {
      readonly kind: 'block';
      readonly code: GuardReasonCode;
      readonly detail: string;
      readonly checkedRules: readonly GuardReasonCode[];
    };

/**
 * The effective challenge policy for one company: the smaller of the deployment baseline, the
 * tenant revision published for that company and the code ceiling wins for both the attempt
 * count and the lifetime.
 *
 * An absent tenant value inherits the baseline, and the baseline itself is bounded by
 * `resolveChallengePolicy`, so a revision can only tighten. `null` means the company has
 * published no revision at all; a revision that cannot be read is a fault the caller must
 * handle, never a reason to fall back to this function.
 */
export function effectiveChallengePolicy(
  baseline: ResolvedChallengePolicy,
  tenant: ConfiguredChallengePolicy | null,
): ResolvedChallengePolicy {
  return resolveChallengePolicy({
    attempts: Math.min(baseline.attempts, tenant?.attempts ?? CODE_CEILINGS.challengeAttempts),
    lifetimeSeconds: Math.min(
      baseline.lifetimeSeconds,
      tenant?.lifetimeSeconds ?? CODE_CEILINGS.challengeLifetimeSeconds,
    ),
  });
}

/**
 * A `ChallengeUseOutcome` block, in the vocabulary a consumed-attempt decision uses.
 *
 * The persisted record's own defects (a fractional cap, an unparseable timestamp) are
 * reported apart from a legitimate refusal, so a caller can tell "this challenge is finished"
 * from "this challenge cannot be judged".
 */
export type ChallengeBlockReason =
  | 'verification_expired'
  | 'attempts_exhausted'
  | 'verification_not_pending'
  | 'challenge_invalid';

export function challengeBlockReason(code: GuardReasonCode): ChallengeBlockReason {
  switch (code) {
    case 'challenge_expired':
      return 'verification_expired';
    case 'challenge_attempts_exhausted':
      return 'attempts_exhausted';
    case 'challenge_not_pending':
      return 'verification_not_pending';
    default:
      return 'challenge_invalid';
  }
}

/**
 * Decide whether a stored challenge may still consume an attempt.
 *
 * `now >= expiresAt` is expired, and an effective lifetime shorter than the stored one
 * (a tightened ceiling after issuance) also applies. A record whose status is not pending
 * cannot be used, and an attempt cap above the ceiling is reduced to the ceiling for
 * legacy rows.
 *
 * `checkedRules` names only the comparisons this call reached. A stored attempt cap that is
 * fractional, negative or absent is a malformed record and blocks rather than being read as
 * "no limit".
 */
export function evaluateChallengeUse(input: {
  readonly status: VerificationStatus;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly attemptsUsed: number;
  readonly attemptsLimit: number;
  readonly now: string;
  readonly policy?: ResolvedChallengePolicy;
}): ChallengeUseOutcome {
  const policy = input.policy ?? resolveChallengePolicy();
  const checkedRules: GuardReasonCode[] = ['challenge_not_pending'];

  const block = (
    code: GuardReasonCode,
    detail: string,
    extra: readonly GuardReasonCode[] = [],
  ): ChallengeUseOutcome => ({
    kind: 'block',
    code,
    detail,
    checkedRules: [...new Set([...checkedRules, ...extra, code])],
  });

  if (input.status !== 'pending') {
    if (input.status === 'expired') {
      return block('challenge_expired', 'the challenge has expired');
    }
    if (input.status === 'locked') {
      return block('challenge_attempts_exhausted', 'the challenge has no attempts left');
    }
    return block('challenge_not_pending', 'the challenge is not pending');
  }

  checkedRules.push('challenge_expired');
  const issued = Date.parse(input.issuedAt);
  const storedExpiry = Date.parse(input.expiresAt);
  const now = Date.parse(input.now);
  if (!Number.isFinite(issued) || !Number.isFinite(storedExpiry) || !Number.isFinite(now)) {
    return block('challenge_ceiling_invalid', 'the challenge timestamps are invalid');
  }
  const effectiveExpiry = Math.min(storedExpiry, issued + policy.lifetimeSeconds * 1000);
  if (now >= effectiveExpiry) {
    return block('challenge_expired', 'the challenge is expired at this moment');
  }

  checkedRules.push('challenge_attempts_exhausted');
  if (!Number.isInteger(input.attemptsLimit) || input.attemptsLimit < 1) {
    return block('challenge_ceiling_invalid', 'the stored attempt limit is invalid');
  }
  const effectiveLimit = Math.min(input.attemptsLimit, CODE_CEILINGS.challengeAttempts, policy.attempts);
  if (!Number.isInteger(input.attemptsUsed) || input.attemptsUsed < 0) {
    return block('challenge_ceiling_invalid', 'the attempt count is invalid');
  }
  if (input.attemptsUsed >= effectiveLimit) {
    return block('challenge_attempts_exhausted', 'the challenge has no attempts left');
  }

  checkedRules.push('allowed');
  return {
    kind: 'usable',
    attemptsRemaining: effectiveLimit - input.attemptsUsed,
    expiresAt: new Date(effectiveExpiry).toISOString(),
    checkedRules: [...new Set(checkedRules)],
  };
}
