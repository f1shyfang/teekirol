import {
  authenticatedActorSchema,
  hasAuthority,
  isIdentityEstablished,
  type AuthenticatedActor,
  type Permission,
  type Verification,
  type Workflow,
} from '@teekirol/shared-types';

/**
 * Pure identity rules. The runtime calls these before disclosing account detail or
 * dispatching a write, and they are the only place the rules are expressed.
 *
 * Two boundary rules are deliberately stricter than the helper published in
 * `@teekirol/shared-types`:
 *
 * 1. A verification is live only strictly before `expiresAt`. `verificationAuthorizes`
 *    accepts the expiry instant itself; this runtime denies at and after it, so a record
 *    can never be used in the instant it expires.
 * 2. Authority is a grant on the exact resource. `hasAuthorityForCase` lets a case-level
 *    grant stand in for a resource grant; this runtime never does, because permission over
 *    a case is not authority over the booking, payment or card inside it.
 *
 * Contact details are never evidence: `identityAssurance = "contact_evidence"` authorises
 * nothing here, however well the address matches the account.
 */

export type AccessDenialReason =
  | 'verification_missing'
  | 'verification_not_found'
  | 'verification_pending'
  | 'verification_failed'
  | 'verification_abandoned'
  | 'verification_expired'
  | 'verification_not_started'
  | 'attempts_exhausted'
  | 'verification_mismatch'
  | 'company_mismatch'
  | 'case_mismatch'
  | 'workflow_mismatch'
  | 'resource_type_mismatch'
  | 'resource_mismatch'
  | 'action_not_in_scope'
  | 'subject_mismatch'
  | 'authority_missing'
  | 'contact_evidence_only'
  | 'shared_contact';

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: AccessDenialReason; readonly detail: string };

/**
 * Customer-facing recovery for each denial. The text never confirms whether a record in
 * another company or another account exists, so a denial cannot be used to probe for one.
 */
export const ACCESS_RECOVERY: Readonly<Record<AccessDenialReason, string>> = {
  verification_missing: 'I need to verify you before I can open that up. Shall I send a code?',
  verification_not_found: 'That verification is no longer available. I can start a new one.',
  verification_pending: 'That verification is still waiting for your answer.',
  verification_failed: 'That verification did not complete. I can start a new one.',
  verification_abandoned: 'That verification was cancelled. I can start a new one.',
  verification_expired: 'That verification has expired. I can send a fresh code.',
  verification_not_started: 'That verification has not started yet.',
  attempts_exhausted: 'Too many attempts on that code. I can start a new verification or put you through to a person.',
  verification_mismatch: 'That verification is not the one on this request. I can start a new one.',
  company_mismatch: 'I cannot find that in this account. I can take the details again or put you through to a person.',
  case_mismatch: 'That request belongs to a different conversation. I can start a new one.',
  workflow_mismatch: 'That verification was for a different kind of request. I can start a new one.',
  resource_type_mismatch: 'That verification was for a different kind of record. I can start a new one.',
  resource_mismatch: 'That verification was for a different booking. I can verify this one.',
  action_not_in_scope: 'That verification does not cover this change. I can verify you for it.',
  subject_mismatch: 'That verification belongs to someone else on this account. I can start a new one for you.',
  authority_missing: 'I am not able to act on that for you. I can put you through to a person who can help.',
  contact_evidence_only: 'I need a bit more than the number you are calling from. Shall I send a code?',
  shared_contact: 'This number is shared, so I need a different way to verify you before I can open the request.',
};

export interface AccessRequirement {
  readonly companyId: string;
  readonly caseId: string;
  readonly workflow: Workflow;
  readonly resourceType: Verification['scope']['resourceType'];
  readonly resourceId: string;
  readonly action: Verification['scope']['actions'][number];
}

function deny(reason: AccessDenialReason, detail: string): AccessDecision {
  return { allowed: false, reason, detail };
}

/**
 * A verification is live when it succeeded, spent no more attempts than it was allowed,
 * and the moment is inside the half-open window `[startedAt, expiresAt)`. The expiry
 * instant itself is refused.
 */
export function isVerificationLiveAt(verification: Verification, at: string): boolean {
  if (verification.status !== 'succeeded') return false;
  if (verification.attempts.used > verification.attempts.limit) return false;
  const moment = Date.parse(at);
  const started = Date.parse(verification.startedAt);
  const expires = Date.parse(verification.expiresAt);
  if (!Number.isFinite(moment) || !Number.isFinite(started) || !Number.isFinite(expires)) return false;
  return moment >= started && moment < expires;
}

/**
 * The verification must have been issued for this company, this case, this workflow, this
 * exact resource and this action, and it must still be live.
 */
