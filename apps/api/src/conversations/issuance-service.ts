/**
 * The prepared stage of one Conversations challenge issuance.
 *
 * The approved specification splits issuance into `prepared → contacting → active` and requires the
 * first of those to commit, under the conversation's session lock, before anything is delivered:
 * one intent per held `(C, M)` binding the owner, the case, the resource and action, the subject
 * actor, the approved contact, the provider, the immutable verification id and issue key, the public
 * alias and the deadline. This service performs exactly that stage and stops.
 *
 * What it deliberately does not do: it does not call the verification provider, does not record a
 * `VerificationRecord`, a challenge handle, a grant or a prompt, does not change the case's status
 * and does not claim any verified identity. The local connector dependency is not ready for that —
 * `startChallenge` is log-only and the provider contract has neither durable acceptance nor a
 * read-only lookup by the original issue key — so nothing here contacts it, and the fixed connector
 * id is recorded as the one a later contacting stage would call.
 *
 * The authority it uses is the composition's, not a request's: the configured fixture booking, the
 * real resource directory that names that booking's single owner and that owner's single registered
 * contact, and the guard revision in force inside this transaction.
 */
import { createHmac, randomUUID } from 'node:crypto';

import type { ConciergeTransactionScope, IssuanceIntent, IssuanceIntentState } from '@teekirol/db';
import {
  challengeExpiry,
  effectiveChallengePolicy,
  resolveChallengePolicy,
  resolveGuardSettings,
  type GuardFingerprintKey,
  type ResolvedChallengePolicy,
} from '@teekirol/guardrails';
import {
  WORKFLOW_ACTION,
  WORKFLOW_RESOURCE_TYPE,
  type ActionKind,
  type CaseStatus,
  type ChannelAddress,
  type ResourceType,
  type ServiceCase,
} from '@teekirol/shared-types';

import type { ResourceDirectoryPort } from '../cases/ports.js';
import { FIRST_CASE_WORKFLOW } from './case-bind-service.js';

/** The domain the contact reference is derived under; it shares no input with any other digest. */
const CONTACT_REFERENCE_DOMAIN = 'teekirol.conversations.issuance-contact.v1';
const SEPARATOR = '\u0000';

/**
 * The one status this composition's own automation case is in while an intent is prepared, claimed,
 * activated, settled or repaired.
 *
 * Every one of those stages judges the case as the intake left it, so a case that moved — to an
 * operator, to another status, to a terminal end — is not the case that stage may act on.
 */
const INTAKE_CASE_STATUSES: ReadonlySet<CaseStatus> = new Set<CaseStatus>(['open']);

/**
 * The statuses the one *active held continuation* of a demonstration may verify under.
 *
 * The only difference from the intake is the status the composition's own authorized answer moves its
 * case to: a `request_handoff` draft writes the queue item, its audit event and `awaiting_operator`
 * inside the transaction that then publishes the fixed sentence for that row, so the written transfer
 * is verified as the same case rather than as a case that moved. Nothing else is added — an operator
 * case, a paused automation, a closed or otherwise moved case stays refused — and the widened set is
 * only reachable through the active-intent continuation seam, never through the intake stages.
 */
const CONTINUATION_CASE_STATUSES: ReadonlySet<CaseStatus> = new Set<CaseStatus>([
  'open',
  'awaiting_operator',
]);

/** Why no intent was prepared. Nothing was written and the turn stays exactly as the intake left it. */
export type IssuanceRefusal =
  /** The attached case is not this checkpoint's own automation case for the fixture booking. */
  | 'case_unproven'
  /** The directory does not name exactly one owner and that owner's one unshared contact. */
  | 'target_unproven'
  /**
   * The stored intent of this `(C, M)` was prepared for a target the trusted authority no longer
   * describes: its case, actor, resource, action, connector, contact reference or key version moved.
   */
  | 'target_changed'
  /** No guard revision is in force: no limit and no deadline can be trusted, so nothing is prepared. */
  | 'settings_unavailable'
  /** The deadline the current revision implies has already passed: no intent starts after it. */
  | 'deadline_closed'
  /**
   * This conversation already ended a challenge terminally: no replacement is prepared for it.
   *
   * The reason is internal to the service, the store and the work pass that reports it as a pause. It
   * adds no public admission error, so a later surface that maps admission refusals stays gated.
   */
  | 'prior_challenge_retired';

