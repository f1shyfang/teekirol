import {
  ChallengePolicyError,
  challengeExpiry,
  effectiveChallengePolicy,
  resolveChallengePolicy,
  type ResolvedChallengePolicy,
} from '@teekirol/guardrails';
import {
  auditEventSchema,
  verificationSchema,
  WORKFLOW_RESOURCE_TYPE,
  type ActionKind,
  type AuthenticatedActor,
  type ChannelAddress,
  type ResourceType,
  type ServiceCase,
  type Verification,
  type Workflow,
} from '@teekirol/shared-types';

import {
  ACCESS_RECOVERY,
  checkVerificationBinding,
  evaluateScopedAccess,
  mintVerifiedActor,
  type AccessDecision,
  type AccessDenialReason,
  type AccessRequirement,
} from './authorization.js';
import { guardSecretFree } from './hygiene.js';
import type {
  AttemptOutcome,
  AttemptReservation,
  AttemptSlotRecord,
  AuditRepository,
  CaseChannelLink,
  CaseRepository,
  CaseResumeState,
  ChallengeLimitsReader,
  Clock,
  IdGenerator,
  ReservationBlockReason,
  ReserveAttemptResult,
  ResourceDirectoryPort,
  ResourceOwnership,
  VerificationProvider,
  VerificationFactor,
  VerificationRecord,
  VerificationRepository,
  VerificationView,
} from './ports.js';

/**
 * Verification start, result, expiry, resource authority and verified channel linking.
 *
 * The runtime is framework-free: it performs no I/O of its own and reads no process
 * environment, so a deployment cannot switch a check off. Every dependency is passed in by
 * the composition root (assignment J), including the provider adapter, which is why
 * provider selection is outside this module.
 *
 * Invariants enforced here:
 * - A verification is issued for one company, one case, one workflow and one exact
 *   resource id. Another case, another company or a sibling booking cannot use it.
 * - Attempt limits and expiry live in the repository, so they survive a restart and cannot
 *   be spent twice by two channels guessing at once.
 * - A shared contact is never a verification factor and is never linked to a case.
 * - Contact evidence authorises nothing: the subject is the resource's owner, proven by
 *   challenge.
 * - No public result, audit record or log line carries a response value.
 */

export interface CaseIdentityConfig {
  /** Attempts allowed per verification. Enforced against the persisted record. */
  readonly attemptLimit: number;
  readonly ttlSeconds: number;
  readonly level: Verification['level'];
  readonly factor: VerificationFactor;
}

export interface CaseIdentityDependencies {
  readonly cases: CaseRepository;
  readonly verifications: VerificationRepository;
  readonly resources: ResourceDirectoryPort;
  readonly audit: AuditRepository;
  readonly provider: VerificationProvider;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly config: CaseIdentityConfig;
  /**
   * The tenant's current challenge limits, read when a challenge is issued and again when an
   * answer is used. A published revision may tighten the attempt count and the lifetime; the
   * effective values are the smaller of these, the pilot configuration and the code ceiling.
   * A reader that is absent or fails leaves the pilot configuration in force, which is itself
   * bounded by the code ceiling, so no challenge can outlive or outspend the ceiling.
   */
  readonly challengeLimits?: ChallengeLimitsReader;
}

export interface StartVerificationCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly workflow: Workflow;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly actions: readonly ActionKind[];
  /** Where the request arrived. Only used to choose the conversation, never as evidence. */
  readonly presentedAddress: ChannelAddress;
  /** Claimed subject. Checked against the resource's owners; resolved when it is omitted. */
  readonly subjectActorId?: string;
  readonly correlationId: string;
}

export type StartDenialReason =
  | 'case_not_found'
  | 'workflow_mismatch'
  | 'resource_type_mismatch'
  | 'resource_not_found'
  | 'company_mismatch'
  | 'authority_missing'
  | 'subject_ambiguous'
  | 'no_account_owner'
  | 'no_registered_contact'
  | 'contact_evidence_only'
  | 'shared_contact'
  | 'provider_rejected'
  | 'provider_unavailable'
  | 'settings_unavailable'
  | 'invalid_scope';

export type StartVerificationOutcome =
  | { readonly kind: 'started'; readonly verification: VerificationView; readonly deliveryHint: string }
  | {
      readonly kind: 'denied';
      readonly reason: StartDenialReason;
      readonly detail: string;
      readonly recovery: string;
    };

export interface SubmitVerificationResultCommand {
  readonly companyId: string;
  readonly verificationId: string;
  /** The customer's answer. Passed to the provider once and never recorded. */
  readonly response: string;
  /** The conversation the answer arrived on; must be the one that started the challenge. */
  readonly presentedAddress: ChannelAddress;
  readonly correlationId: string;
  /**
   * The opaque reference this submission is identified by, when the caller has a stable one.
   *
   * It names one submission, not the conversation: a client that repeats the same reference on
   * a retry is retrying that submission, and two submissions that carry different references
   * are two submissions even when they arrive in the same tick. It is routing metadata only, so
   * an unusable value is ignored rather than refused, and a caller that omits it gets a fresh
   * reference for this attempt. It is never derived from, or compared with, the answer.
   */
  readonly submissionId?: string;
}

/**
 * A submission that reached a durable decision but has no verdict for the customer.
 *
 * `settings_unavailable` is a refusal to decide, not a fallback: when the tenant's published
 * limits cannot be read, no slot is taken and no answer is evaluated.
 */
export type SubmitRetryReason =
  | 'attempt_conflict'
  | 'provider_unavailable'
  | 'outcome_unknown'
  | 'settings_unavailable'
  | 'decision_unavailable';

export type SubmitDenialReason =
  | 'verification_not_found'
  | 'company_mismatch'
  | 'channel_mismatch'
  | 'verification_expired'
  | 'attempts_exhausted'
  | 'verification_not_pending'
  | 'authority_missing'
  | 'subject_mismatch'
  | 'case_not_found';

export type SubmitVerificationOutcome =
  | {
      readonly kind: 'verified';
      readonly actor: AuthenticatedActor;
      readonly verification: VerificationView;
      readonly channelLink: CaseChannelLink;
    }
  | {
      readonly kind: 'incorrect_response';
      readonly verification: VerificationView;
      readonly attemptsRemaining: number;
      readonly recovery: string;
    }
  | {
      readonly kind: 'denied';
      readonly reason: SubmitDenialReason;
      readonly detail: string;
      readonly recovery: string;
      readonly verification?: VerificationView;
    }
  | {
      readonly kind: 'retry';
      readonly reason: SubmitRetryReason;
      readonly detail: string;
      readonly recovery: string;
      readonly verification: VerificationView;
    };

export interface ResumeCaseCommand {
  readonly companyId: string;
  readonly caseId: string;
  /** The record the customer means, checked against the verification scope. */
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  /** The conversation asking to resume. */
  readonly presentedAddress: ChannelAddress;
  readonly verificationId?: string;
  readonly at?: string;
}

export type ResumeDenialReason = AccessDenialReason | 'case_not_found' | 'channel_not_bound';

