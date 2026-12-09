/**
 * The deterministic outreach gate.
 *
 * Every input is re-read immediately before a send and compared here, inside the same
 * transaction that claims the delivery. Nothing the customer approved is taken from
 * memory: the digest is recomputed from the stored terms, and the current principal,
 * session binding, case ownership, run state, policy release, directory release, expected
 * destination and expiry are all checked again. A changed recipient, subject, question,
 * principal, policy or directory is a block, not a retry.
 *
 * The gate is pure: it makes no calls and writes nothing. The conditional claim in the
 * store re-checks the durable subset atomically, and a disagreement between the two is a
 * lost claim rather than a send.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  outreachConsentDigest,
  type CoordinationRunStatus,
  type OutreachConsent,
  type OutreachDirectoryEntry,
} from '@teekirol/shared-types';

import type { OutreachAuthorityPort, OutreachPolicyPort } from './ports.js';

export type OutreachGateBlockReason =
  | 'company_mismatch'
  | 'consent_not_active'
  | 'consent_expired'
  | 'consent_revoked'
  | 'digest_mismatch'
  | 'ownership_handoff'
  | 'case_closed'
  | 'run_closed'
  | 'deadline_passed'
  | 'attempts_exhausted'
  | 'authority_missing'
  | 'policy_changed'
  | 'directory_changed'
  | 'already_acknowledged'
  /** Another message for this case may already have left and is not accounted for. */
  | 'unresolved_effect';

export type OutreachGateDecision =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly reason: OutreachGateBlockReason; readonly detail: string };

/** The case state the gate re-reads. A summary, not the whole aggregate. */
export interface OutreachGateCase {
  readonly companyId: string;
  readonly caseId: string;
  readonly status: string;
  readonly ownerKind: 'automation' | 'operator';
  readonly automationPaused: boolean;
  readonly verificationStatus: string;
  readonly verificationExpiresAt: string;
  /** True when an accepted or in-progress handoff owns the case. */
  readonly handoffOwnsCase: boolean;
}

/** The run state the gate re-reads, so a closed run can never send again. */
export interface OutreachGateRun {
  readonly companyId: string;
  readonly caseId: string;
  readonly status: CoordinationRunStatus;
  readonly deadline: string;
}

/** What the caller is asking to do, and as whom. */
export interface OutreachGateRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly actorId: string;
  /** The one-way binding of the session that consented. Never a session id. */
  readonly sessionBinding: string;
  readonly verificationId: string;
  /** The digest the customer approved, as the caller presents it. */
  readonly consentDigest: string;
  readonly directoryId: string;
  readonly directoryVersion: string;
  readonly merchantRef: string;
  readonly merchantPrincipalRef: string;
  readonly destinationRef: string;
  /** Digest of the address the directory resolved right now. */
  readonly destinationDigest: string;
}

export interface OutreachGateAttempt {
  readonly acknowledged: boolean;
  readonly attemptsMade: number;
  readonly maxAttempts: number;
}

export interface OutreachGateInput {
  readonly now: string;
  readonly request: OutreachGateRequest;
  readonly consent: OutreachConsent | null;
  readonly directoryEntry: OutreachDirectoryEntry | null;
  /** The directory release in force right now, or null when unavailable. */
  readonly currentDirectoryVersion: string | null;
  readonly policy: Awaited<ReturnType<OutreachPolicyPort['current']>>;
  readonly authority: Awaited<ReturnType<OutreachAuthorityPort['current']>>;
  readonly serviceCase: OutreachGateCase;
  readonly run: OutreachGateRun | null;
  readonly attempt: OutreachGateAttempt | null;
}

const CLOSED_CASE_STATUSES = new Set(['closed', 'resolved']);
const LIVE_RUN_STATUSES = new Set<CoordinationRunStatus>(['running', 'waiting']);

function blocked(reason: OutreachGateBlockReason, detail: string): OutreachGateDecision {
  return { kind: 'blocked', reason, detail };
}

function isExpired(instant: string, now: string): boolean {
  const parsed = Date.parse(instant);
  return Number.isNaN(parsed) || parsed <= Date.parse(now);
}

/**
 * Decide whether one send may proceed.
 *
 * The order is deliberate: identity and scope first, then the grant, then the run and the
 * case's authority and ownership, then the current policy and directory releases, then the
 * attempt budget. A caller learns the first reason it is blocked, and every reason is a
 * state the API has to surface rather than an invented success.
 */