export function checkVerificationBinding(
  verification: Verification,
  requirement: AccessRequirement,
  at: string,
): AccessDecision {
  if (verification.companyId !== requirement.companyId) {
    return deny('company_mismatch', 'the verification was issued in another company');
  }
  if (verification.caseId !== requirement.caseId) {
    return deny('case_mismatch', 'the verification was issued for another case');
  }
  if (verification.workflow !== requirement.workflow) {
    return deny('workflow_mismatch', 'the verification was issued for another workflow');
  }
  if (verification.scope.resourceType !== requirement.resourceType) {
    return deny('resource_type_mismatch', 'the verification was issued for another kind of record');
  }
  if (verification.scope.resourceId !== requirement.resourceId) {
    return deny('resource_mismatch', 'the verification was issued for another record');
  }
  if (!verification.scope.actions.includes(requirement.action)) {
    return deny('action_not_in_scope', 'the action is outside the verified scope');
  }

  switch (verification.status) {
    case 'pending':
      return deny('verification_pending', 'the verification has not completed');
    case 'locked':
      return deny('attempts_exhausted', 'the verification is locked after too many attempts');
    case 'failed':
      return deny('verification_failed', 'the verification failed');
    case 'abandoned':
      return deny('verification_abandoned', 'the verification was abandoned');
    case 'expired':
      return deny('verification_expired', 'the verification expired');
    case 'succeeded':
      break;
  }

  if (verification.attempts.used > verification.attempts.limit) {
    return deny('attempts_exhausted', 'the verification spent more attempts than it was allowed');
  }
  if (Date.parse(at) < Date.parse(verification.startedAt)) {
    return deny('verification_not_started', 'the verification starts later than this request');
  }
  if (!isVerificationLiveAt(verification, at)) {
    return deny('verification_expired', 'the verification is expired at this moment');
  }
  return { allowed: true };
}

/**
 * The actor must be the subject the verification was issued to, must carry that
 * verification id, must have established identity by challenge rather than by contact
 * evidence, and must hold an explicit grant on the exact resource.
 */
export function checkSubjectBinding(input: {
  readonly actor: AuthenticatedActor;
  readonly verification: Verification;
  readonly requirement: AccessRequirement;
  readonly permission: Permission;
}): AccessDecision {
  const { actor, verification, requirement, permission } = input;
  if (actor.companyId !== requirement.companyId) {
    return deny('company_mismatch', 'the actor belongs to another company');
  }
  if (actor.actorId !== verification.subjectActorId) {
    return deny('subject_mismatch', 'the actor is not the subject of this verification');
  }
  if (actor.verificationId !== verification.verificationId) {
    return deny('verification_mismatch', 'the actor was not established by this verification');
  }
  if (!isIdentityEstablished(actor)) {
    return deny('contact_evidence_only', 'contact evidence alone does not establish the subject');
  }
  if (actor.kind === 'customer' && actor.identityAssurance !== 'challenge_verified') {
    return deny('contact_evidence_only', 'a customer subject must be established by challenge');
  }
  if (!hasAuthority(actor, requirement.resourceType, requirement.resourceId, permission)) {
    return deny('authority_missing', 'the actor holds no grant on exactly this resource');
  }
  return { allowed: true };
}

/** Every rule in one call: binding, liveness, subject and exact-resource authority. */
export function evaluateScopedAccess(input: {
  readonly actor: AuthenticatedActor;
  readonly verification: Verification | null;
  readonly requirement: AccessRequirement;
  readonly permission: Permission;
  readonly at: string;
}): AccessDecision {
  if (input.verification === null) {
    return deny('verification_missing', 'no scoped verification record is available');
  }
  const binding = checkVerificationBinding(input.verification, input.requirement, input.at);
  if (!binding.allowed) return binding;
  return checkSubjectBinding({
    actor: input.actor,
    verification: input.verification,
    requirement: input.requirement,
    permission: input.permission,
  });
}

const ACTION_PERMISSION: Readonly<Record<Verification['scope']['actions'][number], Permission>> = {
  'booking.update': 'write',
  'refund.issue': 'write',
  'card.replace': 'write',
  'identity.verify': 'read',
};

/**
 * Build the actor a completed verification establishes.
 *
 * The actor carries grants on exactly the verified resource and nothing else: no
 * case-level grant, so a later read or write cannot lean on general case permission, and
 * no grant on any sibling resource of the same customer.
 */
export function mintVerifiedActor(input: {
  readonly verification: Verification;
  readonly authenticatedAt: string;
  readonly displayName?: string;
}): AuthenticatedActor {
  const { verification, authenticatedAt, displayName } = input;
  const permissions = new Set<Permission>(['read']);
  for (const action of verification.scope.actions) permissions.add(ACTION_PERMISSION[action]);

  return authenticatedActorSchema.parse({
    contractVersion: verification.contractVersion,
    actorId: verification.subjectActorId,
    companyId: verification.companyId,
    kind: 'customer',
    ...(displayName === undefined ? {} : { displayName }),
    authenticatedAt,
    identityAssurance: 'challenge_verified',
    verificationId: verification.verificationId,
    authorities: [
      {
        resourceType: verification.scope.resourceType,
        resourceId: verification.scope.resourceId,
        permissions: [...permissions],
      },
    ],
  });
}