export type ResumeOutcome =
  | {
      readonly kind: 'resumed';
      readonly subjectActorId: string;
      readonly caseState: CaseResumeState;
      readonly verification: VerificationView;
      readonly channelLink: CaseChannelLink;
    }
  | { readonly kind: 'verification_required'; readonly caseId: string; readonly detail: string; readonly recovery: string }
  | { readonly kind: 'denied'; readonly reason: ResumeDenialReason; readonly detail: string; readonly recovery: string };

export interface AuthorizedAccessCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly workflow: Workflow;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly permission: 'read' | 'write';
  readonly actor: AuthenticatedActor;
  readonly verificationId: string;
  readonly at?: string;
}

export type AuthorizedAccessResult = {
  readonly decision: AccessDecision;
  readonly recovery: string;
};

const START_RECOVERY: Readonly<Record<StartDenialReason, string>> = {
  case_not_found: ACCESS_RECOVERY.company_mismatch,
  workflow_mismatch: ACCESS_RECOVERY.workflow_mismatch,
  resource_type_mismatch: ACCESS_RECOVERY.resource_type_mismatch,
  resource_not_found: ACCESS_RECOVERY.company_mismatch,
  company_mismatch: ACCESS_RECOVERY.company_mismatch,
  authority_missing: ACCESS_RECOVERY.authority_missing,
  subject_ambiguous: 'This account has more than one person on it. Who am I speaking with?',
  no_account_owner: ACCESS_RECOVERY.authority_missing,
  no_registered_contact: ACCESS_RECOVERY.contact_evidence_only,
  contact_evidence_only: ACCESS_RECOVERY.contact_evidence_only,
  shared_contact: ACCESS_RECOVERY.shared_contact,
  provider_rejected: 'I could not send a code just now. I can put you through to a person.',
  provider_unavailable: 'The verification service is not responding. I can try again or put you through to a person.',
  settings_unavailable: 'I cannot confirm the verification rules right now. Nothing was sent; I can try again.',
  invalid_scope: 'I cannot verify you for that change. I can put you through to a person.',
};

const SUBMIT_RECOVERY: Readonly<Record<SubmitDenialReason, string>> = {
  verification_not_found: ACCESS_RECOVERY.verification_not_found,
  company_mismatch: ACCESS_RECOVERY.company_mismatch,
  channel_mismatch: 'That code was sent to a different conversation. I can send a new one here.',
  verification_expired: ACCESS_RECOVERY.verification_expired,
  attempts_exhausted: ACCESS_RECOVERY.attempts_exhausted,
  verification_not_pending: ACCESS_RECOVERY.verification_pending,
  authority_missing: ACCESS_RECOVERY.authority_missing,
  subject_mismatch: ACCESS_RECOVERY.subject_mismatch,
  case_not_found: ACCESS_RECOVERY.company_mismatch,
};

const RETRY_RECOVERY: Readonly<Record<SubmitRetryReason, string>> = {
  attempt_conflict: 'That answer arrived twice. I have counted it once; please try once more.',
  provider_unavailable: 'The verification service is not responding. I can try again.',
  outcome_unknown: 'I did not get an answer from the verification service. I can check again rather than send another code.',
  settings_unavailable: 'I cannot confirm the verification rules right now. Nothing was checked; I can try again.',
  decision_unavailable: 'I cannot confirm where that check stands right now. Nothing was decided; try that again in a moment.',
};

/** The typed reason a decided challenge's status selects when a submission can no longer use it. */
const TERMINAL_REFUSAL: Readonly<Record<Verification['status'], ReservationBlockReason>> = {
  locked: 'attempts_exhausted',
  expired: 'verification_expired',
  succeeded: 'verification_not_pending',
  failed: 'verification_not_pending',
  abandoned: 'verification_not_pending',
  pending: 'verification_not_pending',
};

/** The answer a recorded terminal refusal stands for, whichever status it was recorded against. */
const TERMINAL_DENIAL: Readonly<
  Record<ReservationBlockReason, { readonly reason: SubmitDenialReason; readonly detail: string }>
> = {
  attempts_exhausted: { reason: 'attempts_exhausted', detail: 'the verification is locked' },
  verification_expired: { reason: 'verification_expired', detail: 'the verification expired' },
  verification_not_pending: {
    reason: 'verification_not_pending',
    detail: 'the verification is no longer pending',
  },
  challenge_invalid: { reason: 'verification_not_pending', detail: 'the challenge cannot be answered' },
};

/**
 * A bounded, opaque submission reference.
 *
 * Only the shape is checked: the value selects which record a submission is, so a caller can
 * only ever point at its own submission, never at another tenant's, another challenge's or a
 * proof value.
 */
const OPAQUE_SUBMISSION_REF = /^[A-Za-z0-9._:-]{1,120}$/;

const RESUME_RECOVERY: Readonly<Record<ResumeDenialReason, string>> = {
  ...ACCESS_RECOVERY,
  case_not_found: ACCESS_RECOVERY.company_mismatch,
  channel_not_bound: 'I need to verify you on this conversation before I open the request.',
};

function sameAddress(left: ChannelAddress, right: ChannelAddress): boolean {
  return left.channel === right.channel && left.address === right.address;
}

/**
 * Whether the challenge this slot belongs to can no longer be answered at `at`.
 *
 * The earlier of the record's expiry and the expiry recorded with the slot wins, and the
 * expiry instant itself is already too late. The comparison is made against a freshly sampled
 * instant, never one carried over from before an await.
 */
function challengeEnded(
  verification: Verification,
  reservation: AttemptReservation,
  at: string,
): boolean {
  const recordExpiry = Date.parse(verification.expiresAt);
  const reservedExpiry = Date.parse(reservation.effectiveExpiresAt);
  const expiry = Math.min(
    Number.isFinite(recordExpiry) ? recordExpiry : reservedExpiry,
    Number.isFinite(reservedExpiry) ? reservedExpiry : recordExpiry,
  );
  const now = Date.parse(at);
  return !(now < expiry);
}

function toView(record: VerificationRecord): VerificationView {
  const { verification } = record;
  return {
    verificationId: verification.verificationId,
    caseId: verification.caseId ?? '',
    status: verification.status,
    level: verification.level,
    scope: verification.scope,
    attemptsUsed: verification.attempts.used,
    attemptsRemaining: Math.max(0, verification.attempts.limit - verification.attempts.used),
    startedAt: verification.startedAt,
    expiresAt: verification.expiresAt,
    ...(verification.completedAt === undefined ? {} : { completedAt: verification.completedAt }),
    ...(verification.failureReason === undefined ? {} : { failureReason: verification.failureReason }),
  };
}

function resumeState(serviceCase: ServiceCase): CaseResumeState {
  return {
    caseId: serviceCase.caseId,
    status: serviceCase.status,
    workflow: serviceCase.workflow,
    owner: serviceCase.owner,
    lastConfirmedStep: serviceCase.lastConfirmedStep,
    pendingActions: serviceCase.pendingActions,
  };
}

export class CaseIdentityService {
  private readonly challengePolicy: ReturnType<typeof resolveChallengePolicy>;

  constructor(private readonly deps: CaseIdentityDependencies) {
    this.challengePolicy = resolveChallengePolicy({
      attempts: deps.config.attemptLimit,
      lifetimeSeconds: deps.config.ttlSeconds,
    });
  }