/**
 * The narrow, internal answer of one preparation.
 *
 * It is read back from the committed row and carries no challenge material: no `H`, no issue key, no
 * contact reference and no provider handle leaves this module. A later stage reads the row itself.
 */
export interface PreparedIssuance {
  readonly intentId: string;
  readonly conversationId: string;
  readonly caseId: string;
  readonly verificationId: string;
  /**
   * The stage the committed row has reached. A preparation writes `prepared`; a row an earlier run
   * committed is answered in whatever stage it has advanced to since, because the lifecycle is
   * forward-only and nothing here rewinds it.
   */
  readonly state: IssuanceIntentState;
  readonly attemptLimit: number;
  readonly startedAt: Date;
  readonly expiresAt: Date;
}

/**
 * What a locked re-read of a stored intent proved.
 *
 * `held` means the case, the resource, the action, the actor, the connector and the contact
 * reference of the stored row are exactly what this transaction can prove right now: the case is
 * still this composition's own automation case for the fixture booking, the directory still names
 * one owner and that owner's one registered contact, and nothing about the stored tuple moved.
 */
export type IssuanceRevalidation =
  | { readonly kind: 'held' }
  | { readonly kind: 'refused'; readonly reason: IssuanceRefusal };

export type IssuancePreparation =
  /** This call wrote the one prepared intent of this (C, M). */
  | { readonly kind: 'prepared'; readonly prepared: PreparedIssuance }
  /** An earlier run had already prepared this (C, M): its identities stand and nothing was written. */
  | { readonly kind: 'already_prepared'; readonly prepared: PreparedIssuance }
  | { readonly kind: 'refused'; readonly reason: IssuanceRefusal };

/** The locked admitted turn an intent may be prepared for. */
export interface PreparedTurnContext {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The case this conversation now names, proven by the bind in this same transaction. */
  readonly caseId: string;
  /**
   * The latest deadline the authority of this turn allows: the earlier of the locked receipt's replay
   * window and the locked conversation's retirement. The intent's own expiry never extends past it.
   */
  readonly expiresBy: Date;
}

export interface ConversationIssuanceOptions {
  /** The real configured directory: one fixture booking, its owner and its registered contact. */
  readonly resources: ResourceDirectoryPort;
  /** The configured fixture booking this composition serves; never a request field. */
  readonly bookingId: string;
  /** The deployment's own challenge bounds; the revision in force may only tighten them. */
  readonly attemptLimit: number;
  readonly lifetimeSeconds: number;
  /** The key material the opaque contact reference is derived under, in its own domain. */
  readonly contactKey: GuardFingerprintKey;
  /** The fixed local connector a later contacting stage would call; nothing calls it here. */
  readonly connectorId: string;
  /** The injected server clock: no instant is read from a caller. */
  readonly now?: () => Date;
}

/** The one target the directory proved: a resource, an internal action, an actor and a contact. */
interface ResolvedTarget {
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly subjectActorId: string;
  readonly contact: ChannelAddress;
}

export class ConversationIssuanceService {
  private readonly baseline: ResolvedChallengePolicy;

  constructor(private readonly options: ConversationIssuanceOptions) {
    // A configured bound above the code ceiling is refused here rather than clamped, exactly as the
    // identity service refuses it: an unrepresentable limit is not a limit.
    this.baseline = resolveChallengePolicy({
      attempts: options.attemptLimit,
      lifetimeSeconds: options.lifetimeSeconds,
    });
  }