export function evaluateOutreachGate(input: OutreachGateInput): OutreachGateDecision {
  const { request, consent, serviceCase, run, now } = input;

  if (
    request.companyId !== serviceCase.companyId ||
    request.caseId !== serviceCase.caseId ||
    (consent !== null && (consent.companyId !== request.companyId || consent.caseId !== request.caseId)) ||
    (run !== null && (run.companyId !== request.companyId || run.caseId !== request.caseId))
  ) {
    return blocked('company_mismatch', 'the request, the case, the run and the consent must describe one company and case');
  }

  if (run === null) return blocked('run_closed', 'the run does not exist');
  if (!LIVE_RUN_STATUSES.has(run.status)) {
    return blocked('run_closed', `the run is ${run.status}`);
  }

  if (consent === null) return blocked('consent_not_active', 'no consent was recorded for this case');
  if (consent.status === 'revoked') return blocked('consent_revoked', 'the customer revoked consent');
  if (consent.status === 'expired') return blocked('consent_expired', 'the consent expired');
  if (consent.status === 'declined') return blocked('consent_not_active', 'the customer declined the proposal');
  if (consent.status !== 'active') {
    return blocked('consent_not_active', `the consent is ${consent.status}, not an active grant`);
  }

  // The digest in force must be the digest of the stored terms, and the caller must
  // present it: a changed destination, subject, principal or policy cannot reuse a grant.
  const recomputed = outreachConsentDigest(consent.terms);
  if (recomputed !== consent.consentDigest) {
    return blocked('digest_mismatch', 'the stored terms no longer match the approved digest');
  }
  if (request.consentDigest !== consent.consentDigest) {
    return blocked('digest_mismatch', 'the caller presented a different digest than the customer approved');
  }
  if (consent.terms.subject !== OUTREACH_MESSAGE_SUBJECT) {
    return blocked('digest_mismatch', 'the approved subject is not the fixed subject');
  }
  if (
    request.directoryId !== consent.terms.directoryId ||
    request.directoryVersion !== consent.terms.directoryVersion ||
    request.merchantRef !== consent.terms.merchantRef ||
    request.merchantPrincipalRef !== consent.terms.merchantPrincipalRef ||
    request.destinationRef !== consent.terms.destinationRef ||
    request.destinationDigest !== consent.terms.destinationDigest
  ) {
    return blocked(
      'digest_mismatch',
      'the recipient, respondent, directory release or resolved destination differs from the approved terms',
    );
  }

  if (consent.grantedBy === undefined || consent.grantedBy.kind !== 'customer') {
    return blocked('authority_missing', 'the grant names no consenting customer');
  }
  if (consent.grantedBy.actorId !== request.actorId) {
    return blocked('authority_missing', 'the grant was given by a different customer');
  }
  if (consent.sessionBinding === undefined || consent.sessionBinding !== request.sessionBinding) {
    return blocked('authority_missing', 'the request is not the session binding the consent was given in');
  }
  if (consent.verificationId === undefined || consent.verificationId !== request.verificationId) {
    return blocked('authority_missing', 'the request is not the verification the consent was bound to');
  }
  if (input.authority.kind !== 'verified') {
    return blocked('authority_missing', input.authority.reason);
  }

  if (isExpired(consent.terms.expiresAt, now)) {
    return blocked('consent_expired', `the consent expired at ${consent.terms.expiresAt}`);
  }
  if (isExpired(run.deadline, now)) {
    return blocked('deadline_passed', `the run deadline passed at ${run.deadline}`);
  }
  if (CLOSED_CASE_STATUSES.has(serviceCase.status)) {
    return blocked('case_closed', `the case is ${serviceCase.status}`);
  }
  if (serviceCase.ownerKind === 'operator' || serviceCase.automationPaused || serviceCase.handoffOwnsCase) {
    return blocked('ownership_handoff', 'an operator owns the case, so automated sends are paused');
  }
  if (serviceCase.verificationStatus !== 'succeeded' || isExpired(serviceCase.verificationExpiresAt, now)) {
    return blocked('authority_missing', 'the case verification is not current');
  }

  if (!input.policy.enabled) {
    return blocked('policy_changed', 'the feature flag is off, so no new send may start');
  }
  if (input.policy.outcome !== 'allow' || input.policy.policyVersion !== consent.terms.policyVersion) {
    return blocked('policy_changed', `the outreach policy is ${input.policy.outcome} at ${input.policy.policyVersion}`);
  }

  if (input.directoryEntry === null) {
    return blocked('directory_changed', 'the merchant is not in the approved directory release');
  }
  if (
    input.directoryEntry.merchantRef !== consent.terms.merchantRef ||
    input.directoryEntry.destinationRef !== consent.terms.destinationRef ||
    input.directoryEntry.merchantPrincipalRef !== consent.terms.merchantPrincipalRef
  ) {
    return blocked('directory_changed', 'the directory entry no longer describes the approved recipient');
  }
  if (input.directoryEntry.verification !== 'sandbox_verified') {
    return blocked('directory_changed', 'the directory entry is not a sandbox-verified merchant');
  }
  if (input.currentDirectoryVersion === null || input.currentDirectoryVersion !== consent.terms.directoryVersion) {
    return blocked('directory_changed', 'the approved directory release is not the one in force');
  }

  const attempt = input.attempt;
  if (attempt === null) return blocked('attempts_exhausted', 'the run has no prepared send intent');
  if (attempt.acknowledged) return blocked('already_acknowledged', 'the send was already acknowledged');
  if (attempt.attemptsMade >= attempt.maxAttempts) {
    return blocked('attempts_exhausted', 'the bounded attempt budget is spent');
  }

  return { kind: 'allowed' };
}
