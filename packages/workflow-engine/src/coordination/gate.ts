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
  RESUME_REVIEW_CAUSES,
  outreachConsentDigest,
  type CoordinationReviewCause,
  type CoordinationRunStatus,
  type OutreachConsent,
  type OutreachDelivery,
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
  /** The operator who owns the case right now, when one is recorded. */
  readonly ownerId?: string;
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

/** Case statuses that are finished work: nothing may be attached to them or released on them. */
export const CLOSED_CASE_STATUSES: ReadonlySet<string> = new Set(['closed', 'resolved']);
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

/** Why an explicit operator resume of one run is refused. */
export type OutreachResumeBlockReason =
  | 'company_mismatch'
  /** The run is not in operator review: it is running, answered, cancelled or inconclusive. */
  | 'run_not_in_review'
  /** The inquiry already published its result, so there is nothing to re-open. */
  | 'already_published'
  | 'case_closed'
  | 'consent_not_active'
  | 'consent_expired'
  | 'consent_revoked'
  | 'digest_mismatch'
  | 'authority_missing'
  | 'policy_changed'
  | 'directory_changed'
  | 'deadline_passed'
  /** The case still holds a message that may have been sent and is not accounted for. */
  | 'unresolved_effect'
  /** Two authenticated answers contradict each other: only a person can choose between them. */
  | 'evidence_conflict'
  /** An authenticated reply was outside the allowed vocabulary and nobody has read it yet. */
  | 'unsupported_reply'
  /** A reply was quarantined — another principal, thread or window — and nobody has read it. */
  | 'quarantine_unresolved'
  /** Nothing was delivered, so there is no reply for a resumed inquiry to wait for. */
  | 'send_not_delivered'
  /** The case moved to another operator while the release was decided. */
  | 'not_case_owner'
  /**
   * The review was opened for something a settled send cannot answer — a quarantined reply, an
   * unread reply, a conflict — or nobody recorded why it was opened at all.
   */
  | 'review_not_resumable';

export type OutreachResumeDecision =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly reason: OutreachResumeBlockReason; readonly detail: string };

/** What the case's own effect record says, read under the case lock with the rest. */
export interface OutreachResumeEffects {
  /** Sends of this case, across every run, whose effect is not accounted for. */
  readonly outstanding: number;
  /** True when the run already published its result. */
  readonly published: boolean;
  /** True when a stored answer contradicts another stored answer. */
  readonly conflictingEvidence: boolean;
  /** True when a stored answer was outside the allowed vocabulary and is unread. */
  readonly unsupportedEvidence: boolean;
}

/** What the caller is asking to resume, and as whom. */
export interface OutreachResumeGateRequest {
  readonly companyId: string;
  readonly caseId: string;
  /**
   * The operator asking, when a person is asking.
   *
   * The read-only preview names no actor and passes none; the transition always names the
   * authenticated operator, and that operator must still own the case when the decision is taken
   * under the lock — a case that moved to another operator, or one whose ownership returned to
   * automation, is refused rather than released by someone who no longer holds it.
   */
  readonly operatorId?: string;
}

export interface OutreachResumeGateInput {
  readonly now: string;
  readonly request: OutreachResumeGateRequest;
  readonly consent: OutreachConsent | null;
  readonly directoryEntry: OutreachDirectoryEntry | null;
  readonly currentDirectoryVersion: string | null;
  /** Digest of the address the directory resolves for the approved reference right now. */
  readonly destinationDigest: string;
  readonly policy: Awaited<ReturnType<OutreachPolicyPort['current']>>;
  readonly authority: Awaited<ReturnType<OutreachAuthorityPort['current']>>;
  readonly serviceCase: OutreachGateCase;
  readonly run: OutreachGateRun;
  readonly effects: OutreachResumeEffects;
  /**
   * The run's own send, read under the same lock.
   *
   * It is what a resumed inquiry would wait on, so it decides whether there is anything to
   * resume: an acknowledged acceptance is a message in the world, and nothing else is.
   */
  readonly delivery: OutreachDelivery | null;
  /**
   * True when a reply for this case was quarantined and nobody has read it.
   *
   * Read from the evidence that recorded it and from the typed audit row that outlives a purged
   * evidence row. A receipt cannot answer it, so it holds the review whether or not the
   * evidence behind it still exists.
   */
  readonly quarantinedFacts: boolean;
  /**
   * Why this run was put into review, from the durable audit trail — or null when nobody
   * recorded a cause. The audit row outlives the evidence and the send it was opened for, so
   * this is the narrow, durable basis the resume decides on.
   */
  readonly reviewCause: CoordinationReviewCause | null;
}