  /**
   * Prepare the one intent this turn may ever have, inside the caller's transaction and locks.
   *
   * The caller already holds the conversation's session advisory lock, has re-read the principal,
   * kid, conversation, receipt and turn, and has proved the conversation's case. This method adds the
   * case's own locks, the current guard revision and the single insert, so the whole of it commits or
   * rolls back with the caller's transaction.
   *
   * The current case and target authority is judged before any earlier preparation is answered: an
   * intent an earlier run committed is reported only while its case is still this composition's own
   * proven automation case for the configured booking and its owner's contact is still described
   * exactly once. The stored row is then compared with that freshly validated target — case, actor,
   * resource, action, connector, and the contact reference and key version recomputed here — so a
   * moved target stays paused. Nothing of the stored row is rewritten, so a case that moved, was
   * claimed or lost its target is refused rather than projected.
   */
  async prepareInTransaction(
    tx: ConciergeTransactionScope,
    turn: PreparedTurnContext,
  ): Promise<IssuancePreparation> {
    const target = await tx.issuance.lockTarget({
      companyId: turn.companyId,
      conversationId: turn.conversationId,
      clientMessageId: turn.clientMessageId,
      caseId: turn.caseId,
    });

    const serviceCase = this.proveCase(
      target.case?.serviceCase ?? null,
      target.case?.origin ?? null,
      INTAKE_CASE_STATUSES,
    );
    if (serviceCase === null) return refused('case_unproven');

    const resolved = await this.resolveTarget(serviceCase);
    if (resolved === null) return refused('target_unproven');

    // A conversation whose challenge already ended terminally gets no replacement. The turn that began
    // it was released with its audit, and preparing a second challenge would be a new attempt at an
    // answer the authority already withheld — so this is decided before any earlier preparation is
    // answered and before the insert is reached. The reason stays inside this service and the store.
    const retired = await tx.issuance.findRetiredIntent({
      companyId: turn.companyId,
      conversationId: turn.conversationId,
    });
    if (retired !== null) return refused('prior_challenge_retired');

    // A prepared intent is never replaced: the identities an earlier run committed are the answer,
    // and this call writes nothing. It is answered only while the stored row still names exactly the
    // target this transaction just proved, so an earlier preparation is never projected as awaiting
    // under a contact, actor, action, resource, connector or key version that has since moved.
    if (target.intent !== null) {
      return this.storedTargetHolds(target.intent, turn, resolved)
        ? alreadyPrepared(target.intent)
        : refused('target_changed');
    }

    // The revision in force, read under the same per-company lock a publication takes, so the limits
    // and the deadline below cannot be overtaken by a revision committed concurrently. An absent
    // revision is a fault, not a default: no limit and no deadline is prepared from it.
    await tx.guard.settings.fence(turn.companyId);
    const active = await tx.guard.settings.readActive(turn.companyId);
    if (active === null) return refused('settings_unavailable');
    const settings = resolveGuardSettings(active);
    const policy = effectiveChallengePolicy(this.baseline, {
      attempts: settings.limits.challengeAttempts,
      lifetimeSeconds: settings.limits.challengeLifetimeSeconds,
    });

    const startedAt = this.now();
    // Three bounds, one deadline: the effective challenge lifetime, the locked receipt's replay
    // window and the locked conversation's retirement. The earliest of them wins, so an intent never
    // outlives the authority it was prepared under.
    const policyExpiry = new Date(challengeExpiry(startedAt.toISOString(), policy));
    const expiresAt = policyExpiry.getTime() <= turn.expiresBy.getTime() ? policyExpiry : turn.expiresBy;
    // Never start an intent whose deadline has already passed: a lifetime shortened under this
    // write is still a deadline, not a reason to prepare work that cannot be answered.
    if (expiresAt.getTime() <= startedAt.getTime()) return refused('deadline_closed');

    const inserted = await tx.issuance.insertPrepared({
      intentId: randomUUID(),
      companyId: turn.companyId,
      principalId: turn.principalId,
      conversationId: turn.conversationId,
      clientMessageId: turn.clientMessageId,
      caseId: turn.caseId,
      // Three independent identities: the provider's issue key names the verification, and H is the
      // public alias a later stage exposes only when it is answerable.
      verificationId: randomUUID(),
      challengeAlias: randomUUID(),
      issueKey: randomUUID(),
      settingsRevision: settings.revision,
      attemptLimit: policy.attempts,
      resourceType: resolved.resourceType,
      resourceId: resolved.resourceId,
      action: resolved.action,
      subjectActorId: resolved.subjectActorId,
      contactRef: contactReference(resolved.contact, this.options.contactKey),
      contactKeyVersion: this.options.contactKey.keyVersion,
      connectorId: this.options.connectorId,
      startedAt,
      expiresAt,
    });
    // A losing insert race answers with the row already there: it is projected only if it is the same
    // target this transaction proved, exactly as an earlier preparation is.
    return inserted.kind === 'inserted'
      ? { kind: 'prepared', prepared: view(inserted.intent) }
      : this.storedTargetHolds(inserted.intent, turn, resolved)
        ? alreadyPrepared(inserted.intent)
        : refused('target_changed');
  }

