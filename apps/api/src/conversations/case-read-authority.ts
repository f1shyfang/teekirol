import type {
  ApiProofCompletion,
  ConciergeTransactionScope,
  ConversationChallengeIssuanceState,
  ConversationChallengeState,
  IntakeConversation,
  TerminalUnactivatedIssuance,
} from '@teekirol/db';
import {
  WORKFLOW_ACTION,
  WORKFLOW_RESOURCE_TYPE,
  type AuthenticatedActor,
  type CaseLinkedChannel,
  type CaseStatus,
  type Permission,
  type Verification,
  type Workflow,
} from '@teekirol/shared-types';

import { evaluateScopedAccess, mintVerifiedActor } from '../cases/authorization.js';
import { evaluateScopedResumeBinding, type ResumeDenialReason } from '../cases/identity-service.js';
import type { ResourceDirectoryPort, ResourceLookup } from '../cases/ports.js';

/**
 * The one read authority an attached Conversations case has, proved inside the caller's transaction.
 *
 * A read of an attached case is decided on rows and nothing else: the channel this composition serves,
 * the *exact presented address* (the conversation's own stored private address, never a caller's and
 * never adopted by an address-only legacy lookup), the case that address is linked to, the immutable
 * origin that link was opened under, the completed verification the link records, the trusted
 * directory's *current* description of the resource that verification was scoped to, the trusted
 * directory's subjects for that exact address, and the completed identity audit of the proof path. No
 * one of them is enough, and none of them is inferred from a stored string, a mapping file, a caller
 * provided selector or an empty directory answer.
 *
 * Three deliberate choices:
 *
 *  * **Pure decisions, transactional reads.** `decideCaseRead` is a pure function of the facts and is
 *    where every rule is expressed; `readCaseReadAuthority` performs the reads in the caller's
 *    transaction and hands them to it. The same pair therefore serves this State/Page projection and
 *    the final reply a later phase composes, without either of them re-implementing the rules.
 *  * **The legacy rule, not a second one.** The presentation address is judged exactly as
 *    `resumeCase` judges it: more than one holder is a shared address and is refused, one holder must
 *    be the subject the verification names, and an address *nobody* is registered at is not a refusal
 *    by itself — the conversation's own presentation address is deliberately private, and the durable
 *    link of this exact case, channel and address plus the exact checked verification is what carries
 *    it. The record's binding is judged by the identity service's own `evaluateScopedResumeBinding`,
 *    and the read grant by `evaluateScopedAccess` over a *read-only* actor minted from that record, so
 *    a presentation can never confer the write the record's action would have allowed.
 *  * **No locks and no side effects.** Every read here is a plain read: the conversation is the only
 *    row the caller has already locked, so nothing nests a second row lock beneath it, and no read
 *    creates a link, an audit event or a proof row. A read that cannot prove its authority writes
 *    nothing and grants nothing.
 */

/** The channel this composition serves; a link is only ever for this one. */
const CHANNEL = 'web_chat' as const;

/** The statuses a customer read may still see. A closed or resolved case is not readable here. */
const READABLE_CASE_STATUSES: ReadonlySet<string> = new Set([
  'open',
  'awaiting_customer',
  'awaiting_operator',
]);

/** The one permission a read is granted, whatever the record's own actions would have allowed. */
const READ_PERMISSION: Permission = 'read';

/**
 * The refusals that are the challenge's own proof rather than authority this read lost.
 *
 * These are the ordinary course of a challenge that has not completed yet: a link a completed
 * verification has not written, a record that has not completed, lapsed or can no longer be applied,
 * and an own issuance that ended before it ever activated a record. Each of them is reported beside
 * the challenge's own persisted stage, so the send, the State projection and the page answer with the
 * stage the conversation actually reached instead of pretending authority was lost.
 */
export type ChallengeProofRefusal =
  | 'link_absent'
  | 'link_mismatch'
  | 'verification_pending'
  | 'verification_unissued'
  | 'verification_lapsed'
  | 'verification_unusable';

/**
 * Why an attached case read was refused. Internal telemetry, never a wire field.
 *
 * The names separate the situations a refusal can mean, because the State projection answers them
 * differently: `verification_pending` and the two link refusals are the ordinary course of a challenge
 * that has not completed yet, while every other refusal is authority this read has *lost* and must
 * therefore suppress rather than describe.
 *
 * `issuance_unresolved` is neither: the conversation's own issuance could not be resolved into a fact
 * or a stage. That is an inconsistency of persisted state or an activation this read could not read
 * again — an activated intent whose required record does not resolve, an ambiguity of exact
 * candidates, a row shape this release cannot classify, or an activation whose challenge is still not
 * readable — or is not that intent's own — on the one bounded retry. It is not a stage, so it carries
 * no classification at all and is answered by the caller's bounded unavailability rather than by a
 * pending, historical-success or terminal-unactivated answer. It is decided after the case's own
 * authority, which answers exactly as it always did.
 */
