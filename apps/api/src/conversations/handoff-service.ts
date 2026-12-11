import {
  isConciergePersistenceError,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type IntakeConversation,
  type IntakeKid,
  type IntakePrincipal,
} from '@teekirol/db';

import type { ResourceDirectoryPort } from '../cases/ports.js';
import { HandoffIntakeService } from '../handoffs/handoff-intake.service.js';
import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import { readConversationCaseAuthority, type CaseReadDecision } from './case-read-authority.js';
import { isCanonicalUuidV4 } from './identifiers.js';
import type { SubjectBinding } from './keyring.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import {
  conversationFailure,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import type { ConversationHandoffHint } from './read-service.js';

/**
 * The authorized handoff request of one conversation.
 *
 * One request is decided in one transaction, in the same order every other mounted operation uses:
 * the authenticator's three checks for the `handoff` operation — which needs the live read *and* send
 * scopes — then C as a path identifier, then the caller's own rows. The principal, its kid, the exact
 * subject owner the presented aliases resolve and C are re-read under their row locks, and both
 * required scopes, the conversation's lifetime and its owner are judged on those rows at the instant
 * read beside them, so a grant, a lifetime or an ownership that ended while this call waited for its
 * locks is never answered from a pre-transaction snapshot.
 *
 * Only then is the resource itself judged, in the store's own lock order: the conversation's case
 * (the tenant case anchor, then its immutable origin) is locked, and the shared case authority is
 * re-proved on that lock — the case, its origin, this conversation's own challenge and record, the
 * trusted directory's current description of the exact resource and of the exact presented address,
 * the durable link of that case, channel and address, and the completed identity audit. A case that
 * is not currently proven is the contract's one `403 verification_required`; a directory that did not
 * answer is a bounded `503`, because an outage is not a statement about this caller.
 *
 * The queue fact itself is the ordinary handoff intake's, called inside this transaction with the
 * subject actor the proved record names: one `requested` handoff with fixed, bounded summary fields,
 * its exact audit event and the case's `awaiting_operator` status commit together, or none of them do.
 * No stored text, no case document, no model and no provider is involved anywhere on this path, and
 * the answer carries the persisted status and nothing else — never the handoff record's own identity.
 *
 * The last step is the same decision once more at a fresh instant, with the effect written but not yet
 * committed: an authority that ended in the meantime throws, so the queue item, its audit event and
 * the case status roll back together with the refusal instead of committing behind a grant that is
 * gone.
 */

/** The two scopes one handoff needs, judged on the locked rows rather than on the presented token. */
const READ_SCOPE = 'conversations_read' as const;
const SEND_SCOPE = 'conversations_send' as const;

/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

/** One handoff request, as the operation's own headers and path arrive. */
export interface ConversationHandoffRequestParams {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
}

/**
 * The 200 of a queued request: exactly the persisted status, the same shape a State reports.
 *
 * The row's identity, its instants and anything an operator or the intake behind it recorded stay in
 * the store. There is no body to build and no reference to hand out: this is the programmatic outcome
 * of a request that committed, and a transport renders its status verbatim.
 */
export interface ConversationHandoffRequested {
  readonly ok: true;
  readonly kind: 'handoff';
  /** The internal outcome status: a transport would answer 200 with `handoff` as its body. */
  readonly status: 200;
  readonly handoff: ConversationHandoffHint;
}

export type ConversationHandoffOutcome = ConversationHandoffRequested | ConversationFailure;

export interface ConversationHandoffServiceOptions {
  readonly store: ConciergeStore;
  readonly authenticator: ConversationAuthenticator;
  /**
   * The composition's real trusted directory: the same instance the authorized read proves the case,
   * its resource and the exact address against, so a request cannot be judged against another one.
   */
  readonly directory: ResourceDirectoryPort;
  /** The injected server clock: the locked rows are judged against it, never against a caller's. */
  readonly now?: () => Date;
}

/** The authenticated half of a request: one tuple, the owner its aliases resolve, and one C. */
interface HandoffInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
}

/** The authority one proved case has: the identities the shared decision established. */
type ProvenCaseAuthority = Extract<CaseReadDecision, { readonly ok: true }>;