  /**
   * The effective challenge limits for one company right now, or a refusal to decide.
   *
   * The smaller of the deployment bounds, the current tenant revision and the code ceiling wins
   * for both the attempt count and the lifetime. This is the issue-time read; the answer path
   * reads the same revision inside the transaction that spends the attempt, so a revision
   * published between issue and use applies to the use.
   *
   * A reader that is present and fails is a fault, not an absence: the challenge may have been
   * tightened and this call cannot know it, so the caller refuses instead of falling back to
   * the default. Only an absent reader — a deployment that configured no tenant source at all —
   * leaves the deployment's own bounds in force.
   */
  private async challengePolicyFor(
    companyId: string,
  ): Promise<{ readonly kind: 'resolved'; readonly policy: ResolvedChallengePolicy } | { readonly kind: 'unavailable' }> {
    const reader = this.deps.challengeLimits;
    if (reader === undefined) return { kind: 'resolved', policy: this.challengePolicy };
    let tenant: Awaited<ReturnType<ChallengeLimitsReader['read']>>;
    try {
      tenant = await reader.read(companyId);
    } catch {
      return { kind: 'unavailable' };
    }
    return { kind: 'resolved', policy: effectiveChallengePolicy(this.challengePolicy, tenant) };
  }

  /** Secret-free projection of a stored verification, for replies and traces. */
  async describeVerification(companyId: string, verificationId: string): Promise<VerificationView | null> {
    const record = await this.deps.verifications.find(companyId, verificationId);
    return record === null ? null : toView(record);
  }

  /**
   * Start the company-approved verification flow for one action on one resource.
   *
   * The challenge is delivered to a contact recorded against the resource's owner, never to
   * the address that presented the request. A shared contact is refused as a factor, and an
   * address that belongs to nobody in the company record is contact evidence rather than
   * identity.
   */
  async startVerification(command: StartVerificationCommand): Promise<StartVerificationOutcome> {
    const at = this.deps.clock.now();

    const serviceCase = await this.deps.cases.findById(command.companyId, command.caseId);
    if (serviceCase === null || serviceCase.companyId !== command.companyId) {
      return this.startDenied('case_not_found', 'no case for this company');
    }
    if (serviceCase.workflow !== command.workflow) {
      return this.startDenied('workflow_mismatch', 'the case was opened for another workflow');
    }
    if (WORKFLOW_RESOURCE_TYPE[command.workflow] !== command.resourceType) {
      return this.startDenied('resource_type_mismatch', 'the workflow does not act on this kind of record');
    }
    if (command.actions.length === 0) {
      return this.startDenied('invalid_scope', 'a verification must name at least one action');
    }

    const lookup = await this.deps.resources.describe({
      companyId: command.companyId,
      resourceType: command.resourceType,
      resourceId: command.resourceId,
    });
    if (lookup.kind === 'not_found') {
      return this.startDenied('resource_not_found', 'the record is not in this company');
    }
    const ownership = lookup.ownership;
    if (ownership.companyId !== command.companyId) {
      return this.startDenied('company_mismatch', 'the record belongs to another company');
    }

    const subject = this.resolveSubject(ownership, command.subjectActorId);
    if (subject.kind === 'denied') return this.startDenied('authority_missing', subject.detail);
    if (subject.kind === 'ambiguous') return this.startDenied('subject_ambiguous', subject.detail);
    if (subject.kind === 'none') return this.startDenied('no_account_owner', 'the record has no owner to verify');

    const delivery = this.chooseDeliveryAddress(ownership, command.presentedAddress);
    if (delivery === null) {
      return this.startDenied('no_registered_contact', 'the owner has no registered contact to deliver a challenge to');
    }
    const deliverySubjects = await this.deps.resources.subjectsForContact({
      companyId: command.companyId,
      channelAddress: delivery,
    });
    if (deliverySubjects.length > 1) {
      return this.startDenied('shared_contact', 'the delivery contact is shared by more than one subject');
    }
    if (!deliverySubjects.includes(subject.actorId)) {
      return this.startDenied('contact_evidence_only', 'the delivery contact is not recorded against this subject');
    }

    const verificationId = this.deps.ids.next('verification');
    // The challenge is issued under the limits in force now: a tightened tenant lifetime
    // shortens this challenge from the start, and a tightened attempt count caps it. Limits
    // that cannot be read refuse the issue before the provider is asked to deliver anything.
    const resolvedPolicy = await this.challengePolicyFor(command.companyId);
    if (resolvedPolicy.kind === 'unavailable') {
      return this.startDenied('settings_unavailable', 'the current challenge limits are not readable');
    }
    const challengePolicy = resolvedPolicy.policy;
    const expiresAt = challengeExpiry(at, challengePolicy);
    const verification = verificationSchema.parse({
      contractVersion: serviceCase.contractVersion,
      verificationId,
      companyId: command.companyId,
      caseId: command.caseId,
      subjectActorId: subject.actorId,
      workflow: command.workflow,
      scope: {
        resourceType: command.resourceType,
        resourceId: command.resourceId,
        actions: command.actions,
      },
      level: this.deps.config.level,
      status: 'pending',
      attempts: { used: 0, limit: challengePolicy.attempts },
      startedAt: at,
      expiresAt,
      secretsRecorded: false,
    });

    const started = await this.deps.provider.startChallenge(
      {
        companyId: command.companyId,
        caseId: command.caseId,
        verificationId,
        subjectActorId: subject.actorId,
        workflow: command.workflow,
        level: verification.level,
        factor: this.deps.config.factor,
        scope: verification.scope,
        deliveryAddress: delivery,
        expiresAt,
      },
      {
        companyId: command.companyId,
        caseId: command.caseId,
        verificationId,
        correlationId: command.correlationId,
      },
    );
    if (started.status !== 'started') {
      // The provider result is untrusted input. Only the typed status selects a fixed refusal;
      // no code, message or handle from the adapter is carried into the outcome.
      return started.status === 'unavailable'
        ? this.startDenied('provider_unavailable', 'the provider is not available')
        : this.startDenied('provider_rejected', 'the provider refused the challenge');
    }

    const record = await this.deps.verifications.insert({
      verification,
      channelAddress: command.presentedAddress,
      challengeHandle: started.challengeHandle,
      connectorId: this.deps.provider.connectorId,
    });

    return guardSecretFree(
      { kind: 'started' as const, verification: toView(record), deliveryHint: started.deliveryHint },
      'startVerification',
    );
  }