export type CaseReadRefusal =
  | 'case_absent'
  | 'case_unproven'
  | 'case_not_readable'
  | ChallengeProofRefusal
  | 'verification_absent'
  | 'verification_mismatch'
  | 'issuance_unresolved'
  | 'resource_absent'
  | 'resource_mismatch'
  | 'owner_mismatch'
  | 'directory_unavailable'
  | 'subject_shared'
  | 'subject_mismatch'
  | 'audit_incomplete';

/**
 * How the conversation's own presentation address carried this read.
 *
 * `registered_holder` is an address the trusted directory names exactly one subject for, and that
 * subject is the verification's. `unregistered_private` is an address nobody is registered at: the
 * conversation's own generated, deliberately private address, which is carried by the durable link of
 * this exact case, channel and address instead. Neither is inferred from a stored string.
 */
export type CaseAddressBinding = 'registered_holder' | 'unregistered_private';

/** The exact facts one read authority is decided from. */
export interface CaseReadFacts {
  readonly companyId: string;
  /** The conversation's own stored private address: the exact presented address. */
  readonly address: string;
  readonly caseId: string | null;
  readonly serviceCase: {
    readonly companyId: string;
    readonly caseId: string;
    readonly status: CaseStatus;
    readonly workflow: Workflow;
    readonly linkedChannels: readonly CaseLinkedChannel[];
  } | null;
  readonly origin: {
    readonly origin: string;
    readonly classification: string;
    readonly capability: string;
  } | null;
  /** The subjects the trusted directory names for exactly this address, or null if it did not answer. */
  readonly directorySubjects: readonly string[] | null;
  /**
   * The trusted directory's current description of the resource the verification was scoped to, or
   * null if it did not answer. `not_found` is an answer, and a refusal: the resource is gone.
   */
  readonly directoryResource: ResourceLookup | null;
  /** The challenge of this conversation's own issuance, or null when none was activated. */
  readonly challenge: ConversationChallengeState | null;
  /**
   * This conversation's own terminal issuance that ended before it activated, or null.
   *
   * It is the only fact a challenge that never activated has: no verification record, proof scope,
   * slot or completion exists for it. It carries the exact lifecycle identity and the terminal
   * instants, and nothing a caller could present as a proof.
   */
  readonly terminalIssuance: TerminalUnactivatedIssuance | null;
  /**
   * Whether this conversation's own issuance could not be resolved into a fact or a stage at all.
   *
   * It is the one integrity fact of this read: an activation whose required record does not resolve,
   * an ambiguity of exact candidates, a stored row shape this release cannot classify, or an
   * activation this read could not read again as this intent's own challenge. None of them is a stage,
   * so nothing is classified from them and the caller answers its own bounded unavailability.
   *
   * It is never inferred from an optional row: a slot the provider may still answer, a completion the
   * app still owes and a retired provider route are all legitimately outstanding or already spent, and
   * each of them keeps its own ordinary answer.
   */
  readonly issuanceUnresolved: boolean;
  /** The verification record this conversation's own challenge names, or null. */
  readonly verification: Verification | null;
  /** The completion of this challenge's success, or null. */
  readonly completion: Pick<ApiProofCompletion, 'state'> | null;
  /** The instant this read is judged at, read beside the rows. */
  readonly at: Date;
}

/**
 * The proof state of the conversation's own challenge, as every stage judges it.
 *
 * It is the challenge's *persisted* stage — the issuance intent's own state, the status of the
 * verification record that intent activated, the one slot that may still be waiting and the canonical
 * deadline read beside them — and nothing else. A case that was never proved, a resource the directory
 * no longer names or an address that belongs to somebody else says nothing about it, so this is never
 * inferred from an authority refusal.
 *
 * The five states are exactly the contract's own vocabulary of a challenge that has not been answered
 * yet: `issuing` (nothing committed or nothing published yet), `answerable` (a live, published
 * challenge), `checking` (work the provider may still settle, or a success still owed its audit),
 * and the two terminal states no fresh proof can be requested on — `expired` (its window closed) and
 * `locked` (it ended without success, or its intent was withheld).
 *
 * There is no sixth state: an issuance this read could not resolve into a fact or a stage is refused
 * as `issuance_unresolved` and carries no proof state at all, so no caller can read an unknown stage
 * out of rows nobody classified.
 */