export class ConversationHandoffService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly directory: ResourceDirectoryPort;
  private readonly now: () => Date;

  constructor(options: ConversationHandoffServiceOptions) {
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.directory = options.directory;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * `requestHandoff`: queue this caller's request for an adviser on the case of C.
   *
   * The credential, the route scope and the subject are decided exactly as every mounted operation
   * decides them, C is judged before anything is locked, and the whole request — the locked grant, the
   * case authority, the guard fence, the queue write and the closing re-check — is one transaction. A
   * failure decided inside it is returned before any effect, and a failure after the effect throws so
   * nothing partial commits.
   */
  async requestHandoff(params: ConversationHandoffRequestParams): Promise<ConversationHandoffOutcome> {
    const authenticated = await this.authenticator.authenticate(params, 'handoff');
    if (!authenticated.ok) return authenticated;
    const { access, subjectBindings } = authenticated.request;
    // C is judged before anything is locked, so a malformed path names no owner and masks no 401.
    if (!isCanonicalUuidV4(params.conversationId)) {
      return conversationFailure('invalid_request', 'malformed_conversation_id');
    }

    const input: HandoffInput = {
      access,
      subjectBindings,
      conversationId: params.conversationId,
    };
    try {
      return await this.store.transaction(access.companyId, (tx) => this.lockAndQueue(tx, input));
    } catch (error) {
      return this.handoffFailure(error);
    }
  }

  /**
   * One request, made on the caller's own rows and then on the case's, under their locks.
   *
   * The clock is read with the locked rows in hand, so lifetime, revocation and scope are judged
   * against the database's current state. Both required scopes are decided before any answer about
   * ownership, so a credential that lost read or send while this call waited keeps its `401`/`403`
   * over the `404` a resource would give, and the conversation's own retirement is judged right after
   * that on the row the lock returned.
   */
  private async lockAndQueue(
    tx: ConciergeTransactionScope,
    input: HandoffInput,
  ): Promise<ConversationHandoffOutcome> {
    const { access } = input;
    const locked = await tx.intake.lockAccess({
      companyId: access.companyId,
      principalId: access.principalId,
      endpoint: access.endpoint,
      kidId: access.kidId,
      conversationId: input.conversationId,
      aliases: input.subjectBindings.map(({ keyVersion, subjectHmac }) => ({
        keyVersion,
        subjectHmac,
      })),
    });
    if (locked.kind === 'credential_not_found') {
      return conversationFailure('invalid_credential', 'unknown_kid');
    }
    // The instant is sampled with the rows already locked: a lifetime, a revocation or a scope that
    // elapsed while this call waited for its locks is judged on what the locks returned.
    const at = this.now();
    const refusedSend = lockedGrantRefusal(locked.principal, locked.kid, SEND_SCOPE, at);
    if (refusedSend !== null) return refusedSend;
    const refusedRead = lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, at);
    if (refusedRead !== null) return refusedRead;
    if (locked.kind !== 'locked') {
      return conversationFailure('not_found', 'conversation_not_found');
    }

    const { conversation } = locked;
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return refusedConversation;

    // A conversation with no case attached has nothing to hand off. It is answered exactly as an
    // attached case with no current proof is: the contract's one `403`, with no hint about the case.
    if (conversation.caseId === null) {
      return conversationFailure('verification_required', 'case_unproven');
    }

    // The store's lock order for a case: the tenant anchor, then the immutable origin that anchor
    // carries. Nothing about the case is decided before both are held.
    await tx.origin.lock(conversation.companyId, conversation.caseId);

    // The authority is proved on those locks, at an instant sampled after them: the case as it stands
    // now, its origin, this conversation's own challenge and the record it names, the directory's
    // current description of the exact resource and of the exact presented address, the durable link
    // and the completed identity audit.
    const proved = await this.provedCase(tx, conversation, this.now());
    if (proved.ok === false) return proved;

    // The guard settings of this company are fenced before the effect, so a publication cannot land
    // between the fence and the queue write this request commits. The row itself decides nothing here: a
    // company without a settings row yet is the ordinary revision 0 fallback, and only a fence or a read
    // that throws is a guard outage — which rolls this request back.
    await tx.guard.settings.fence(conversation.companyId);
    await tx.guard.settings.readActive(conversation.companyId);

    // The fence is a slow step of its own, so the locked grant, the conversation's lifetime and the case
    // authority are decided again against the current clock before anything is written.
    const beforeWrite = await this.freshAuthority(tx, locked.principal, locked.kid, conversation);
    if (beforeWrite.ok === false) return beforeWrite;

    // The queue item, its audit event and the case's `awaiting_operator` status are written under the
    // authority proved *after* the fence, not the one proved before it: the freshest case, actor and
    // verification this transaction holds are the identities the request is queued under.
    const queued = await HandoffIntakeService.requestConversationHandoff(tx, {
      companyId: conversation.companyId,
      caseId: beforeWrite.authority.caseId,
      actorId: beforeWrite.authority.subjectActorId,
      at: this.now(),
    });
    // The case's one transfer already ended, so an open, authorized case queues nothing and says so: the
    // queue write above refused before writing and nothing stands to roll back. The terminal answer is still
    // disclosed only under the authority that would allow the request now, and only while it is the same
    // case, actor and verification this request was proved under.
    if (queued.kind === 'closed') {
      const beforeAnswer = await this.freshAuthority(tx, locked.principal, locked.kid, conversation);
      if (beforeAnswer.ok === false) return beforeAnswer;
      if (
        beforeAnswer.authority.caseId !== beforeWrite.authority.caseId ||
        beforeAnswer.authority.subjectActorId !== beforeWrite.authority.subjectActorId ||
        beforeAnswer.authority.verificationId !== beforeWrite.authority.verificationId
      ) {
        return this.temporaryFailure('persistence_unavailable');
      }
      return conversationFailure('handoff_closed', 'handoff_closed');
    }

    // Everything this request owns is written and none of it is committed: the grant, the lifetime and
    // the whole case authority are decided once more at a fresh instant, and a refusal here throws so
    // the transaction rolls back instead of committing an effect an ended authority no longer covers.
    await this.assertStillAuthorized(tx, locked.principal, locked.kid, conversation, beforeWrite.authority);
    return { ok: true, kind: 'handoff', status: 200, handoff: { status: queued.status } };
  }

  /**
   * The shared case authority of this conversation, read inside the caller's transaction.
   *
   * A lost authority is the contract's `403 verification_required`; a directory that did not answer, and
   * an own issuance this deployment could not resolve into a fact or a stage, are the deployment's own
   * bounded `503`, with one `Retry-After` and no detail of what failed. A `503` here is decided before
   * the guard fence and before the queue write, so this request writes nothing at all.
   */
  private async provedCase(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    at: Date,
  ): Promise<{ readonly ok: true; readonly authority: ProvenCaseAuthority } | ConversationFailure> {
    const authority = await readConversationCaseAuthority(tx, this.directory, { conversation, at });
    if (authority.ok === false) {
      return authority.reason === 'directory_unavailable' || authority.reason === 'issuance_unresolved'
        ? this.temporaryFailure('persistence_unavailable')
        : conversationFailure('verification_required', 'case_unproven');
    }
    return { ok: true, authority };
  }

  /**
   * The whole authority of this request, decided once more at a fresh instant.
   *
   * The rows are the ones this transaction already holds, so no second lock is taken: what is judged is
   * the *instant*, against both required scopes, the conversation's lifetime and the case authority. It is
   * asked before the queue write, before a terminal answer and again after the effect, and it returns the
   * refusal rather than throwing so a caller with nothing to undo can answer with it.
   */
  private async freshAuthority(
    tx: ConciergeTransactionScope,
    principal: IntakePrincipal,
    kid: IntakeKid,
    conversation: IntakeConversation,
  ): Promise<{ readonly ok: true; readonly authority: ProvenCaseAuthority } | ConversationFailure> {
    const at = this.now();
    const refusedSend = lockedGrantRefusal(principal, kid, SEND_SCOPE, at);
    if (refusedSend !== null) return refusedSend;
    const refusedRead = lockedGrantRefusal(principal, kid, READ_SCOPE, at);
    if (refusedRead !== null) return refusedRead;
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return refusedConversation;
    return this.provedCase(tx, conversation, at);
  }

  /**
   * The closing re-check of one request, after its effect and before the commit.
   *
   * A refusal is thrown rather than returned, because a returned failure would commit the queue item it
   * just wrote. The authority that closes the request also has to be the one it was queued under: a case, an
   * actor or a verification that moved in the meantime is not this call's request, so it rolls back too.
   */
  private async assertStillAuthorized(
    tx: ConciergeTransactionScope,
    principal: IntakePrincipal,
    kid: IntakeKid,
    conversation: IntakeConversation,
    queued: ProvenCaseAuthority,
  ): Promise<void> {
    const current = await this.freshAuthority(tx, principal, kid, conversation);
    if (current.ok === false) throw new HandoffRollback(current);
    if (
      current.authority.caseId !== queued.caseId ||
      current.authority.subjectActorId !== queued.subjectActorId ||
      current.authority.verificationId !== queued.verificationId
    ) {
      throw new HandoffRollback(this.temporaryFailure('persistence_unavailable'));
    }
  }

  /** One bounded `503`: a retry is the whole answer, and no reason is disclosed. */
  private temporaryFailure(reason: ConversationFailureReason): ConversationFailure {
    return conversationFailure('temporarily_unavailable', reason, {
      retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
    });
  }

  /**
   * A request that failed below its effect, or one whose effect was rolled back with its authority.
   *
   * The crossed-alias conflict the lock refuses is answered as every other operation answers it, and
   * every other failure — a store that did not answer, a queue write this transaction had to undo — is
   * one bounded typed `503` with a single `Retry-After`.
   */
  private handoffFailure(error: unknown): ConversationFailure {
    if (error instanceof HandoffRollback) return error.failure;
    if (isConciergePersistenceError(error) && error.code === 'conflict') {
      return this.temporaryFailure('subject_alias_conflict');
    }
    return this.temporaryFailure('persistence_unavailable');
  }
}

/**
 * The one rollback this service throws: an effect already written whose authority did not hold.
 *
 * It carries the bounded failure the fresh decision produced, because the rows it names — the
 * credential, C and the case — are the ones the caller opened the transaction with. Throwing is what
 * rolls the queue record, its audit event and the case status back; returning would commit them.
 */
class HandoffRollback extends Error {
  readonly failure: ConversationFailure;

  constructor(failure: ConversationFailure) {
    super('the handoff request was rolled back with its authority');
    this.name = 'HandoffRollback';
    this.failure = failure;
  }
}