  /**
   * Accept the customer's answer for a verification that is still pending.
   *
   * The slot is counted and numbered before the provider is asked anything. That ordering is
   * the whole point: this method is the only path to a proof check, so a direct caller of the
   * runtime gets the same durable budget as the web gateway, two answers arriving together
   * cannot make more provider calls than the challenge allows, and a crash between the call
   * and its result leaves the slot spent rather than free. The reservation is then consumed
   * with the typed result — matched, mismatched, or `unknown` for an unavailable, timed-out or
   * thrown provider call — and a result that returns after the challenge expired or reached a
   * terminal state is linked to its reservation without reviving the verification.
   *
   * A submission is named by the opaque reference the caller supplied, and that reference is what
   * the slot is recorded against: a repeat of the same submission is answered from the slot it
   * already holds — a recorded mismatch stays that mismatch, a slot that is still waiting or
   * ended without a verdict is a bounded retry — so a repeat never takes a second slot, appends a
   * second decision or reaches the provider again.
   *
   * On a match the subject becomes an authenticated actor scoped to exactly the verified
   * resource, the case's confirmed step keeps its place unless the case is newly opened, and
   * the conversation's channel is linked through this verification — unless the channel is a
   * shared contact, in which case the verification still succeeds but the link is withheld.
   */
  async submitVerificationResult(
    command: SubmitVerificationResultCommand,
  ): Promise<SubmitVerificationOutcome> {
    const record = await this.deps.verifications.find(command.companyId, command.verificationId);
    if (record === null) {
      return this.submitDenied('verification_not_found', 'no verification for this company');
    }
    const { verification } = record;
    if (verification.companyId !== command.companyId) {
      return this.submitDenied('company_mismatch', 'the verification belongs to another company', toView(record));
    }
    if (!sameAddress(record.channelAddress, command.presentedAddress)) {
      return this.submitDenied(
        'channel_mismatch',
        'the answer arrived on a channel that did not start this challenge',
        toView(record),
      );
    }
    // A decided challenge is reported as it stands: no slot is taken and the provider is not
    // asked again. The submission's own slot is read first, so a repeat of a submission that
    // already took one is answered from it; only a submission with no slot of its own is
    // refused on the record here, scoped to this tenant, this challenge and this submission, and
    // an equal retry reads that disposition rather than deciding it again. Every later branch
    // below has already reserved a slot.
    if (verification.status !== 'pending') {
      return this.terminalDenial(command, record);
    }

    // Signed and legacy challenge constraints, the current tenant limits and the spent slot are
    // applied inside one transaction in the store. Nothing has been sent at this point. The
    // instant is sampled here rather than reused from the read above, so the expiry comparison
    // uses the clock the slot is actually taken under. The submission's own opaque reference
    // travels with the reservation, so the same submission presented again finds the slot it
    // already holds instead of taking another one.
    const submissionId = this.explicitSubmissionRef(command);
    const reserved = await this.deps.verifications.reserveAttempt({
      companyId: command.companyId,
      verificationId: verification.verificationId,
      attemptedAt: this.deps.clock.now(),
      expectedAttemptsUsed: verification.attempts.used,
      policy: {
        attempts: this.deps.config.attemptLimit,
        lifetimeSeconds: this.deps.config.ttlSeconds,
      },
      ...(submissionId === undefined ? {} : { submissionId }),
    });
    if (reserved.kind === 'not_found') {
      return this.submitDenied('verification_not_found', 'the verification disappeared');
    }
    if (reserved.kind === 'replayed') {
      return this.replayedAttempt(reserved);
    }
    if (reserved.kind === 'settings_unavailable') {
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: 'settings_unavailable' as const,
          detail: 'the current challenge limits are not readable',
          recovery: RETRY_RECOVERY.settings_unavailable,
          verification: toView(record),
        },
        'submitVerificationResult.settingsUnavailable',
      );
    }
    if (reserved.kind === 'attempt_conflict') return this.attemptConflict(reserved.record);
    if (reserved.kind === 'blocked') {
      return this.blockedReservation(reserved.reason, reserved.record, this.deps.clock.now());
    }
    const reservation = reserved.reservation;

    // Authority over exactly this resource is confirmed before the proof is used: a subject who
    // no longer holds the record cannot be granted by matching, and the provider is not asked
    // for a proof that could never be honoured.
    const serviceCase = await this.deps.cases.findById(command.companyId, verification.caseId ?? '');
    if (serviceCase === null || serviceCase.companyId !== command.companyId) {
      await this.settleAsUnknown(command.companyId, reservation, this.deps.clock.now());
      return this.submitDenied('case_not_found', 'the case is not available in this company', toView(reserved.record));
    }
    const ownershipDenial = await this.authorizeOwnership(command.companyId, verification);
    if (ownershipDenial !== null) {
      // Closing the challenge also records the reserved slot as unknown: this call has no
      // verdict to apply, and a slot is never left waiting behind a failed verification.
      const failed = await this.deps.verifications.transition({
        companyId: command.companyId,
        verificationId: verification.verificationId,
        expectedStatus: 'pending',
        status: 'failed',
        at: this.deps.clock.now(),
        failureReason: 'subject_mismatch',
      });
      const current = failed.kind === 'not_found' ? reserved.record : failed.record;
      return this.submitDenied(
        ownershipDenial === 'company_mismatch' ? 'company_mismatch' : 'authority_missing',
        ownershipDenial === 'company_mismatch'
          ? 'the record belongs to another company'
          : 'the subject does not hold authority over exactly this record',
        toView(current),
      );
    }

    // The reservation was taken before these asynchronous checks. Time moved while they ran, so
    // the expiry is re-read from the clock this provider call is about to start under: a slot
    // that can no longer be applied is not sent anywhere.
    const checkedAt = this.deps.clock.now();
    if (challengeEnded(verification, reservation, checkedAt)) {
      await this.settleAsUnknown(command.companyId, reservation, checkedAt);
      return this.blockedReservation('verification_expired', reserved.record, checkedAt);
    }

    const outcome = await this.checkProof(command, record, checkedAt);

    // A record reassigned while the provider was checking is not this subject's to change, so
    // the late verdict is never applied and the slot settles conservatively.
    const reassigned = await this.authorizeOwnership(command.companyId, verification);
    // The verdict is applied against the instant it is known *after* that awaited ownership
    // reread, never one sampled before it: a check that waited across the deadline cannot verify.
    // The store fences the grant again at its own trusted instant under its row locks.
    const completedAt = this.deps.clock.now();
    if (reassigned !== null) {
      const failed = await this.deps.verifications.transition({
        companyId: command.companyId,
        verificationId: verification.verificationId,
        expectedStatus: 'pending',
        status: 'failed',
        at: completedAt,
        failureReason: 'subject_mismatch',
      });
      const current = failed.kind === 'not_found' ? reserved.record : failed.record;
      return this.submitDenied(
        reassigned === 'company_mismatch' ? 'company_mismatch' : 'authority_missing',
        reassigned === 'company_mismatch'
          ? 'the record belongs to another company'
          : 'the subject no longer holds authority over exactly this record',
        toView(current),
      );
    }

    // The submission the caller named, if any: the store only attributes a match to it, and a
    // mismatch or an unknown result leaves it unrecorded. It is the same reference this call
    // reserved the slot under, so the success and the slot name one submission.
    const completed = await this.deps.verifications.completeAttempt({
      companyId: command.companyId,
      verificationId: verification.verificationId,
      reservation,
      outcome: outcome.kind,
      completedAt,
      policy: {
        attempts: this.deps.config.attemptLimit,
        lifetimeSeconds: this.deps.config.ttlSeconds,
      },
      ...(submissionId === undefined ? {} : { submissionId }),
    });
    if (completed.kind === 'not_found') {
      return this.submitDenied('verification_not_found', 'the verification disappeared');
    }
    if (completed.kind === 'stale_reservation') return this.attemptConflict(completed.record);
    if (completed.kind === 'settings_unavailable') {
      // The limits in force could not be read, so the deadline the result could be applied
      // against is unknown. The slot is spent as an unknown result and the customer may retry;
      // nothing is granted.
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: 'settings_unavailable' as const,
          detail: 'the current challenge limits are not readable',
          recovery: RETRY_RECOVERY.settings_unavailable,
          verification: toView(completed.record),
        },
        'submitVerificationResult.completeSettingsUnavailable',
      );
    }
    if (completed.kind === 'superseded') {
      return this.supersededDenial(completed.reason, completed.record, completedAt);
    }

    if (outcome.kind === 'unknown') {
      // The slot is spent and the verification is untouched: the platform has no verdict, so it
      // neither grants nor rejects.
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: outcome.reason,
          detail: outcome.detail,
          recovery: RETRY_RECOVERY[outcome.reason],
          verification: toView(completed.record),
        },
        'submitVerificationResult.unknown',
      );
    }

    if (outcome.kind === 'mismatched') {
      return this.incorrectResponse(
        toView(completed.record),
        Math.max(0, reservation.effectiveLimit - completed.record.verification.attempts.used),
      );
    }

    const verified = completed.record.verification;
    if (verified.status !== 'succeeded') {
      return this.submitDenied(
        'verification_not_pending',
        'the verification is not available for this result',
        toView(completed.record),
      );
    }
    // The actor is minted at the instant the grant actually landed, which is the store's own
    // fenced instant when it applied the result, not the caller's earlier sample.
    const grantedAt = verified.completedAt ?? completedAt;
    const actor = mintVerifiedActor({ verification: verified, authenticatedAt: grantedAt });
    const channelLink = await this.linkVerifiedChannel({
      companyId: command.companyId,
      serviceCase,
      verificationId: verified.verificationId,
      channelAddress: command.presentedAddress,
      at: grantedAt,
    });

    await this.deps.audit.append(
      auditEventSchema.parse({
        contractVersion: verified.contractVersion,
        eventId: this.deps.ids.next('audit'),
        companyId: command.companyId,
        caseId: serviceCase.caseId,
        occurredAt: grantedAt,
        kind: 'identity_verified',
        actorId: verified.subjectActorId,
        details: {
          verificationId: verified.verificationId,
          level: verified.level,
          factor: this.deps.config.factor,
          resourceType: verified.scope.resourceType,
          resourceId: verified.scope.resourceId,
          actions: verified.scope.actions,
          expiresAt: verified.expiresAt,
          attemptsUsed: verified.attempts.used,
          channel: command.presentedAddress.channel,
          channelLink: channelLink.kind,
        },
      }),
    );

    return guardSecretFree(
      { kind: 'verified' as const, actor, verification: toView(completed.record), channelLink },
      'submitVerificationResult.verified',
    );
  }

  /**
   * Continue a case on the channel that is asking.
   *
   * Resuming needs a live verification for exactly this case, workflow, resource and
   * action, plus a conversation bound to it. A shared contact is refused outright, and a
   * case id with no live verification yields `verification_required` with no case contents,
   * so contact details alone disclose nothing.
   */
  async resumeCase(command: ResumeCaseCommand): Promise<ResumeOutcome> {
    const at = command.at ?? this.deps.clock.now();

    const shared = await this.deps.resources.subjectsForContact({
      companyId: command.companyId,
      channelAddress: command.presentedAddress,
    });
    if (shared.length > 1) {
      return this.resumeDenied(
        'shared_contact',
        'the presented address is registered to more than one subject',
      );
    }

    const serviceCase = await this.deps.cases.findById(command.companyId, command.caseId);
    if (serviceCase === null || serviceCase.companyId !== command.companyId) {
      return this.resumeDenied('case_not_found', 'no case for this company');
    }

    if (command.verificationId === undefined) {
      return this.resumeNeedsVerification(serviceCase.caseId, 'no verification id was presented with the request');
    }
    const record = await this.deps.verifications.find(command.companyId, command.verificationId);
    if (record === null) {
      return this.resumeNeedsVerification(
        serviceCase.caseId,
        'the presented verification is not stored for this company',
      );
    }

    const requirement: AccessRequirement = {
      companyId: command.companyId,
      caseId: command.caseId,
      workflow: serviceCase.workflow,
      resourceType: command.resourceType,
      resourceId: command.resourceId,
      action: command.action,
    };
    const binding = evaluateScopedResumeBinding(record.verification, requirement, at);
    if (binding !== null) return binding;

    const boundToChannel =
      sameAddress(record.channelAddress, command.presentedAddress) ||
      serviceCase.linkedChannels.some(
        (link) =>
          link.verificationId === record.verification.verificationId &&
          sameAddress(link.channelAddress, command.presentedAddress),
      );
    if (!boundToChannel) {
      return this.resumeNeedsVerification(
        serviceCase.caseId,
        'this conversation is not bound to the presented verification',
      );
    }

    const ownershipDenial = await this.authorizeOwnership(command.companyId, record.verification);
    if (ownershipDenial !== null) {
      return this.resumeDenied(
        ownershipDenial,
        ownershipDenial === 'authority_missing'
          ? 'the subject does not hold authority over exactly this record'
          : 'the record is not available in this company',
      );
    }

    const channelLink = await this.linkVerifiedChannel({
      companyId: command.companyId,
      serviceCase,
      verificationId: record.verification.verificationId,
      channelAddress: command.presentedAddress,
      at,
    });

    return guardSecretFree(
      {
        kind: 'resumed' as const,
        subjectActorId: record.verification.subjectActorId,
        caseState: resumeState({ ...serviceCase }),
        verification: toView(record),
        channelLink,
      },
      'resumeCase',
    );
  }

  /**
   * Authorise one read or write against the exact resource, for the policy and execution
   * owners to call immediately before disclosing detail or dispatching.
   */
  async authorizeResourceAccess(command: AuthorizedAccessCommand): Promise<AuthorizedAccessResult> {
    const at = command.at ?? this.deps.clock.now();
    const record = await this.deps.verifications.find(command.companyId, command.verificationId);
    const decision = evaluateScopedAccess({
      actor: command.actor,
      verification: record === null ? null : record.verification,
      requirement: {
        companyId: command.companyId,
        caseId: command.caseId,
        workflow: command.workflow,
        resourceType: command.resourceType,
        resourceId: command.resourceId,
        action: command.action,
      },
      permission: command.permission,
      at,
    });
    if (!decision.allowed) {
      return { decision, recovery: ACCESS_RECOVERY[decision.reason] };
    }
    if (record === null) {
      return {
        decision: {
          allowed: false,
          reason: 'verification_missing',
          detail: 'no scoped verification record is available',
        },
        recovery: ACCESS_RECOVERY.verification_missing,
      };
    }

    const ownershipDenial = await this.authorizeOwnership(command.companyId, record.verification);
    if (ownershipDenial !== null) {
      return {
        decision: {
          allowed: false,
          reason: ownershipDenial,
          detail:
            ownershipDenial === 'authority_missing'
              ? 'the subject does not hold authority over exactly this record'
              : 'the record is not available in this company',
        },
        recovery: ACCESS_RECOVERY[ownershipDenial],
      };
    }
    return { decision: { allowed: true }, recovery: '' };
  }

  /**
   * Move every pending verification that has reached its expiry instant to `expired`.
   * Idempotent: a record already transitioned by another worker is counted once.
   */
  async expireDueVerifications(
    companyId: string,
    at: string = this.deps.clock.now(),
  ): Promise<{ readonly checked: number; readonly expired: number }> {
    const due = await this.deps.verifications.listDueForExpiry(companyId, at);
    let expired = 0;
    for (const record of due) {
      const transition = await this.deps.verifications.transition({
        companyId,
        verificationId: record.verification.verificationId,
        expectedStatus: 'pending',
        status: 'expired',
        at,
        failureReason: 'expired',
      });
      if (transition.kind === 'transitioned') expired += 1;
    }
    return { checked: due.length, expired };
  }

  /**
   * Ask the provider once for this reserved slot.
   *
   * Exactly one call is made per reservation. An unavailable adapter, a silent timeout and a
   * thrown call are all the same answer — the platform has no verdict — and the reservation is
   * completed as `unknown` so the slot stays spent and nothing is granted. Only typed provider
   * codes are carried: a provider message or exception text could hold the answer.
   */
  private async checkProof(
    command: SubmitVerificationResultCommand,
    record: VerificationRecord,
    attemptedAt: string,
  ): Promise<
    | { readonly kind: 'matched' }
    | { readonly kind: 'mismatched' }
    | {
        readonly kind: 'unknown';
        readonly reason: 'provider_unavailable' | 'outcome_unknown';
        readonly detail: string;
      }
  > {
    const { verification } = record;
    try {
      const checked = await this.deps.provider.checkChallenge(
        {
          companyId: command.companyId,
          caseId: verification.caseId ?? '',
          verificationId: verification.verificationId,
          challengeHandle: record.challengeHandle,
          response: command.response,
          attemptedAt,
        },
        {
          companyId: command.companyId,
          caseId: verification.caseId ?? '',
          verificationId: verification.verificationId,
          correlationId: command.correlationId,
        },
      );
      switch (checked.status) {
        case 'matched':
          return { kind: 'matched' };
        case 'mismatched':
          return { kind: 'mismatched' };
        case 'unavailable':
          return { kind: 'unknown', reason: 'provider_unavailable', detail: 'the provider is not available' };
        case 'unknown':
          return { kind: 'unknown', reason: 'outcome_unknown', detail: 'the provider did not report an outcome' };
        default:
          // The response is untrusted: a status this build does not know gets the same
          // fixed text as a lost answer, never an echoed field.
          return { kind: 'unknown', reason: 'outcome_unknown', detail: 'the provider reported an unknown answer' };
      }
    } catch {
      return { kind: 'unknown', reason: 'outcome_unknown', detail: 'the provider call did not return an outcome' };
    }
  }

  /** Consume a reservation that produced no verdict, so the slot is spent and unambiguous. */
  private async settleAsUnknown(
    companyId: string,
    reservation: AttemptReservation,
    at: string,
  ): Promise<void> {
    await this.deps.verifications.completeAttempt({
      companyId,
      verificationId: reservation.verificationId,
      reservation,
      outcome: 'unknown',
      completedAt: at,
      policy: {
        attempts: this.deps.config.attemptLimit,
        lifetimeSeconds: this.deps.config.ttlSeconds,
      },
    });
  }

  private attemptConflict(record: VerificationRecord): SubmitVerificationOutcome {
    return guardSecretFree(
      {
        kind: 'retry' as const,
        reason: 'attempt_conflict' as const,
        detail: 'another attempt consumed this attempt slot',
        recovery: RETRY_RECOVERY.attempt_conflict,
        verification: toView(record),
      },
      'submitVerificationResult.attemptConflict',
    );
  }

  /**
   * Refuse a submission to a challenge that can no longer take an answer, on the record.
   *
   * The tenant and the challenge address have already been resolved above, so this is a scoped
   * decision and it is recorded before it is reported. The submission's own slot is read first, and
   * every recorded state is answered from it rather than decided again: a mismatch stays the
   * refusal it was — at lockout too — a slot still waiting or one that ended without a verdict is a
   * bounded retry, and a match is the decided challenge itself. None of those append a disposition,
   * take a slot or reach the provider. Only a submission with no slot of its own is refused here,
   * and its evidence is proof-free: the typed reason the status selects, the count the challenge
   * spent, and the submission's own opaque reference scoped to this tenant and this challenge. A
   * retry that carries the same reference reads the disposition already on record and appends
   * nothing, so it neither spends a slot that was issued before nor turns a second clock reading
   * into a second decision, while a distinct submission in the same tick is its own record. The
   * provider is never asked: there is no slot and no handle to check.
   */
  private async terminalDenial(
    command: SubmitVerificationResultCommand,
    record: VerificationRecord,
  ): Promise<SubmitVerificationOutcome> {
    const view = toView(record);
    // The durable answer first: a submission that already took a slot on this challenge has its
    // outcome on the record, and a repeat of it is that submission rather than a new decision. No
    // branch below appends a disposition for such a repeat: a recorded mismatch is the refusal it
    // already was — with nothing left to spend — a slot still waiting, or one that ended without a
    // verdict, is a bounded retry, and a recorded success is reported as the decided challenge it
    // is, so the gateway's own exact success resume stays the only path that finishes that turn.
    let slot: AttemptSlotRecord | null;
    try {
      slot = await this.recordedAttemptOutcome(command, record);
    } catch {
      // The record cannot be read, so it is unknown whether this submission already has a slot.
      // Deciding it now could append a second disposition for one submission, so the customer is
      // asked to retry instead of being told an outcome the platform cannot show.
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: 'decision_unavailable' as const,
          detail: 'the submission record could not be read',
          recovery: RETRY_RECOVERY.decision_unavailable,
          verification: view,
        },
        'submitVerificationResult.refusalUnreadable',
      );
    }
    if (slot !== null) {
      if (slot.outcome === 'mismatched') {
        // The challenge is closed, so this submission has no attempt left to spend on it.
        return this.incorrectResponse(view, 0);
      }
      if (slot.outcome === 'matched') {
        return this.matchedReplayDenial(record, view);
      }
      return this.slotRetry(slot.outcome, view, 'submitVerificationResult.terminalSlotRetry');
    }

    // One clock reading decides both what is recorded and when. A challenge that succeeded but
    // is read at or after its stored expiry is refused as expired, so a new terminal proof keeps
    // the outcome the gateway composes after routing reaches this decision.
    const at = this.deps.clock.now();
    const refusal =
      record.verification.status === 'succeeded' && Date.parse(at) >= Date.parse(record.verification.expiresAt)
        ? 'verification_expired'
        : TERMINAL_REFUSAL[record.verification.status];
    const recorded = await this.deps.verifications.recordTerminalSubmission({
      companyId: command.companyId,
      verificationId: record.verification.verificationId,
      submissionId: this.submissionRef(command),
      reason: refusal,
      at,
    });
    if (recorded.kind === 'not_found') {
      return this.submitDenied('verification_not_found', 'the verification disappeared', view);
    }
    if (recorded.kind === 'unavailable') {
      // Nothing was recorded, so nothing is reported as decided: the customer is asked to
      // retry instead of being told an outcome the platform cannot show.
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: 'decision_unavailable' as const,
          detail: 'the terminal submission refusal could not be recorded',
          recovery: RETRY_RECOVERY.decision_unavailable,
          verification: view,
        },
        'submitVerificationResult.refusalUnavailable',
      );
    }
    // The disposition on record decides the answer, which is what makes a retry stable even if
    // the challenge has moved on since: the submission was refused once, for one reason.
    const denial = TERMINAL_DENIAL[recorded.reason];
    return this.submitDenied(denial.reason, denial.detail, view);
  }

  /**
   * The refusal a wrong answer gets, whether it was just decided or is already on the record.
   *
   * The remaining attempts are supplied by the caller: the budget the save leaves on the slot it
   * just spent, the budget the pure judgement reports under the policy in force now for a replay,
   * or none at all when the challenge it belonged to is closed. A repeat therefore reports what
   * that submission actually has and never opens a new one.
   */
  private incorrectResponse(view: VerificationView, remaining: number): SubmitVerificationOutcome {
    return guardSecretFree(
      {
        kind: 'incorrect_response' as const,
        verification: view,
        attemptsRemaining: remaining,
        recovery:
          remaining === 0
            ? ACCESS_RECOVERY.attempts_exhausted
            : `That code did not match. You have ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} left.`,
      },
      'submitVerificationResult.incorrectResponse',
    );
  }

  /**
   * The bounded retry a slot that has no verdict is answered with.
   *
   * A slot still waiting on the provider and one that ended without a verdict are different states
   * and are answered differently — the first is a submission that is still in flight, the second
   * one this challenge will never decide — but neither appends a disposition, takes another slot or
   * reaches the provider.
   */
  private slotRetry(
    outcome: 'pending' | 'unknown',
    view: VerificationView,
    context: string,
  ): SubmitVerificationOutcome {
    const reason = outcome === 'pending' ? ('attempt_conflict' as const) : ('outcome_unknown' as const);
    return guardSecretFree(
      {
        kind: 'retry' as const,
        reason,
        detail:
          outcome === 'pending'
            ? 'this submission still has an answer in flight'
            : 'this submission ended without a verdict',
        recovery: RETRY_RECOVERY[reason],
        verification: view,
      },
      context,
    );
  }

  /**
   * Answer a repeat of a submission this challenge already gave a slot to.
   *
   * Nothing was reserved, nothing was decided and the provider was not asked: the store answered
   * from the slot the submission already holds. A recorded mismatch is the same typed refusal the
   * first answer got, with the budget the policy in force now leaves, a recorded success is the
   * decided challenge the terminal contract already describes, and a slot that is still waiting or
   * ended without a verdict is a bounded retry rather than a second slot. A fresh reference is
   * unaffected: it takes the next slot while the challenge still has budget, so a submission whose
   * own slot settled without a verdict never pins the customer to it.
   */
  private replayedAttempt(
    replay: Extract<ReserveAttemptResult, { readonly kind: 'replayed' }>,
  ): SubmitVerificationOutcome {
    const view = toView(replay.record);
    if (replay.outcome === 'mismatched') {
      return this.incorrectResponse(view, replay.attemptsRemaining);
    }
    if (replay.outcome === 'matched') {
      // A second terminal success is impossible: the grant exists once and is reported by the
      // success replay that reads it.
      return this.matchedReplayDenial(replay.record, view);
    }
    return this.slotRetry(replay.outcome, view, 'submitVerificationResult.replayedAttempt');
  }

  /**
   * The answer a replayed match gets, appended nowhere.
   *
   * The slot already holds this submission's verdict, so nothing is recorded here. A challenge
   * read at or after its stored expiry keeps the `verification_expired` refusal a fresh terminal
   * proof would get, so a replay after the deadline never reports a grant the challenge can no
   * longer give; anything else is the decided challenge the terminal contract describes.
   */
  private matchedReplayDenial(
    record: VerificationRecord,
    view: VerificationView,
  ): SubmitVerificationOutcome {
    const { verification } = record;
    const at = this.deps.clock.now();
    if (verification.status === 'succeeded' && Date.parse(at) >= Date.parse(verification.expiresAt)) {
      const denial = TERMINAL_DENIAL.verification_expired;
      return this.submitDenied(denial.reason, denial.detail, view);
    }
    return this.recordedTerminalDenial(verification.status, view);
  }

  /**
   * The slot this exact submission already holds, or `null` when it holds none.
   *
   * The read is a durable lookup scoped to the tenant, the challenge and the reference the server
   * accepted — never the offered answer — so a repeat of a submission is recognised in every
   * process and after a restart. A caller that named no reference names no submission here, and a
   * read that fails is left to the caller: it must not be mistaken for "this submission has no
   * slot", because deciding it then could append a second disposition for one submission.
   */
  private async recordedAttemptOutcome(
    command: SubmitVerificationResultCommand,
    record: VerificationRecord,
  ): Promise<AttemptSlotRecord | null> {
    const submissionId = this.explicitSubmissionRef(command);
    if (submissionId === undefined) return null;
    return this.deps.verifications.attemptOutcomeForSubmission({
      companyId: command.companyId,
      verificationId: record.verification.verificationId,
      submissionId,
    });
  }

  /**
   * Report the refusal a reservation, or the settlement of one, already decided.
   *
   * These submissions reached a challenge that was already decided after their slot was taken,
   * so the reservation or its settlement is the record of this call and there is nothing left to
   * decide. Appending a terminal submission here would claim a second disposition for an attempt
   * that is already accounted for, so only the answer is named, from the status on record.
   */
  private recordedTerminalDenial(
    status: Verification['status'],
    view: VerificationView,
  ): SubmitVerificationOutcome {
    const denial = TERMINAL_DENIAL[TERMINAL_REFUSAL[status]];
    return this.submitDenied(denial.reason, denial.detail, view);
  }

  /**
   * The opaque reference this attempt is identified by.
   *
   * A bounded opaque value supplied by the caller is used as it stands, so a client that repeats
   * it on a retry is retrying the same submission. Anything else is ignored rather than refused
   * — it is routing metadata and confers nothing — and a caller that supplies none gets a fresh
   * reference for this attempt, which keeps two submissions in one tick distinguishable.
   */
  private submissionRef(command: SubmitVerificationResultCommand): string {
    return this.explicitSubmissionRef(command) ?? this.deps.ids.next('submission');
  }

  /**
   * The submission's own stable reference, when the caller supplied one.
   *
   * Only an explicit, well-shaped reference the client sent names a submission it can present
   * again. The generated fallback keeps two submissions in one tick distinguishable in the
   * ledger, but it names this call rather than a submission the caller chose, so a success is
   * never attributed to it: an absent or unusable value leaves the success unattributed instead
   * of marking it with a value no reader could ever present.
   */
  private explicitSubmissionRef(command: SubmitVerificationResultCommand): string | undefined {
    const supplied = command.submissionId;
    return supplied !== undefined && OPAQUE_SUBMISSION_REF.test(supplied) ? supplied : undefined;
  }

  /**
   * Report the refusal the reservation reached, and make the stored state truthful when the
   * sweeper has not run yet: an expired or exhausted pending challenge is moved on before the
   * customer is told, so a view afterwards shows what actually happened.
   */
  private async blockedReservation(
    reason: ReservationBlockReason,
    record: VerificationRecord,
    at: string,
  ): Promise<SubmitVerificationOutcome> {
    const { verification } = record;
    if (reason === 'verification_expired') {
      const transition = await this.deps.verifications.transition({
        companyId: verification.companyId,
        verificationId: verification.verificationId,
        expectedStatus: 'pending',
        status: 'expired',
        at,
        failureReason: 'expired',
      });
      const current = transition.kind === 'not_found' ? record : transition.record;
      return this.submitDenied('verification_expired', 'the verification is expired at this moment', toView(current));
    }
    if (reason === 'attempts_exhausted') {
      // A lock retires the challenge for good. It is refused while a slot this challenge gave
      // out is still waiting for its result: that answer may still succeed, and reaching the
      // reserved count alone is not evidence that it failed.
      const transition = await this.deps.verifications.transition({
        companyId: verification.companyId,
        verificationId: verification.verificationId,
        expectedStatus: 'pending',
        status: 'locked',
        at,
        failureReason: 'attempts_exhausted',
        requireNoPendingReservations: true,
      });
      const current = transition.kind === 'not_found' ? record : transition.record;
      return this.submitDenied('attempts_exhausted', 'the verification has no attempts left', toView(current));
    }
    if (reason === 'verification_not_pending') {
      return this.recordedTerminalDenial(verification.status, toView(record));
    }
    return this.submitDenied('verification_not_pending', 'the stored challenge cannot be used', toView(record));
  }

  /** The result is linked to its slot, but the challenge it belonged to had already moved on. */
  private supersededDenial(
    reason: 'verification_expired' | 'verification_not_pending',
    record: VerificationRecord,
    at: string,
  ): Promise<SubmitVerificationOutcome> | SubmitVerificationOutcome {
    if (reason === 'verification_expired') {
      return this.blockedReservation('verification_expired', record, at);
    }
    return this.recordedTerminalDenial(record.verification.status, toView(record));
  }

  private resolveSubject(
    ownership: ResourceOwnership,
    claimed: string | undefined,
  ):
    | { readonly kind: 'resolved'; readonly actorId: string }
    | { readonly kind: 'ambiguous'; readonly detail: string }
    | { readonly kind: 'denied'; readonly detail: string }
    | { readonly kind: 'none' } {
    if (ownership.ownerActorIds.length === 0) return { kind: 'none' };
    if (claimed !== undefined) {
      return ownership.ownerActorIds.includes(claimed)
        ? { kind: 'resolved', actorId: claimed }
        : { kind: 'denied', detail: 'the claimed subject is not an owner of this record' };
    }
    if (ownership.ownerActorIds.length === 1) {
      return { kind: 'resolved', actorId: ownership.ownerActorIds[0] };
    }
    return { kind: 'ambiguous', detail: 'the record has more than one owner' };
  }

  private chooseDeliveryAddress(
    ownership: ResourceOwnership,
    presented: ChannelAddress,
  ): ChannelAddress | null {
    return (
      ownership.registeredContacts.find((contact) => contact.channel === presented.channel) ??
      ownership.registeredContacts[0] ??
      null
    );
  }

  /** Null when the record is in this company and the subject owns exactly it. */
  private async authorizeOwnership(
    companyId: string,
    verification: Verification,
  ): Promise<'authority_missing' | 'resource_mismatch' | 'company_mismatch' | null> {
    const lookup = await this.deps.resources.describe({
      companyId,
      resourceType: verification.scope.resourceType,
      resourceId: verification.scope.resourceId,
    });
    if (lookup.kind === 'not_found') return 'authority_missing';
    if (lookup.ownership.companyId !== companyId) return 'company_mismatch';
    if (!lookup.ownership.ownerActorIds.includes(verification.subjectActorId)) return 'authority_missing';
    return null;
  }

  private async linkVerifiedChannel(input: {
    readonly companyId: string;
    readonly serviceCase: ServiceCase;
    readonly verificationId: string;
    readonly channelAddress: ChannelAddress;
    readonly at: string;
  }): Promise<CaseChannelLink> {
    const subjects = await this.deps.resources.subjectsForContact({
      companyId: input.companyId,
      channelAddress: input.channelAddress,
    });
    if (subjects.length > 1) {
      return { kind: 'withheld', channelAddress: input.channelAddress, reason: 'shared_contact' };
    }
    const already = input.serviceCase.linkedChannels.some(
      (link) =>
        link.verificationId === input.verificationId && sameAddress(link.channelAddress, input.channelAddress),
    );
    if (already) return { kind: 'already_linked', channelAddress: input.channelAddress };

    await this.deps.cases.linkChannel({
      companyId: input.companyId,
      caseId: input.serviceCase.caseId,
      channelAddress: input.channelAddress,
      verificationId: input.verificationId,
      linkedAt: input.at,
    });
    return { kind: 'linked', channelAddress: input.channelAddress };
  }

  private startDenied(reason: StartDenialReason, detail: string): StartVerificationOutcome {
    return { kind: 'denied', reason, detail, recovery: START_RECOVERY[reason] };
  }

  private submitDenied(
    reason: SubmitDenialReason,
    detail: string,
    verification?: VerificationView,
  ): SubmitVerificationOutcome {
    return {
      kind: 'denied',
      reason,
      detail,
      recovery: SUBMIT_RECOVERY[reason],
      ...(verification === undefined ? {} : { verification }),
    };
  }

  private resumeDenied(reason: ResumeDenialReason, detail: string): ResumeOutcome {
    return { kind: 'denied', reason, detail, recovery: RESUME_RECOVERY[reason] };
  }

  private resumeNeedsVerification(caseId: string, detail: string): ResumeOutcome {
    return {
      kind: 'verification_required',
      caseId,
      detail,
      recovery: ACCESS_RECOVERY.verification_missing,
    };
  }
}