  /**
   * Re-prove a stored intent's case and target under the caller's locks.
   *
   * A contacting, active or terminal intent was prepared by an earlier run, so the work that claims,
   * activates or retires it has to answer the same question the preparation did, on the rows this
   * transaction now holds: the case is still the fixture booking's own automation case on a proven
   * `conversations_v1` origin, the directory still names exactly one owner and that owner's one
   * registered contact, and the stored tuple is exactly that. Nothing is written.
   *
   * The case is judged as the intake left it, so this is the rule every claiming, activating, settling,
   * expiring and repairing stage takes. The one exception is the answer to a held turn, which verifies
   * through `revalidateHeldContinuationInTransaction` instead, on the same tuple.
   */
  async revalidateInTransaction(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
  ): Promise<IssuanceRevalidation> {
    return this.revalidateIntentInTransaction(tx, intent, INTAKE_CASE_STATUSES);
  }

  /**
   * The continuation-specific verification of the one active held intent a held answer is built for.
   *
   * The tuple judged is exactly the one the preparation, the settlement and the repair judge: the same
   * stored intent of this `(C, M)`, the same immutable `conversations_v1` origin, and the same case,
   * booking, workflow, actor, resource, action, connector and keyed contact reference the locked rows
   * and the trusted directory describe *now*. Nothing is written and nothing is moved.
   *
   * The single added allowance is the status a customer-requested handoff writes: the queue item, its
   * audit event and `awaiting_operator` are written without pausing automation, by this transaction's
   * own answer or by an earlier authorized request, so the case is still the same automation case owned
   * exactly as it was and the held answer to it still stands. Every other refusal of
   * `revalidateInTransaction` is unchanged, and the allowance is reached only for the `active` intent
   * this transaction already holds — a prepared, contacting, terminal, expired or withheld intent is
   * refused exactly as an intake stage would refuse it.
   */
  async revalidateHeldContinuationInTransaction(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
  ): Promise<IssuanceRevalidation> {
    // The widened status is only ever the status of a hold that is already active: any other stage is
    // judged by the intake rule, so this seam cannot carry an unanswered or retired intent forward.
    if (intent.state !== 'active' || intent.terminalAt !== null) {
      return { kind: 'refused', reason: 'case_unproven' };
    }
    return this.revalidateIntentInTransaction(tx, intent, CONTINUATION_CASE_STATUSES);
  }