export type ChallengeProofState = 'issuing' | 'answerable' | 'checking' | 'expired' | 'locked';

/** The two terminal proof states: the challenge is over and cannot be issued again. */
export type TerminalChallengeProofState = Extract<ChallengeProofState, 'expired' | 'locked'>;

/** Whether a proof state is terminal: the challenge can take no fresh proof. */
export function isTerminalChallengeProof(
  state: ChallengeProofState,
): state is TerminalChallengeProofState {
  return state === 'expired' || state === 'locked';
}

/**
 * The terminal state the issuance intent reached, or null while it may still carry a challenge.
 *
 * An intent that expired or was withheld by its issuance stage stopped before it could be answered, so
 * it may legitimately have activated no verification record at all. It is terminal all the same.
 */
function terminalIssuanceState(
  state: ConversationChallengeIssuanceState,
): TerminalChallengeProofState | null {
  if (state === 'expired') return 'expired';
  if (state === 'unavailable') return 'locked';
  return null;
}

/**
 * Classify one conversation's challenge from its own committed rows.
 *
 * The order is fixed by what may still move: work in flight is `checking` before any terminal read of
 * the intent, so a success owed its audit or a slot the provider may still answer is never called over;
 * the terminal stage the intent or its record reached comes next, which is asked of a succeeded record
 * too — a success whose intent is over or whose canonical deadline has passed can no longer carry this
 * turn, so it is reported as the terminal state it actually reached rather than as still being decided;
 * and only a challenge that is still live, activated and published can be `answerable`, judged against
 * the canonical deadline sampled after the caller took its locks.
 *
 * A conversation that activated nothing is read from its own issuance lifecycle instead. One that
 * ended before activation — expired, or withheld by its issuance stage — is over: it is the terminal
 * state it reached, even though there is no record, slot or completion to describe. Only a
 * conversation whose issuance has not ended is still `issuing`, which is the issuance stage's next
 * step rather than a proof anybody may present.
 */
export function challengeProofState(facts: {
  readonly challenge: ConversationChallengeState | null;
  readonly terminalIssuance: TerminalUnactivatedIssuance | null;
  readonly completionState: ApiProofCompletion['state'] | null;
  readonly at: Date;
}): ChallengeProofState {
  const { challenge, terminalIssuance, completionState, at } = facts;
  if (challenge === null) {
    // No activated challenge: its own committed issuance is the only row that can describe it. A
    // terminal one has already ended, whatever else the conversation no longer has; with no such
    // fact the issuance stage still owns the next step.
    if (terminalIssuance === null) return 'issuing';
    return terminalIssuance.state === 'expired' ? 'expired' : 'locked';
  }
  if (completionState === 'outstanding') return 'checking';
  if (challenge.pendingReservationId !== null) return 'checking';
  if (challenge.verificationStatus === 'succeeded') {
    // A success is only work in flight while it can still authorize the next turn. One whose own
    // issuance ended, or whose canonical deadline — the earliest of the intent's, the record's and the
    // proof scope's — has passed, is over whatever its record's status still says.
    const over = terminalIssuanceState(challenge.issuanceState);
    if (over !== null) return over;
    if (at.getTime() >= challenge.expiresAt.getTime()) return 'expired';
    return 'checking';
  }
  if (challenge.issuanceState === 'expired' || challenge.verificationStatus === 'expired') {
    return 'expired';
  }
  if (challenge.issuanceState === 'unavailable') return 'locked';
  if (challenge.verificationStatus === 'locked') return 'locked';
  if (challenge.verificationStatus === 'failed' || challenge.verificationStatus === 'abandoned') {
    return 'locked';
  }
  // Only an activated, published challenge can be answered, and one past its canonical deadline is
  // never answerable.
  if (
    challenge.issuanceState !== 'active' ||
    challenge.activatedAt === null ||
    challenge.promptedAt === null
  ) {
    return 'issuing';
  }
  if (at.getTime() >= challenge.expiresAt.getTime()) return 'expired';
  return 'answerable';
}

/**
 * Whether a refusal is about the challenge's own proof rather than about authority that was lost.
 *
 * The distinction is the one the State projection already draws: a link that a completed verification
 * has not written yet, a record that has not completed, lapsed or can no longer be applied, and an own
 * issuance that ended before it ever activated a record are the ordinary course of a challenge. Every
 * other refusal — a case that is gone, unproven or no longer readable, a resource the directory no
 * longer names, an owner or an address that is somebody else's — is authority this read has lost, and
 * says nothing about the challenge. The one integrity refusal, `issuance_unresolved`, is neither: it is
 * not a proof refusal either, so no stage is reported beside it.
 */