/**
 * Decide whether an operator may resume one inquiry that is held in review.
 *
 * Resuming re-opens automated work on a case where a message may still be in the world, so the
 * decision is the send gate's questions asked again — the same frozen terms, the same grant and
 * authority, the same policy release, the same directory release and destination, the same
 * expiry — plus the questions only a resume has: does the case still hold an effect nobody has
 * accounted for, is there a delivered message for the resumed inquiry to wait for, and is the
 * review one a settled send can clear?
 *
 * Those come first, right after the run's state: while a message may still be in the world, or a
 * person still has to choose between answers, or nothing was delivered at all, a current policy
 * release is not a reason to re-open the case.
 *
 * Three differences from the send gate are deliberate. A run in review is the *subject* of a
 * resume, so its status is checked against `needs_review` rather than against live work. An
 * operator is the actor, so the operator is not asked to prove they are the consenting
 * customer: the grant's own customer, session binding and verification are re-checked against
 * the authority port instead. And ownership does not block the decision — an operator-held case
 * is exactly where a handback starts — because every other path still gates work: dispatch, the
 * claim predicate and publication all refuse to act while an operator owns the case, so a
 * resumed run waits for the handoff rather than working through it. What ownership does decide
 * is *who*, and it decides it from the case as it stands here: a release that names an operator
 * is granted to that operator only, while that operator still owns the case.
 */