  /** The one locked re-proof both revalidations share, differing only in the statuses they permit. */
  private async revalidateIntentInTransaction(
    tx: ConciergeTransactionScope,
    intent: IssuanceIntent,
    permittedStatuses: ReadonlySet<CaseStatus>,
  ): Promise<IssuanceRevalidation> {
    const target = await tx.issuance.lockTarget({
      companyId: intent.companyId,
      conversationId: intent.conversationId,
      clientMessageId: intent.clientMessageId,
      caseId: intent.caseId,
    });
    if (target.intent === null || target.intent.intentId !== intent.intentId) {
      return { kind: 'refused', reason: 'case_unproven' };
    }

    const serviceCase = this.proveCase(
      target.case?.serviceCase ?? null,
      target.case?.origin ?? null,
      permittedStatuses,
    );
    if (serviceCase === null) return { kind: 'refused', reason: 'case_unproven' };

    const resolved = await this.resolveTarget(serviceCase);
    if (resolved === null) return { kind: 'refused', reason: 'target_unproven' };

    return this.storedTargetHolds(
      target.intent,
      {
        companyId: intent.companyId,
        principalId: intent.principalId,
        conversationId: intent.conversationId,
        clientMessageId: intent.clientMessageId,
        caseId: intent.caseId,
        expiresBy: intent.expiresAt,
      },
      resolved,
    )
      ? { kind: 'held' }
      : { kind: 'refused', reason: 'target_changed' };
  }

  /**
   * The challenge policy in force inside this transaction, read under the same per-company lock a
   * publication takes.
   *
   * An absent or unreadable revision is `unavailable`, never a default: no attempt count and no
   * deadline is derived from a revision the transaction could not see.
   */
  async currentPolicyInTransaction(
    tx: ConciergeTransactionScope,
    companyId: string,
  ): Promise<{ readonly kind: 'available'; readonly policy: ResolvedChallengePolicy } | { readonly kind: 'unavailable' }> {
    await tx.guard.settings.fence(companyId);
    const active = await tx.guard.settings.readActive(companyId);
    if (active === null) return { kind: 'unavailable' };
    const settings = resolveGuardSettings(active);
    return {
      kind: 'available',
      policy: effectiveChallengePolicy(this.baseline, {
        attempts: settings.limits.challengeAttempts,
        lifetimeSeconds: settings.limits.challengeLifetimeSeconds,
      }),
    };
  }

  /**
   * Whether a stored intent still names exactly the target this transaction proved.
   *
   * Every field compared is immutable on the row, and nothing of it is rewritten to match a moved
   * target: the case it was prepared for, the resource and action, the actor the directory names, the
   * fixed connector, and the keyed contact reference with the key version it was derived under. A
   * difference anywhere means the trusted target changed under the preparation, so it stays paused.
   */
  private storedTargetHolds(
    intent: IssuanceIntent,
    turn: PreparedTurnContext,
    target: ResolvedTarget,
  ): boolean {
    return (
      intent.caseId === turn.caseId &&
      intent.resourceType === target.resourceType &&
      intent.resourceId === target.resourceId &&
      intent.action === target.action &&
      intent.subjectActorId === target.subjectActorId &&
      intent.connectorId === this.options.connectorId &&
      intent.contactKeyVersion === this.options.contactKey.keyVersion &&
      intent.contactRef === contactReference(target.contact, this.options.contactKey)
    );
  }

  /**
   * The attached case, if it is still the fixture booking's own automation case and nothing else.
   *
   * The origin has to be a proven `conversations_v1` case with the read-and-handoff ceiling, the
   * workflow the first case opens under, the booking this composition serves, and an automation
   * owner that is not paused. A case an operator claimed, paused, resolved or opened for something
   * else fails every one of them: this stage never overwrites an operator's case.
   *
   * `permittedStatuses` is the caller's own status rule and nothing more: the intake stages pass the
   * single `open` status, and the held continuation seam passes exactly one added status — the
   * `awaiting_operator` its own authorized request writes — for the active intent it holds. Ownership,
   * the pause, the origin, the workflow and the booking are judged identically either way.
   */
  private proveCase(
    serviceCase: ServiceCase | null,
    origin: { readonly origin: string; readonly classification: string; readonly capability: string } | null,
    permittedStatuses: ReadonlySet<CaseStatus>,
  ): ServiceCase | null {
    if (serviceCase === null || origin === null) return null;
    if (
      origin.origin !== 'conversations_v1' ||
      origin.classification !== 'proven' ||
      origin.capability !== 'read_and_handoff'
    ) {
      return null;
    }
    if (!permittedStatuses.has(serviceCase.status)) return null;
    if (serviceCase.owner.kind !== 'automation') return null;
    if (serviceCase.owner.ownerId !== undefined) return null;
    if (serviceCase.owner.automationPaused) return null;
    if (serviceCase.workflow !== FIRST_CASE_WORKFLOW) return null;
    const bookingId = serviceCase.request.details?.['bookingId'];
    return bookingId === this.options.bookingId ? serviceCase : null;
  }