export function isChallengeProofRefusal(reason: CaseReadRefusal): reason is ChallengeProofRefusal {
  return (
    reason === 'link_absent' ||
    reason === 'link_mismatch' ||
    reason === 'verification_pending' ||
    reason === 'verification_unissued' ||
    reason === 'verification_lapsed' ||
    reason === 'verification_unusable'
  );
}

/** The authority of one attached read: the identities it proved, and nothing a caller may act on. */
export type CaseReadDecision =
  | {
      readonly ok: true;
      readonly caseId: string;
      readonly verificationId: string;
      /**
       * The exact internal resource reference the proved record was scoped to.
       *
       * It is what a read-only fact about that resource is scoped by, so a caller never has to name a
       * resource of its own. It is never projected to a State, a page, a model or a reply.
       */
      readonly resourceId: string;
      /** The subject the verification names, which the directory's current resource is owned by. */
      readonly subjectActorId: string;
      readonly challenge: ConversationChallengeState;
      readonly completionState: ApiProofCompletion['state'];
      readonly addressBinding: CaseAddressBinding;
    }
  | {
      readonly kind: 'challenge_proof';
      readonly ok: false;
      /** The proof refusal, one of the challenge's own rather than authority this read lost. */
      readonly reason: ChallengeProofRefusal;
      /**
       * The challenge's own proof state beside the refusal, classified by the shared rule above.
       *
       * It is what lets a caller tell a challenge that is over from authority that was lost: the
       * reason names which check refused, and this names the stage the conversation's own challenge
       * had reached when it did. It is one of the five stages and never a name for uncertainty, which
       * is why it exists only on this member.
       */
      readonly proofState: ChallengeProofState;
    }
  | {
      readonly kind: 'issuance_unresolved';
      readonly ok: false;
      /** The one integrity answer: an issuance this read could not resolve into a fact or a stage. */
      readonly reason: 'issuance_unresolved';
    }
  | {
      readonly kind: 'lost_authority';
      readonly ok: false;
      /**
       * Authority this read has lost: the case, the address, the record or the resource.
       *
       * It carries no proof state at all, so a caller cannot describe a stage this read did not
       * classify, and the State projection suppresses the state rather than reporting one.
       */
      readonly reason: Exclude<CaseReadRefusal, ChallengeProofRefusal | 'issuance_unresolved'>;
    };

/** One instant, as the identity rules read it. */
function instant(at: Date): string {
  return at.toISOString();
}

/**
 * The read actor of one completed verification: the subject it established, with `read` on exactly
 * the resource it was scoped to and nothing else.
 *
 * `mintVerifiedActor` is the shared constructor of a verified customer actor, but it grants the
 * permission each of the record's actions implies — a `booking.update` record would mint `write`. A
 * read is not a mutation, and presenting a conversation is not authority to change a booking, so the
 * grant is narrowed here to the read it actually needs. The actor stays internal: it is used to decide
 * this read and is never projected to a State or a page.
 */
function readOnlyVerifiedActor(verification: Verification): AuthenticatedActor {
  const actor = mintVerifiedActor({
    verification,
    authenticatedAt: verification.completedAt ?? verification.expiresAt,
  });
  return {
    ...actor,
    authorities: actor.authorities.map((authority) => ({
      ...authority,
      permissions: [READ_PERMISSION],
    })),
  };
}

/** The read authority's own refusal for one denial the identity rules answer with. */
function refusalOfDenial(reason: ResumeDenialReason): CaseReadRefusal {
  switch (reason) {
    case 'verification_missing':
    case 'verification_not_found':
      return 'verification_absent';
    case 'verification_pending':
      return 'verification_pending';
    case 'verification_expired':
      return 'verification_lapsed';
    case 'case_not_found':
      return 'case_absent';
    case 'channel_not_bound':
      return 'link_mismatch';
    case 'company_mismatch':
    case 'case_mismatch':
    case 'workflow_mismatch':
    case 'resource_type_mismatch':
    case 'resource_mismatch':
    case 'action_not_in_scope':
    case 'verification_mismatch':
      return 'verification_mismatch';
    case 'verification_failed':
    case 'verification_abandoned':
    case 'verification_not_started':
    case 'attempts_exhausted':
    case 'subject_mismatch':
    case 'contact_evidence_only':
    case 'authority_missing':
    case 'shared_contact':
      return 'verification_unusable';
  }
}

/**
 * Whether the record an activated challenge requires resolves to exactly this company, case and
 * verification.
 *
 * The activation writes the record in the same transaction in which it activates, so the record this
 * challenge names is not an optional row: one that is missing, or one of another company, another case
 * or another verification, is history this read cannot resolve — never a proof that has not completed
 * and never a terminal stage. It is one rule because the decision and the reads that feed it both have
 * to answer the same question the same way.
 */
