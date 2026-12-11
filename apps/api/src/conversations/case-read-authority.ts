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
 * Why an attached case read was refused. Internal telemetry, never a wire field.
 *
 * The names separate the two very different situations a refusal can mean, because the State
 * projection answers them differently: `verification_pending` and the two link refusals are the
 * ordinary course of a challenge that has not completed yet, while every other refusal is authority
 * this read has *lost* and must therefore suppress rather than describe.
 */
export type CaseReadRefusal =
  | 'case_absent'
  | 'case_unproven'
  | 'case_not_readable'
  | 'link_absent'
  | 'link_mismatch'
  | 'verification_absent'
  | 'verification_unissued'
  | 'verification_mismatch'
  | 'verification_pending'
  | 'verification_lapsed'
  | 'verification_unusable'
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
 * says nothing about the challenge.
 */
export function isChallengeProofRefusal(reason: CaseReadRefusal): boolean {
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
      readonly ok: false;
      readonly reason: CaseReadRefusal;
      /**
       * The challenge's own proof state beside the refusal, classified by the shared rule above.
       *
       * It is what lets a caller tell a challenge that is over from authority that was lost: the
       * reason names which check refused, and this names the stage the conversation's own challenge
       * had reached when it did.
       */
      readonly proofState: ChallengeProofState;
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
  // Every refusal reports the challenge's own proof state beside its reason, classified once by the
  // shared rule the send, the State projection and the page all read.
  const refuse = (reason: CaseReadRefusal): CaseReadDecision => ({
    ok: false,
    reason,
    proofState: challengeProofState({
      challenge: facts.challenge,
      terminalIssuance: facts.terminalIssuance,
      completionState: facts.completion === null ? null : facts.completion.state,
      at: facts.at,
    }),
  });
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

  const verification = facts.verification;
  if (verification === null) {
    // Nothing was activated under this exact challenge. That is the challenge's own terminal proof when
    // its own intent already ended — an intent that expired or was withheld never wrote a record — and
    // otherwise the ordinary "not activated yet" answer. A record of another company, case or
    // verification is judged by the check below and stays ordinary lost authority.
    return refuse(
      terminalIssuanceState(challenge.issuanceState) === null
        ? 'verification_absent'
        : 'verification_unissued',
    );
  }
  if (
    verification.companyId !== facts.companyId ||
    verification.caseId !== caseId ||
    verification.verificationId !== challenge.verificationId
  ) {
    return refuse('verification_absent');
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

/** The reads one authority needs, all of them inside the caller's transaction and none of them locked. */
export async function readCaseReadAuthority(
  tx: ConciergeTransactionScope,
  directory: ResourceDirectoryPort,
  host: CaseReadHost,
  at: Date,
): Promise<CaseReadDecision> {
  // A conversation that names no case has issued nothing, so no challenge exists to classify: the
  // refusal is the absent case itself and the proof state is the empty one.
  if (host.caseId === null) return { ok: false, reason: 'case_absent', proofState: 'issuing' };

  const serviceCase = await tx.cases.findById(host.companyId, host.caseId);
  const origin = serviceCase === null ? null : await tx.origin.read(host.companyId, host.caseId);
  const challenge = await tx.proof.readConversationChallenge({
    companyId: host.companyId,
    conversationId: host.conversationId,
  });
  // A challenge that never activated wrote no verification, scope, slot or completion, so the
  // conversation's own committed issuance is the only row that can describe it. That read is asked
  // only when nothing activated, and only for the exact identities this host holds: the narrow
  // terminal, never-activated fact — the intent's lifecycle identity and its terminal instants, with
  // no public alias, submission, verification or handle, because the row has none.
  const terminalIssuance =
    challenge === null
      ? await tx.issuance.readTerminalUnactivatedIssuance({
          companyId: host.companyId,
          conversationId: host.conversationId,
          caseId: host.caseId,
          principalId: host.principalId,
          ownerId: host.ownerId,
          address: host.address,
        })
      : null;

  const verification =
    challenge === null ? null : await tx.verifications.findById(host.companyId, challenge.verificationId);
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
    companyId: host.companyId,
    address: host.address,
    caseId: host.caseId,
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
    directorySubjects,
    directoryResource,
    challenge,
    terminalIssuance,
    verification,
    completion: completion === null ? null : { state: completion.state },
    at,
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
  return readCaseReadAuthority(
    tx,
    directory,
    {
      companyId: input.conversation.companyId,
      conversationId: input.conversation.conversationId,
      principalId: input.conversation.principalId,
      ownerId: input.conversation.ownerId,
      address: input.conversation.address,
      caseId: input.conversation.caseId,
    },
    input.at,
  );
}