export function evaluateResumeGate(input: OutreachResumeGateInput): OutreachResumeDecision {
  const { request, consent, serviceCase, run, now } = input;
  const refused = (reason: OutreachResumeBlockReason, detail: string): OutreachResumeDecision => ({
    kind: 'blocked',
    reason,
    detail,
  });

  if (
    request.companyId !== serviceCase.companyId ||
    request.caseId !== serviceCase.caseId ||
    (consent !== null && (consent.companyId !== request.companyId || consent.caseId !== request.caseId)) ||
    run.companyId !== request.companyId ||
    run.caseId !== request.caseId
  ) {
    return refused('company_mismatch', 'the request, the case, the run and the consent must describe one company and case');
  }

  if (run.status === 'cancelled') return refused('run_not_in_review', 'the run is cancelled');
  if (run.status === 'answered' || run.status === 'inconclusive') {
    return refused('run_not_in_review', `the run is ${run.status}`);
  }
  if (run.status !== 'needs_review') {
    return refused('run_not_in_review', `the run is ${run.status}, not held for review`);
  }
  if (input.effects.published) {
    return refused('already_published', 'the inquiry already published its result');
  }
  if (CLOSED_CASE_STATUSES.has(serviceCase.status)) return refused('case_closed', `the case is ${serviceCase.status}`);

  // Who decides: the operator who owns the case right now. A release that names an operator asks
  // for the case *as its owner*, so the case must still be operator-held and still held by that
  // operator when this decision is taken under the lock. Ownership that went back to automation
  // between the console's snapshot and this read is not a handback to grant, and neither is a case
  // that moved to somebody else. The read-only preview names no actor: who may act on a case at
  // all is the caller's question, already answered before it asks.
  const operatorId = request.operatorId;
  if (operatorId !== undefined && (serviceCase.ownerKind !== 'operator' || serviceCase.ownerId !== operatorId)) {
    return refused('not_case_owner', 'the case is not owned by the operator releasing it, so it is not theirs to release');
  }

  // What the case already knows comes before what a fresh resume would need: while a message
  // may still be in the world, or a person still has to choose between answers, no amount of
  // current policy makes a resume safe.
  if (input.effects.outstanding > 0) {
    return refused('unresolved_effect', 'the case still holds a message that may have been sent; reconcile it before resuming');
  }
  if (input.effects.conflictingEvidence) {
    return refused('evidence_conflict', 'the merchant returned conflicting answers, so a person decides which one stands');
  }
  if (input.effects.unsupportedEvidence) {
    return refused('unsupported_reply', 'the merchant reply is outside the allowed answers and nobody has read it');
  }
  if (input.quarantinedFacts) {
    return refused(
      'quarantine_unresolved',
      'a reply for this case failed its correlation or ownership checks and nobody has read it',
    );
  }

  // A resume re-opens work that waits for the merchant's reply, so the inquiry must hold a
  // delivery that happened. A refusal or a proved absence settled the other way: nothing left the
  // building, so resuming would wait for a reply to a message that was never sent — or present a
  // key the provider already refused. Those cases can be handed back; they cannot be resumed.
  const delivery = input.delivery;
  if (delivery === null || delivery.state !== 'accepted' || delivery.acknowledgedAt === undefined) {
    return refused(
      'send_not_delivered',
      'this inquiry has no acknowledged delivery, so a resumed run would have no reply to wait for',
    );
  }

  if (consent === null) return refused('consent_not_active', 'no consent was recorded for this case');
  if (consent.status === 'revoked') return refused('consent_revoked', 'the customer revoked consent');
  if (consent.status === 'expired') return refused('consent_expired', 'the consent expired');
  if (consent.status === 'declined') return refused('consent_not_active', 'the customer declined the proposal');
  if (consent.status !== 'active') {
    return refused('consent_not_active', `the consent is ${consent.status}, not an active grant`);
  }
  if (outreachConsentDigest(consent.terms) !== consent.consentDigest) {
    return refused('digest_mismatch', 'the stored terms no longer match the approved digest');
  }
  if (consent.terms.subject !== OUTREACH_MESSAGE_SUBJECT) {
    return refused('digest_mismatch', 'the approved subject is not the fixed subject');
  }
  if (consent.grantedBy === undefined || consent.grantedBy.kind !== 'customer') {
    return refused('authority_missing', 'the grant names no consenting customer');
  }
  if (consent.sessionBinding === undefined || consent.verificationId === undefined) {
    return refused('authority_missing', 'the grant is not bound to a session and a verification');
  }
  if (input.authority.kind !== 'verified') return refused('authority_missing', input.authority.reason);

  if (isExpired(consent.terms.expiresAt, now)) {
    return refused('consent_expired', `the consent expired at ${consent.terms.expiresAt}`);
  }
  if (isExpired(run.deadline, now)) return refused('deadline_passed', `the run deadline passed at ${run.deadline}`);
  if (serviceCase.verificationStatus !== 'succeeded' || isExpired(serviceCase.verificationExpiresAt, now)) {
    return refused('authority_missing', 'the case verification is not current');
  }

  if (!input.policy.enabled) {
    return refused('policy_changed', 'the feature flag is off, so nothing may resume');
  }
  if (input.policy.outcome !== 'allow' || input.policy.policyVersion !== consent.terms.policyVersion) {
    return refused('policy_changed', `the outreach policy is ${input.policy.outcome} at ${input.policy.policyVersion}`);
  }

  if (input.currentDirectoryVersion === null || input.currentDirectoryVersion !== consent.terms.directoryVersion) {
    return refused('directory_changed', 'the approved directory release is not the one in force');
  }
  if (input.directoryEntry === null) {
    return refused('directory_changed', 'the merchant is not in the approved directory release');
  }
  if (
    input.directoryEntry.merchantRef !== consent.terms.merchantRef ||
    input.directoryEntry.destinationRef !== consent.terms.destinationRef ||
    input.directoryEntry.merchantPrincipalRef !== consent.terms.merchantPrincipalRef
  ) {
    return refused('directory_changed', 'the directory entry no longer describes the approved recipient');
  }
  // The entry is the one the frozen terms named, in the release they named, and it is still a
  // sandbox-verified merchant. A resume that skipped either would re-open work over a recipient
  // the customer never approved.
  if (
    input.directoryEntry.directoryId !== consent.terms.directoryId ||
    input.directoryEntry.directoryVersion !== consent.terms.directoryVersion
  ) {
    return refused('directory_changed', 'the directory entry is from another release than the approved terms');
  }
  if (input.directoryEntry.verification !== 'sandbox_verified') {
    return refused('directory_changed', 'the directory entry is not a sandbox-verified merchant');
  }
  if (input.destinationDigest !== consent.terms.destinationDigest) {
    return refused('directory_changed', 'the destination the reference resolves to is no longer the approved one');
  }

  // The send a resume waits on has to be *this* approval's send: the same grant, the same approved
  // terms and the same merchant. An intent on the run that belongs to another grant or names
  // another recipient sent something else, so it is no reply for this inquiry to wait for.
  if (
    delivery.grantId !== consent.grantId ||
    delivery.consentDigest !== consent.consentDigest ||
    delivery.merchantRef !== consent.terms.merchantRef ||
    delivery.directoryId !== consent.terms.directoryId ||
    delivery.directoryVersion !== consent.terms.directoryVersion
  ) {
    return refused(
      'send_not_delivered',
      'the delivery this inquiry holds is not the send this approval authorized, so there is no reply for a resumed run to wait for',
    );
  }

  if (input.reviewCause === null || !RESUME_REVIEW_CAUSES.includes(input.reviewCause)) {
    return refused(
      'review_not_resumable',
      'the review was not opened for a send outcome, so a settled receipt cannot release it',
    );
  }

  return { kind: 'allowed' };
}
