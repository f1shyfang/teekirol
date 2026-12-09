import {
  ChallengePolicyError,
  challengeExpiry,
  evaluateChallengeUse,
  resolveChallengePolicy,
} from '@teekirol/guardrails';
import {
  CODE_CEILINGS,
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
  AuditRepository,
  CaseChannelLink,
  CaseRepository,
  CaseResumeState,
  Clock,
  IdGenerator,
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

/** The tenant challenge limits a settings revision publishes, when it publishes any. */
export interface ChallengeLimitsReader {
  read(companyId: string): Promise<{
    readonly attempts?: number;
    readonly lifetimeSeconds?: number;
  } | null>;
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
}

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
      readonly reason: 'attempt_conflict' | 'provider_unavailable' | 'outcome_unknown';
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

const RETRY_RECOVERY: Readonly<Record<'attempt_conflict' | 'provider_unavailable' | 'outcome_unknown', string>> = {
  attempt_conflict: 'That answer arrived twice. I have counted it once; please try once more.',
  provider_unavailable: 'The verification service is not responding. I can try again.',
  outcome_unknown: 'I did not get an answer from the verification service. I can check again rather than send another code.',
};

const RESUME_RECOVERY: Readonly<Record<ResumeDenialReason, string>> = {
  ...ACCESS_RECOVERY,
  case_not_found: ACCESS_RECOVERY.company_mismatch,
  channel_not_bound: 'I need to verify you on this conversation before I open the request.',
};

function sameAddress(left: ChannelAddress, right: ChannelAddress): boolean {
  return left.channel === right.channel && left.address === right.address;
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
   * The effective challenge limits for one company right now.
   *
   * The smaller of the pilot configuration, the current tenant revision and the code ceiling
   * wins for both the attempt count and the lifetime. The tenant value is read per operation,
   * so a revision published between issue and use applies to the use. An absent or unreadable
   * revision leaves the pilot configuration in force, which the ceiling still bounds.
   */
  private async challengePolicyFor(companyId: string): Promise<ReturnType<typeof resolveChallengePolicy>> {
    const reader = this.deps.challengeLimits;
    if (reader === undefined) return this.challengePolicy;
    let tenant: Awaited<ReturnType<ChallengeLimitsReader['read']>> = null;
    try {
      tenant = await reader.read(companyId);
    } catch {
      tenant = null;
    }
    if (tenant === null || (tenant.attempts === undefined && tenant.lifetimeSeconds === undefined)) {
      // No published revision, or one that tightens nothing: the pilot policy stands.
      return this.challengePolicy;
    }
    return resolveChallengePolicy({
      attempts: Math.min(
        this.deps.config.attemptLimit,
        tenant.attempts ?? CODE_CEILINGS.challengeAttempts,
      ),
      lifetimeSeconds: Math.min(
        this.deps.config.ttlSeconds,
        tenant.lifetimeSeconds ?? CODE_CEILINGS.challengeLifetimeSeconds,
      ),
    });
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
    // shortens this challenge from the start, and a tightened attempt count caps it.
    const challengePolicy = await this.challengePolicyFor(command.companyId);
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
      return started.status === 'unavailable'
        ? this.startDenied('provider_unavailable', started.error.code)
        : this.startDenied('provider_rejected', started.error.code);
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
   * On a match the subject becomes an authenticated actor scoped to exactly the verified
   * resource, the case's confirmed step stays where it was, and the conversation's channel
   * is linked through this verification — unless the channel is a shared contact, in which
   * case the verification still succeeds but the link is withheld.
   */
  async submitVerificationResult(
    command: SubmitVerificationResultCommand,
  ): Promise<SubmitVerificationOutcome> {
    const at = this.deps.clock.now();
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

    switch (verification.status) {
      case 'pending':
        break;
      case 'succeeded':
        return this.submitDenied('verification_not_pending', 'the verification already succeeded', toView(record));
      case 'locked':
        return this.submitDenied('attempts_exhausted', 'the verification is locked', toView(record));
      case 'expired':
        return this.submitDenied('verification_expired', 'the verification expired', toView(record));
      case 'failed':
        return this.submitDenied('verification_not_pending', 'the verification failed', toView(record));
      case 'abandoned':
        return this.submitDenied('verification_not_pending', 'the verification was abandoned', toView(record));
    }

    // Challenge ceilings and expiry are decided from the persisted record, under the tenant
    // limits in force now: the expiry instant itself is invalid, a legacy row with a longer
    // lifetime is reduced to the current one, and an exhausted or non-pending challenge
    // cannot consume another attempt.
    const usePolicy = await this.challengePolicyFor(command.companyId);
    const challenge = evaluateChallengeUse({
      status: verification.status,
      issuedAt: verification.startedAt,
      expiresAt: verification.expiresAt,
      attemptsUsed: verification.attempts.used,
      attemptsLimit: verification.attempts.limit,
      now: at,
      policy: usePolicy,
    });
    if (challenge.kind === 'block') {
      if (challenge.code === 'challenge_expired') {
        const transition = await this.deps.verifications.transition({
          companyId: command.companyId,
          verificationId: verification.verificationId,
          expectedStatus: 'pending',
          status: 'expired',
          at,
          failureReason: 'expired',
        });
        const current = transition.kind === 'not_found' ? record : transition.record;
        return this.submitDenied(
          'verification_expired',
          'the verification is expired at this moment',
          toView(current),
        );
      }
      if (challenge.code === 'challenge_attempts_exhausted') {
        const transition = await this.deps.verifications.transition({
          companyId: command.companyId,
          verificationId: verification.verificationId,
          expectedStatus: 'pending',
          status: 'locked',
          at,
          failureReason: 'attempts_exhausted',
        });
        const current = transition.kind === 'not_found' ? record : transition.record;
        return this.submitDenied('attempts_exhausted', 'the verification has no attempts left', toView(current));
      }
      return this.submitDenied('verification_not_pending', challenge.detail, toView(record));
    }

    // The attempt count is spent by a conditional update keyed on the count this read saw, so
    // two concurrent submissions cannot consume the same attempt. The count that locks the
    // challenge is the effective one, which a tightened tenant revision may have lowered.
    const effectiveLimit = challenge.attemptsRemaining + verification.attempts.used;

    const checked = await this.deps.provider.checkChallenge(
      {
        companyId: command.companyId,
        caseId: verification.caseId ?? '',
        verificationId: verification.verificationId,
        challengeHandle: record.challengeHandle,
        response: command.response,
        attemptedAt: at,
      },
      {
        companyId: command.companyId,
        caseId: verification.caseId ?? '',
        verificationId: verification.verificationId,
        correlationId: command.correlationId,
      },
    );

    if (checked.status === 'unavailable' || checked.status === 'unknown') {
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: checked.status === 'unavailable' ? ('provider_unavailable' as const) : ('outcome_unknown' as const),
          detail:
            checked.status === 'unavailable'
              ? `provider error: ${checked.error.code}`
              : `provider did not report an outcome: ${checked.reason}`,
          recovery: RETRY_RECOVERY[checked.status === 'unavailable' ? 'provider_unavailable' : 'outcome_unknown'],
          verification: toView(record),
        },
        'submitVerificationResult.retry',
      );
    }

    if (checked.status === 'mismatched') {
      const nextUsed = verification.attempts.used + 1;
      const locked = nextUsed >= effectiveLimit;
      const attempt = await this.deps.verifications.recordAttempt({
        companyId: command.companyId,
        verificationId: verification.verificationId,
        expectedAttemptsUsed: verification.attempts.used,
        outcome: 'mismatched',
        attemptedAt: at,
        nextStatus: locked ? 'locked' : 'pending',
        ...(locked ? { failureReason: 'attempts_exhausted' as const } : {}),
      });
      if (attempt.kind === 'not_found') {
        return this.submitDenied('verification_not_found', 'the verification disappeared');
      }
      if (attempt.kind === 'attempt_conflict') {
        return guardSecretFree(
          {
            kind: 'retry' as const,
            reason: 'attempt_conflict' as const,
            detail: 'another attempt consumed this attempt slot',
            recovery: RETRY_RECOVERY.attempt_conflict,
            verification: toView(attempt.record),
          },
          'submitVerificationResult.attemptConflict',
        );
      }
      const remaining = Math.max(
        0,
        effectiveLimit - attempt.record.verification.attempts.used,
      );
      return guardSecretFree(
        {
          kind: 'incorrect_response' as const,
          verification: toView(attempt.record),
          attemptsRemaining: remaining,
          recovery:
            remaining === 0
              ? ACCESS_RECOVERY.attempts_exhausted
              : `That code did not match. You have ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} left.`,
        },
        'submitVerificationResult.incorrectResponse',
      );
    }

    // The provider matched. Re-check authority over exactly this resource and the case link
    // before anything is recorded as verified.
    const serviceCase = await this.deps.cases.findById(command.companyId, verification.caseId ?? '');
    if (serviceCase === null || serviceCase.companyId !== command.companyId) {
      return this.submitDenied('case_not_found', 'the case is not available in this company', toView(record));
    }
    const ownershipDenial = await this.authorizeOwnership(command.companyId, verification);
    if (ownershipDenial !== null) {
      const failed = await this.deps.verifications.transition({
        companyId: command.companyId,
        verificationId: verification.verificationId,
        expectedStatus: 'pending',
        status: 'failed',
        at,
        failureReason: 'subject_mismatch',
      });
      const current = failed.kind === 'not_found' ? record : failed.record;
      const reason: SubmitDenialReason =
        ownershipDenial === 'company_mismatch' ? 'company_mismatch' : 'authority_missing';
      return this.submitDenied(
        reason,
        ownershipDenial === 'company_mismatch'
          ? 'the record belongs to another company'
          : 'the subject does not hold authority over exactly this record',
        toView(current),
      );
    }

    const exercised = await this.deps.verifications.recordAttempt({
      companyId: command.companyId,
      verificationId: verification.verificationId,
      expectedAttemptsUsed: verification.attempts.used,
      outcome: 'matched',
      attemptedAt: at,
      nextStatus: 'succeeded',
      completedAt: at,
    });
    if (exercised.kind === 'not_found') {
      return this.submitDenied('verification_not_found', 'the verification disappeared');
    }
    if (exercised.kind === 'attempt_conflict') {
      return guardSecretFree(
        {
          kind: 'retry' as const,
          reason: 'attempt_conflict' as const,
          detail: 'another attempt consumed this attempt slot',
          recovery: RETRY_RECOVERY.attempt_conflict,
          verification: toView(exercised.record),
        },
        'submitVerificationResult.attemptConflict',
      );
    }

    const verified = exercised.record.verification;
    const actor = mintVerifiedActor({ verification: verified, authenticatedAt: at });
    const channelLink = await this.linkVerifiedChannel({
      companyId: command.companyId,
      serviceCase,
      verificationId: verified.verificationId,
      channelAddress: command.presentedAddress,
      at,
    });

    await this.deps.audit.append(
      auditEventSchema.parse({
        contractVersion: verified.contractVersion,
        eventId: this.deps.ids.next('audit'),
        companyId: command.companyId,
        caseId: serviceCase.caseId,
        occurredAt: at,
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
      { kind: 'verified' as const, actor, verification: toView(exercised.record), channelLink },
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
 */
function evaluateScopedResumeBinding(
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