/**
 * Resume checks the verification binding without minting an actor for the caller: the
 * conversation has not established a subject yet, so only the verification's own scope,
 * liveness and status may decide.
 *
 * It is exported because it is the one expression of that rule: the Conversations attached read
 * decides a challenge's current bindability against the same company, case, workflow, resource,
 * action, status and live window, and a second, weaker copy of these checks is exactly how the two
 * surfaces would drift apart.
 */
export function evaluateScopedResumeBinding(
  verification: Verification,
  requirement: AccessRequirement,
  at: string,
): ResumeOutcome | null {
  const decision = checkVerificationBinding(verification, requirement, at);
  if (decision.allowed) return null;
  if (decision.reason === 'verification_pending') {
    return {
      kind: 'verification_required',
      caseId: requirement.caseId,
      detail: decision.detail,
      recovery: ACCESS_RECOVERY[decision.reason],
    };
  }
  return { kind: 'denied', reason: decision.reason, detail: decision.detail, recovery: ACCESS_RECOVERY[decision.reason] };
}

/** Build the runtime. Configuration is validated once, here, not read from the environment. */
export function createCaseIdentityService(deps: CaseIdentityDependencies): CaseIdentityService {
  try {
    resolveChallengePolicy({
      attempts: deps.config.attemptLimit,
      lifetimeSeconds: deps.config.ttlSeconds,
    });
  } catch (error) {
    if (error instanceof ChallengePolicyError) {
      throw new TypeError(`challenge policy is invalid: ${error.code}`);
    }
    throw error;
  }
  if (deps.provider.adapter === 'fixture') {
    // Fixture adapters are wired explicitly by tests and fixture runs. This is a reminder in
    // the type, not a runtime bypass: nothing turns a fixture into a live provider.
    void deps.provider;
  }
  return new CaseIdentityService(deps);
}