  /**
   * The verified target: the one booking's owner and that owner's one registered contact.
   *
   * The actor and the contact come from the company's own directory and from nowhere else. An alias
   * identity — the subject HMAC a partner presented — grants no resource access, so the actor is not
   * taken from the conversation, the case or the request. A contact that more than one subject holds
   * is refused as a factor rather than used, which is the same rule the identity service applies.
   */
  private async resolveTarget(serviceCase: ServiceCase): Promise<ResolvedTarget | null> {
    const resourceType = WORKFLOW_RESOURCE_TYPE[serviceCase.workflow];
    const action = WORKFLOW_ACTION[serviceCase.workflow];
    const resourceId = this.options.bookingId;

    const lookup = await this.options.resources.describe({
      companyId: serviceCase.companyId,
      resourceType,
      resourceId,
    });
    if (lookup.kind !== 'found') return null;
    const ownership = lookup.ownership;
    if (ownership.companyId !== serviceCase.companyId) return null;
    if (ownership.resourceType !== resourceType || ownership.resourceId !== resourceId) return null;

    const owners = [...new Set(ownership.ownerActorIds)];
    if (owners.length !== 1) return null;
    const subjectActorId = owners[0];

    const contacts = distinctContacts(ownership.registeredContacts);
    if (contacts.length !== 1) return null;
    const contact = contacts[0];
    const holders = await this.options.resources.subjectsForContact({
      companyId: serviceCase.companyId,
      channelAddress: contact,
    });
    if (holders.length !== 1 || holders[0] !== subjectActorId) return null;

    return { resourceType, resourceId, action, subjectActorId, contact };
  }

  private now(): Date {
    return this.options.now === undefined ? new Date() : this.options.now();
  }
}

/**
 * The keyed, domain-separated reference to one registered contact: an opaque binding, never an
 * address.
 *
 * The domain and the separator keep it unrelated to every other digest this codebase derives, and the
 * key version it is stored beside is the one this key material carries, so a rotated key or a
 * different contact is a different reference rather than a rewritten one.
 */
export function contactReference(contact: ChannelAddress, key: GuardFingerprintKey): string {
  return createHmac('sha256', key.secret)
    .update(CONTACT_REFERENCE_DOMAIN, 'utf8')
    .update(SEPARATOR, 'utf8')
    .update(contact.channel, 'utf8')
    .update(SEPARATOR, 'utf8')
    .update(JSON.stringify(contact.address), 'utf8')
    .digest('hex');
}

function refused(reason: IssuanceRefusal): IssuancePreparation {
  return { kind: 'refused', reason };
}

function alreadyPrepared(intent: IssuanceIntent): IssuancePreparation {
  return { kind: 'already_prepared', prepared: view(intent) };
}

/** The committed row, narrowed to what a caller may know at this stage. */
function view(intent: IssuanceIntent): PreparedIssuance {
  return {
    intentId: intent.intentId,
    conversationId: intent.conversationId,
    caseId: intent.caseId,
    verificationId: intent.verificationId,
    state: intent.state,
    attemptLimit: intent.attemptLimit,
    startedAt: intent.startedAt,
    expiresAt: intent.expiresAt,
  };
}

/** One entry per distinct channel address, so two spellings of one contact are one contact. */
function distinctContacts(contacts: readonly ChannelAddress[]): ChannelAddress[] {
  const unique = new Map<string, ChannelAddress>();
  for (const contact of contacts) {
    unique.set(`${contact.channel}\u001f${contact.address}`, contact);
  }
  return [...unique.values()];
}