function verificationResolves(facts: {
  readonly companyId: string;
  readonly caseId: string;
  readonly challenge: ConversationChallengeState;
  readonly verification: Verification | null;
}): boolean {
  const { verification } = facts;
  return (
    verification !== null &&
    verification.companyId === facts.companyId &&
    verification.caseId === facts.caseId &&
    verification.verificationId === facts.challenge.verificationId
  );
}

/**
 * The rules, in the order they fail closed.
 *
 * The order matters as much as the rules: the case has to exist and be this composition's own before
 * its origin is judged, the origin before its challenge, and the challenge before the record it names.
 * The *target* is proved next — the resource that record was scoped to, as the trusted directory
 * describes it now, and the exact presentation address — and only then the durable link of that same
 * case, channel and address and the record's own binding. A challenge that has not completed yet can
 * therefore never be described, hinted or answered for a target its subject does not currently own. A
 * caller cannot distinguish "this case is someone else's" from "this case has not completed its proof"
 * by any status it is told, and a shared address is refused as a factor rather than used.
 */
export function decideCaseRead(facts: CaseReadFacts): CaseReadDecision {
  const { caseId } = facts;
  // A proof refusal reports the challenge's own state beside its reason, classified once by the shared
  // rule the send, the State projection and the page all read; every other refusal reports none, so no
  // caller can describe a stage this decision did not classify.
  const refuse = (reason: CaseReadRefusal): CaseReadDecision => {
    if (reason === 'issuance_unresolved') return { ok: false, kind: 'issuance_unresolved', reason };
    if (isChallengeProofRefusal(reason)) {
      return {
        ok: false,
        kind: 'challenge_proof',
        reason,
        proofState: challengeProofState({
          challenge: facts.challenge,
          terminalIssuance: facts.terminalIssuance,
          completionState: facts.completion === null ? null : facts.completion.state,
          at: facts.at,
        }),
      };
    }
    return { ok: false, kind: 'lost_authority', reason };
  };
  if (caseId === null) return refuse('case_absent');

  const serviceCase = facts.serviceCase;
  if (serviceCase === null) return refuse('case_absent');
  if (serviceCase.companyId !== facts.companyId || serviceCase.caseId !== caseId) {
    return refuse('case_absent');
  }

  const origin = facts.origin;
  if (
    origin === null ||
    origin.origin !== 'conversations_v1' ||
    origin.classification !== 'proven' ||
    origin.capability !== 'read_and_handoff'
  ) {
    return refuse('case_unproven');
  }
  if (!READABLE_CASE_STATUSES.has(serviceCase.status)) {
    return refuse('case_not_readable');
  }

  // An own issuance this read could not resolve into a fact or a stage is not a stage at all: there is
  // nothing committed to classify, so the refusal is the inconsistency itself and claims no proof
  // state. It is answered after the case's own authority above, because a case that is gone, unproven or
  // no longer readable answers exactly as it always did.
  if (facts.issuanceUnresolved) {
    return refuse('issuance_unresolved');
  }

  // No challenge activated yet is the issuance stage's own next step, which is a pending proof and not
  // a lost authority; a challenge of another case is a record this read cannot describe at all.
  //
  // An issuance that ended before it activated is the exception: it never wrote a record, so this is
  // the only row that describes it, and `verification_unissued` is the challenge's own terminal proof
  // beside the terminal stage the fact carries — never an invented proof and never a 403 that would
  // invite a fresh attempt the authority has already withheld.
  const challenge = facts.challenge;
  if (challenge === null) {
    return refuse(facts.terminalIssuance === null ? 'verification_pending' : 'verification_unissued');
  }
  if (challenge.caseId !== caseId) return refuse('verification_absent');

  // The challenge read proves this intent activated, and the activation writes its record in the same
  // transaction: a challenge whose own record this read cannot resolve to exactly this company, case
  // and verification is inconsistent history, not a proof that has not completed and not a terminal
  // one — neither answer may be inferred from a relation that is required and missing.
  const verification = facts.verification;
  if (
    verification === null ||
    !verificationResolves({ companyId: facts.companyId, caseId, challenge, verification })
  ) {
    return refuse('issuance_unresolved');
  }

  // The fixed scope: the record has to be for the kind of resource and the action this case's own
  // workflow implies. A record of another workflow, resource kind or action is not this case's proof.
  const resourceType = WORKFLOW_RESOURCE_TYPE[serviceCase.workflow];
  const action = WORKFLOW_ACTION[serviceCase.workflow];
  if (
    verification.workflow !== serviceCase.workflow ||
    verification.scope.resourceType !== resourceType ||
    !verification.scope.actions.includes(action)
  ) {
    return refuse('verification_mismatch');
  }

  // The trusted directory's *current* answer about exactly that resource: it has to exist in this
  // company, be the resource the record names, and be owned by exactly the one subject the record
  // established. An empty or absent answer grants nothing; a shared one is a factor, not an owner.
  const resource = facts.directoryResource;
  if (resource === null) return refuse('directory_unavailable');
  if (resource.kind === 'not_found') return refuse('resource_absent');
  const ownership = resource.ownership;
  if (
    ownership.companyId !== facts.companyId ||
    ownership.resourceType !== resourceType ||
    ownership.resourceId !== verification.scope.resourceId
  ) {
    return refuse('resource_mismatch');
  }
  const owners = [...new Set(ownership.ownerActorIds)];
  if (owners.length !== 1 || owners[0] !== verification.subjectActorId) {
    return refuse('owner_mismatch');
  }

  // The presentation address, judged by the legacy rule: more than one holder is shared and refused,
  // one holder has to be this verification's subject, and no holder is the conversation's own private
  // address — carried below by the durable link of this exact case, channel and address and by the
  // record's own completed binding.
  const subjects = facts.directorySubjects;
  if (subjects === null) return refuse('directory_unavailable');
  const distinct = [...new Set(subjects)];
  if (distinct.length > 1) return refuse('subject_shared');
  if (distinct.length === 1 && distinct[0] !== verification.subjectActorId) {
    return refuse('subject_mismatch');
  }
  const addressBinding: CaseAddressBinding =
    distinct.length === 1 ? 'registered_holder' : 'unregistered_private';

  // The durable link of exactly this conversation's stored address, proved *after* the current target
  // and the address itself: the link is written only by a completed verification, so its absence is
  // the ordinary "not finished yet" answer, and it is never a substitute for the target above. A link
  // of another address of the same customer is not this conversation's, and no address-only adoption
  // reads one for it; a link naming another verification is not this challenge's.
  const link = serviceCase.linkedChannels.find(
    (entry) => entry.channelAddress.channel === CHANNEL && entry.channelAddress.address === facts.address,
  );
  if (link === undefined) return refuse('link_absent');
  if (link.verificationId !== challenge.verificationId) {
    return refuse('link_mismatch');
  }

  // The record's own binding, by the identity service's rule: this company, case, workflow, exact
  // resource and action, its status and its live window at this instant. A record that has not
  // completed answers `verification_pending`, which is the challenge's own state and not a loss.
  const at = instant(facts.at);
  const requirement = {
    companyId: facts.companyId,
    caseId,
    workflow: serviceCase.workflow,
    resourceType,
    resourceId: verification.scope.resourceId,
    action,
  } as const;
  const binding = evaluateScopedResumeBinding(verification, requirement, at);
  if (binding !== null) {
    if (binding.kind === 'verification_required') return refuse('verification_pending');
    if (binding.kind === 'denied') return refuse(refusalOfDenial(binding.reason));
    // `resumed` is the rule's allowed answer, so it cannot appear here; failing closed if it ever does
    // is the only safe reading of a shape this decision does not understand.
    return refuse('verification_unusable');
  }

  // The read grant itself, on an actor that holds `read` on exactly this resource and no write the
  // record's action would have implied. It repeats the binding on purpose: a read that is disclosed
  // has to pass the same rule the final reply will.
  const access = evaluateScopedAccess({
    actor: readOnlyVerifiedActor(verification),
    verification,
    requirement,
    permission: READ_PERMISSION,
    at,
  });
  if (!access.allowed) return refuse(refusalOfDenial(access.reason));

  // The completed identity audit: the proof path's own completion is what makes identity *audited*
  // rather than merely stated, so an outstanding one is not verified access yet.
  const completion = facts.completion;
  if (completion === null || completion.state !== 'completed') {
    return refuse('audit_incomplete');
  }
  return {
    ok: true,
    caseId,
    verificationId: verification.verificationId,
    subjectActorId: verification.subjectActorId,
    /**
     * The exact internal resource reference this read's own record was scoped to.
     *
     * It is the resource the decision above already proved — not a value a caller names — and it stays
     * internal: it is what lets a caller read a fact *about that resource* under this authority, and it is
     * never projected to a State, a page, a model or a reply.
     */
    resourceId: verification.scope.resourceId,
    challenge,
    completionState: completion.state,
    addressBinding,
  };
}

/**
 * The host of one attached read: the conversation the lock proved.
 *
 * The conversation id travels with the address, the case, the principal and the owner so every read is
 * scoped to exactly this conversation — never to an address or a case a caller could name. The tenant
 * tuple is the conversation's own admission identity: it was created under that principal and owner at
 * that private address.
 */
export interface CaseReadHost {
  readonly companyId: string;
  readonly conversationId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
  readonly caseId: string | null;
}

/** The host of one conversation row, from the row a caller already holds under its own locks. */
export function caseReadHostOf(conversation: IntakeConversation): CaseReadHost {
  return {
    companyId: conversation.companyId,
    conversationId: conversation.conversationId,
    principalId: conversation.principalId,
    ownerId: conversation.ownerId,
    address: conversation.address,
    caseId: conversation.caseId,
  };
}

/**
 * What one observation of a conversation's own issuance says.
 *
 * The three answers are structurally exclusive: an activated challenge, the never-activated terminal
 * fact, or the fact that neither could be resolved. A read that observed nothing at all is none of
 * them — `challenge` and `terminalIssuance` are null and `unresolved` is false, which is the issuance
 * stage's own next step.
 */
export interface ChallengeObservation {
  /** This conversation's own activated challenge, or null when none is readable. */
  readonly challenge: ConversationChallengeState | null;
  /** The never-activated terminal issuance its own row describes, or null. */
  readonly terminalIssuance: TerminalUnactivatedIssuance | null;
  /** Whether the issuance could not be resolved into a fact or a stage at all. */
  readonly unresolved: boolean;
}

/**
 * Observe one conversation's own issuance, once.
 *
 * The challenge read describes an activated issuance and nothing else, so a read that answers nothing is
 * checked against the conversation's own lifecycle row — scoped by the identities the caller already
 * holds, and never by a value a caller could name:
 *
 *  * a never-activated terminal intent is that terminal fact;
 *  * a live `prepared` or `contacting` issuance, or no row at all, is genuinely still the issuance
 *    stage's next step, so nothing is reported and nothing is claimed;
 *  * an activation whose required record joined is work newer than the challenge read, so the challenge
 *    is read exactly once more — bounded, and correlated to the intent's own case, admitted message and
 *    verification id, because neither an activation of another case nor another same-case activation is
 *    the one this conversation's own row proves;
 *  * an activation whose required record did not join, an ambiguity of exact candidates, a row shape
 *    this release cannot classify, and an activation whose challenge is still not readable — or is not
 *    this intent's own challenge — on that one retry are all `unresolved`: none of them is a stage, so
 *    no caller classifies anything from them.
 *
 * Both the shared read authority and the worker's first-case branch ask this same question here, so a
 * decision about an issuance is taken in one place instead of re-derived per caller.
 */
export async function observeConversationChallenge(
  tx: ConciergeTransactionScope,
  host: CaseReadHost,
): Promise<ChallengeObservation> {
  const lookup = {
    companyId: host.companyId,
    conversationId: host.conversationId,
  } as const;
  const challenge = await tx.proof.readConversationChallenge(lookup);
  // An activation is described by the challenge read itself; a conversation that names no case has
  // issued nothing, so there is no lifecycle row to ask about.
  if (challenge !== null || host.caseId === null) {
    return { challenge, terminalIssuance: null, unresolved: false };
  }

  const issuance = await tx.issuance.readUnactivatedIssuance({
    companyId: host.companyId,
    conversationId: host.conversationId,
    caseId: host.caseId,
    principalId: host.principalId,
    ownerId: host.ownerId,
    address: host.address,
  });
  switch (issuance.kind) {
    case 'terminal':
      return { challenge: null, terminalIssuance: issuance.issuance, unresolved: false };
    case 'activated_with_history': {
      // The activation committed between the challenge read and the lifecycle read. Its required record
      // is there now, so the challenge is read exactly once more rather than being called missing — and
      // the challenge the read answers now has to be *this intent's own*: the same case the fallback
      // proved, the same admitted message the intent was prepared for, and the same verification id the
      // intent names. Correlation by the case alone would describe a sibling activation of the case as
      // this conversation's own issuance, so an absent re-read or one naming a different same-case
      // identity is history this read could not resolve.
      const reread = await tx.proof.readConversationChallenge(lookup);
      if (
        reread === null ||
        reread.caseId !== host.caseId ||
        reread.clientMessageId !== issuance.clientMessageId ||
        reread.verificationId !== issuance.verificationId
      ) {
        return { challenge: null, terminalIssuance: null, unresolved: true };
      }
      return { challenge: reread, terminalIssuance: null, unresolved: false };
    }
    case 'activated_without_history':
    case 'ambiguous':
    case 'unresolved':
      return { challenge: null, terminalIssuance: null, unresolved: true };
    case 'absent':
    case 'pending':
      // No row at all, or one the issuance stage still owns: the ordinary unanswered challenge.
      return { challenge: null, terminalIssuance: null, unresolved: false };
  }
}

/** The reads one authority needs, all of them inside the caller's transaction and none of them locked. */
export async function readCaseReadAuthority(
  tx: ConciergeTransactionScope,
  directory: ResourceDirectoryPort,
  host: CaseReadHost,
  at: Date,
): Promise<CaseReadDecision> {
  // A conversation that names no case has issued nothing, so no challenge exists to classify: the
  // refusal is the absent case itself.
  if (host.caseId === null) return { ok: false, kind: 'lost_authority', reason: 'case_absent' };
  const caseId = host.caseId;

  const serviceCase = await tx.cases.findById(host.companyId, caseId);
  const origin = serviceCase === null ? null : await tx.origin.read(host.companyId, caseId);
  // The conversation's own issuance, observed once: its challenge, the never-activated terminal fact it
  // has instead of one, or the fact that neither could be resolved.
  const observed = await observeConversationChallenge(tx, host);
  const challenge = observed.challenge;
  const verification =
    challenge === null ? null : await tx.verifications.findById(host.companyId, challenge.verificationId);

  // Everything the decision needs that is not an optional read. The two returns below differ only in the
  // rows that may be skipped, so the facts they are decided from are built in one place.
  const base: Omit<
    CaseReadFacts,
    'issuanceUnresolved' | 'completion' | 'directoryResource' | 'directorySubjects'
  > = {
    companyId: host.companyId,
    address: host.address,
    caseId,
    serviceCase:
      serviceCase === null
        ? null
        : {
            companyId: serviceCase.companyId,
            caseId: serviceCase.caseId,
            status: serviceCase.status,
            workflow: serviceCase.workflow,
            linkedChannels: serviceCase.linkedChannels,
          },
    origin,
    challenge,
    terminalIssuance: observed.terminalIssuance,
    verification,
    at,
  };

  // An issuance this read could not resolve, and an activated challenge whose own record does not
  // resolve to exactly this company, case and verification, are both decided here — before any optional
  // row is read: no completion, no proof hint and no directory call, so nothing is described for rows
  // nobody classified. The case's own authority still answers first, because the decision is taken from
  // the facts and orders those checks before this one.
  const unresolvedRecord =
    challenge !== null &&
    challenge.caseId === caseId &&
    !verificationResolves({ companyId: host.companyId, caseId, challenge, verification });
  if (observed.unresolved || unresolvedRecord) {
    return decideCaseRead({
      ...base,
      issuanceUnresolved: true,
      completion: null,
      directoryResource: null,
      directorySubjects: null,
    });
  }

  const completion =
    challenge === null
      ? null
      : await tx.proof.readCompletion({
          companyId: host.companyId,
          conversationId: host.conversationId,
          clientMessageId: challenge.clientMessageId,
          challengeAlias: challenge.challengeAlias,
        });

  // The directory is asked last, on the exact records above: the resource this challenge's own record
  // was scoped to, and the exact address the conversation stores. A directory that throws is a
  // refusal, never an assumed subject or an assumed owner.
  let directoryResource: ResourceLookup | null;
  let directorySubjects: readonly string[] | null;
  if (serviceCase === null || verification === null) {
    // Nothing to describe and no record to bind: the decision above refuses on the rows already read,
    // so the directory is not asked at all.
    directoryResource = null;
    directorySubjects = null;
  } else {
    try {
      directoryResource = await directory.describe({
        companyId: host.companyId,
        resourceType: verification.scope.resourceType,
        resourceId: verification.scope.resourceId,
      });
    } catch {
      directoryResource = null;
    }
    try {
      directorySubjects = await directory.subjectsForContact({
        companyId: host.companyId,
        channelAddress: { channel: CHANNEL, address: host.address },
      });
    } catch {
      directorySubjects = null;
    }
  }

  return decideCaseRead({
    ...base,
    issuanceUnresolved: false,
    completion: completion === null ? null : { state: completion.state },
    directoryResource,
    directorySubjects,
  });
}

/**
 * The paired helper every caller should use: the conversation's own identities, then the authority.
 *
 * It exists so a caller — this projection today, the final reply later — cannot pass a host that names
 * one conversation and read another conversation's challenge.
 */
export async function readConversationCaseAuthority(
  tx: ConciergeTransactionScope,
  directory: ResourceDirectoryPort,
  input: { readonly conversation: IntakeConversation; readonly at: Date },
): Promise<CaseReadDecision> {
  return readCaseReadAuthority(tx, directory, caseReadHostOf(input.conversation), input.at);
}
