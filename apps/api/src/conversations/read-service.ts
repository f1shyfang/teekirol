import {
  isConciergePersistenceError,
  type ApiProofCompletion,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type ConversationChallengeState,
  type IntakeConversation,
  type TranscriptHandoff,
  type TranscriptMember,
} from '@teekirol/db';

import type { ResourceDirectoryPort } from '../cases/ports.js';
import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import {
  readCaseReadAuthority,
  type CaseReadDecision,
  type CaseReadRefusal,
} from './case-read-authority.js';
import {
  TranscriptCursorCodec,
  isCursorPageSize,
  type TranscriptCursorOwner,
  type TranscriptCursorPosition,
} from './cursor.js';
import { isCanonicalUuidV4 } from './identifiers.js';
import type { SubjectBinding } from './keyring.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import {
  conversationFailure,
  utcIso,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';

/**
 * The authorized read of one conversation: its State, and one page of its transcript.
 *
 * Both documented reads answer from the same decision: the authenticator's three checks in the spec's
 * order, then C as a path identifier, then the exact tuple and C re-read under their row locks, with
 * the locked grant, the effective read scope and the conversation's retirement judged on those rows
 * and the clock read beside them.
 *
 * What happens next depends on the case, and only on it:
 *
 *  * **No case.** A conversation without a case is answered exactly as the contract states the
 *    pre-case state, and its page is empty. That holds after an admitted but not yet case-attached
 *    receipt too: an admission grants no transcript, and nothing here reads receipts.
 *  * **A case, and no attached-read option composed.** The read stops at
 *    `requires_case_authorization` and exposes nothing. This is the behaviour every earlier
 *    composition keeps, byte for byte, and the reason an absent option cannot disclose.
 *  * **A case, and the attached-read option composed.** The shared case authority is proved on the
 *    locked rows — case, immutable origin, the challenge this conversation's own issuance activated,
 *    its verification, the directory's current description of the exact resource and of the
 *    presentation address, the durable link of this exact case, channel and address, and the completed
 *    identity audit — and only then is a State or a page projected.
 *
 * Every answer is produced on rows locked for *that answer*, never on the snapshot the read decision
 * happened to see: the State transaction and the page's own read re-lock the presenting credential, its
 * live READ grant, its subject owner and C, and the page's final check locks them once more before it
 * discloses so that a tightened revision, a revoked grant or a lost case withholds the whole page.
 */

/** The stored member a read needs, judged on the scopes the locked rows grant. */
const READ_SCOPE = 'conversations_read' as const;

/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

/** The fixed sentence a withheld message is reported as. It is never the stored text. */
export const WITHHELD_MESSAGE_TEXT = 'This message is withheld.';

/** The page size of a walk that was not told one: the contract's own default. */
export const DEFAULT_TRANSCRIPT_PAGE = 50;

/** The three roles a page reports, and the only ones it reports. */
export type ConversationMessageRole = 'customer' | 'assistant' | 'adviser';

export interface ConversationReadRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
  /** One page of `listMessages`: the opaque next cursor, or null/absent for the first page. */
  readonly cursor?: string | null;
  /** One page of `listMessages`: the requested size, or null/absent to inherit/default it. */
  readonly limit?: number | null;
}

/**
 * The 200 State of `getConversation`, exactly as the contract states it.
 *
 * These are the shapes this stage can actually produce. The attached-case projection widens
 * `access`, `verificationState`, `challenge`, `retrySubmissionId` and `handoff` when it exists; it
 * does not yet, so no other value can reach a caller through here.
 */
export interface ConversationPreCaseState {
  readonly conversationId: string;
  readonly createdAt: string;
  readonly access: 'empty';
  readonly verificationState: 'none';
  readonly challenge: null;
  readonly retrySubmissionId: null;
  readonly handoff: null;
}

/**
 * The verification state a State read reports.
 *
 * Every value is derived from a committed row: the completed success and its audit (`verified`), a
 * counted slot or an owed completion that is still being decided (`checking`), a live challenge
 * (`answerable`), a challenge past its deadline (`expired`), a challenge that ended otherwise
 * (`locked`), nothing committed yet (`issuing`) and a lost authority the read will not report
 * (`unavailable`).
 */
export type ConversationVerificationState =
  | 'none'
  | 'issuing'
  | 'answerable'
  | 'checking'
  | 'verified'
  | 'locked'
  | 'expired'
  | 'unavailable';

/** The challenge hint of a State read. H is exposed only where the contract allows it. */
export interface ConversationChallengeHint {
  readonly challengeId: string;
  readonly expiresAt: string;
}

/**
 * The handoff a State read reports, and the same 200 body `requestHandoff` answers: exactly the
 * persisted status.
 *
 * The contract's `Handoff` carries one field. The row's own identity, the instant it was created and
 * any operator, summary or provider handle behind it are internal facts of this deployment and are
 * never projected here, so a State can describe a transfer without disclosing the record.
 */
export interface ConversationHandoffHint {
  readonly status: 'requested' | 'accepted' | 'in_progress' | 'completed' | 'cancelled';
}

/**
 * The 200 State of an attached case.
 *
 * `access` is `verified` exactly when the shared case authority proved this caller's read on the rows
 * it holds, and `locked` otherwise; a locked answer suppresses every hint, as the contract requires.
 * `retrySubmissionId` is the public `S` a customer may present again and is reported only with the
 * `checking` state it belongs to: the exact binding a waiting slot stored for itself, or the exact
 * binding the slot an owed success came from stored, and only while that slot's own deadline is still
 * open. Every other State — including a pre-upgrade slot that stored no binding — reports null, and no
 * branch ever re-derives an `S` from an opaque reference.
 */
export interface ConversationAttachedState {
  readonly conversationId: string;
  readonly createdAt: string;
  readonly access: 'verified' | 'locked';
  readonly verificationState: ConversationVerificationState;
  readonly challenge: ConversationChallengeHint | null;
  readonly retrySubmissionId: string | null;
  readonly handoff: ConversationHandoffHint | null;
}

/** One projected message of a page. It is exactly the four reported fields and nothing else. */
export interface ConversationMessage {
  readonly messageId: string;
  readonly role: ConversationMessageRole;
  readonly createdAt: string;
  readonly text: string;
}

/**
 * The 200 page of `listMessages` on a pre-case conversation.
 *
 * It is the empty page and nothing wider: a conversation without a case has no message
 * projection to page over, so no message shape exists yet and none can be reached through here.
 */
export interface ConversationPreCaseMessagePage {
  readonly messages: readonly [];
  readonly nextCursor: null;
}

/** The 200 page of `listMessages` on an authorized attached case. */
export interface ConversationAttachedMessagePage {
  readonly messages: readonly ConversationMessage[];
  readonly nextCursor: string | null;
}

/**
 * The internal answer for a conversation whose case is already attached.
 *
 * It is a discriminant, not a wire outcome: no transport may render it, and it carries no case,
 * message, verification or handoff data. It is what a composition without the attached-read option
 * answers, so that composition refuses rather than discloses.
 */
export interface ConversationCaseAuthorizationRequired {
  readonly ok: true;
  readonly kind: 'requires_case_authorization';
}

export interface ConversationStateRead {
  readonly ok: true;
  readonly kind: 'state';
  /** The internal outcome status: a transport would answer 200 with `state` as its body. */
  readonly status: 200;
  readonly state: ConversationPreCaseState | ConversationAttachedState;
}

export interface ConversationMessagePageRead {
  readonly ok: true;
  readonly kind: 'page';
  /** The internal outcome status: a transport would answer 200 with `page` as its body. */
  readonly status: 200;
  readonly page: ConversationPreCaseMessagePage | ConversationAttachedMessagePage;
}

export type ConversationStateOutcome =
  | ConversationStateRead
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

export type ConversationMessagePageOutcome =
  | ConversationMessagePageRead
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

/** What one projected field is allowed to be, as the current review decided it. */
export type ProjectedFieldVerdict =
  | { readonly kind: 'keep'; readonly text: string }
  | { readonly kind: 'withhold' }
  | { readonly kind: 'unavailable' };

/**
 * The re-check port of projected text.
 *
 * A stored message carries no authority: it was written under an earlier revision, possibly before
 * the field existed at all. This port is the content gate's `reviewMaterialized`, called with one
 * stable field key per field, the exact direction the stored row proves and the company's case
 * identity. It records a `legacy_projection` decision and returns the safe text, a withholding the
 * caller renders as one fixed sentence, or an outage the caller must not page through.
 *
 * It exposes two fields, never one: a held message and the case's request summary are decided
 * independently, each under its own stable field key, because an allow for one says nothing about the
 * other. A caller that shows both — the held turn's model input does — must ask twice.
 */
export interface TranscriptProjectionPort {
  /** The revision in force for this company, or null when it cannot be read. */
  readRevision(companyId: string): Promise<number | null>;
  /** Re-check one stored message for the customer who is reading it. */
  reviewMessage(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly conversationId: string;
    readonly messageId: string;
    readonly role: ConversationMessageRole;
    readonly direction: 'inbound' | 'outbound';
    readonly text: string;
    readonly at: Date;
  }): Promise<ProjectedFieldVerdict>;
  /**
   * Re-check one case's public request summary, as its own field of the same case.
   *
   * It is deliberately a second call and not a mode of the first: the summary is stored on the case, not
   * on a message, and its decision has its own stable field key naming this case. Whatever the held
   * inbound's own review decided, this field is decided again, so a summary nobody reviewed can never
   * ride into a model input behind text that was allowed.
   */
  reviewCaseRequestSummary(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly conversationId: string;
    readonly text: string;
    readonly at: Date;
  }): Promise<ProjectedFieldVerdict>;
}

/**
 * The explicit opt-in of the attached-case read.
 *
 * Programmatic on purpose: no environment variable of the running pilot composes it, and an absent
 * value leaves the pre-case reads and the `requires_case_authorization` stop exactly as they were.
 * The cursor key is the read's own 32 bytes and is refused unless it really is that length.
 */
export interface ConversationAttachedReadOptions {
  /** The composition's real trusted directory: the subject each exact address belongs to. */
  readonly directory: ResourceDirectoryPort;
  /** The independent 32-byte cursor key. Never derived from a credential or a guard key. */
  readonly cursorKey: Uint8Array;
  /** The current-revision re-check of one projected message. */
  readonly projection: TranscriptProjectionPort;
}

export interface ConversationReadServiceOptions {
  readonly store: ConciergeStore;
  readonly authenticator: ConversationAuthenticator;
  /** The injected server clock: the locked rows are judged against it, never against a caller's. */
  readonly now?: () => Date;
  /** The explicit attached-case opt-in, or absent: absent means attached reads are refused. */
  readonly attached?: ConversationAttachedReadOptions | null;
}

/** The authenticated half of a read: one tuple, one resolved owner of the presented subject, one C. */
interface ReadInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
}

/**
 * What one read decided: the pre-case conversation, the attached-case stop, or a refusal.
 *
 * The decided conversation travels with the authenticated input it was resolved from, so the later
 * transactions of the same read can re-lock *that* tuple and *that* conversation instead of trusting
 * the snapshot this decision was made on.
 */
type ReadDecision =
  | {
      readonly ok: true;
      readonly kind: 'pre_case';
      readonly conversation: IntakeConversation;
      readonly input: ReadInput;
    }
  | {
      readonly ok: true;
      readonly kind: 'attached';
      readonly conversation: IntakeConversation;
      readonly input: ReadInput;
    }
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

/** The caller's own rows, re-locked for one part of a read. */
type RelockedConversation =
  | { readonly ok: true; readonly conversation: IntakeConversation }
  | ConversationFailure;

/** One stored message of a page, with the membership record it was read through. */
interface ProjectedSource {
  readonly member: TranscriptMember;
  readonly direction: 'inbound' | 'outbound';
  readonly text: string;
}

/** Everything one authorized attached page read produced inside its own transaction. */
interface AttachedPageFacts {
  readonly caseId: string;
  readonly watermark: bigint;
  readonly members: readonly TranscriptMember[];
  /** One entry per member, in the same order: the stored message, or null when it is not reportable. */
  readonly sources: readonly (ProjectedSource | null)[];
  readonly hasMore: boolean;
}

export class ConversationReadService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly now: () => Date;
  private readonly attached: ConversationAttachedReadOptions | null;
  private readonly cursors: TranscriptCursorCodec | null;

  constructor(options: ConversationReadServiceOptions) {
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.now = options.now ?? (() => new Date());
    this.attached = options.attached ?? null;
    this.cursors =
      this.attached === null
        ? null
        : new TranscriptCursorCodec({ key: this.attached.cursorKey, now: this.now });
  }

  /** `getConversation`: the caller's own State for C. */
  async readState(request: ConversationReadRequest): Promise<ConversationStateOutcome> {
    const decided = await this.decide(request);
    if (decided.ok === false || decided.kind === 'requires_case_authorization') return decided;
    if (decided.kind === 'pre_case') {
      return {
        ok: true,
        kind: 'state',
        status: 200,
        state: {
          conversationId: decided.conversation.conversationId,
          createdAt: utcIso(decided.conversation.createdAt),
          access: 'empty',
          verificationState: 'none',
          challenge: null,
          retrySubmissionId: null,
          handoff: null,
        },
      };
    }
    return this.attachedState(decided.input, decided.conversation);
  }

  /** `listMessages`: one page of currently authorized messages for C. */
  async readMessages(request: ConversationReadRequest): Promise<ConversationMessagePageOutcome> {
    const decided = await this.decide(request);
    if (decided.ok === false || decided.kind === 'requires_case_authorization') return decided;
    if (decided.kind === 'pre_case') {
      // A pre-case conversation has no message projection and no visibility watermark to page over,
      // so the whole page is empty and there is no cursor to hand out.
      return { ok: true, kind: 'page', status: 200, page: { messages: [], nextCursor: null } };
    }
    return this.attachedPage(request, decided.input, decided.conversation);
  }

  /**
   * One whole read decision, in the spec's order: credential, route scope, subject, C, then the
   * locked tuple and conversation. The lock is released before the caller is answered.
   */
  private async decide(request: ConversationReadRequest): Promise<ReadDecision> {
    // The authenticator's three checks, in the order every mounted route uses, so a read can
    // never answer a different 401/403 than the surface it belongs to.
    const authenticated = await this.authenticator.authenticate(request, 'read');
    if (!authenticated.ok) return authenticated;
    const { access, subjectBindings } = authenticated.request;
    // C is judged before anything is locked, so a malformed path names no owner and masks no 401.
    if (!isCanonicalUuidV4(request.conversationId)) {
      return conversationFailure('invalid_request', 'malformed_conversation_id');
    }

    const input: ReadInput = {
      access,
      subjectBindings,
      conversationId: request.conversationId,
    };
    try {
      return await this.store.transaction(access.companyId, (tx) => this.lock(tx, input));
    } catch (error) {
      return this.readFailure(error);
    }
  }

  /**
   * One read decision, made on the caller's own rows under their locks.
   *
   * The clock is read with the locked rows in hand, so lifetime, revocation, scope and retirement
   * are judged against the database's current state rather than any pre-lock read. The grant is
   * decided first and covers every answer the lock can return, so a credential that lost its
   * authority while this call waited keeps its `401`/`403` over the `404` a resource would give.
   */
  private async lock(tx: ConciergeTransactionScope, input: ReadInput): Promise<ReadDecision> {
    const locked = await this.lockCaller(tx, input);
    if (!locked.ok) return locked;
    const { conversation } = locked;
    if (conversation.caseId === null) return { ok: true, kind: 'pre_case', conversation, input };
    // No attached-read option means no attached authority. The stage stops here, exactly as every
    // earlier composition did, and discloses nothing about the case.
    if (this.attached === null) return { ok: true, kind: 'requires_case_authorization' };
    return { ok: true, kind: 'attached', conversation, input };
  }

  /**
   * Lock and re-read the authenticated tuple, its grant, its subject owner and the owner's
   * conversation.
   *
   * The principal and its kid are re-read under their row locks, the grant is decided on those rows at
   * the instant read beside them, and C is re-resolved through the presented subject aliases. Every
   * answer a read produces is made on the rows this returns, so no decision survives on a snapshot a
   * previous transaction took.
   */
  private async lockCaller(
    tx: ConciergeTransactionScope,
    input: ReadInput,
  ): Promise<RelockedConversation> {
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
    // The instant is sampled here, with the rows already locked: a lifetime, a retention window or a
    // revocation that elapsed while this call waited for its locks is judged on what the locks returned.
    const at = this.now();
    const refusedGrant = lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, at);
    if (refusedGrant !== null) return refusedGrant;
    if (locked.kind !== 'locked') {
      return conversationFailure('not_found', 'conversation_not_found');
    }

    const { conversation } = locked;
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return refusedConversation;
    return { ok: true, conversation };
  }

  /**
   * The same lock, proved to be the resource one read already decided about.
   *
   * The rows have to name this tenant, this conversation, this principal, this subject owner and this
   * case; a lock that resolves anything else is refused rather than silently honoured, so the later
   * transactions of one read cannot answer for a different resource than the one they authenticated.
   */
  private async relock(
    tx: ConciergeTransactionScope,
    input: ReadInput,
    expected: IntakeConversation,
  ): Promise<RelockedConversation> {
    const locked = await this.lockCaller(tx, input);
    if (!locked.ok) return locked;
    const { conversation } = locked;
    if (
      conversation.conversationId !== expected.conversationId ||
      conversation.companyId !== expected.companyId ||
      conversation.principalId !== expected.principalId ||
      conversation.ownerId !== expected.ownerId ||
      conversation.caseId !== expected.caseId
    ) {
      return conversationFailure('not_found', 'conversation_not_found');
    }
    return { ok: true, conversation };
  }

  /** The shared case authority of one re-locked conversation, read inside the caller's transaction. */
  private authorityIn(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    at: Date,
  ): Promise<CaseReadDecision> {
    return readCaseReadAuthority(
      tx,
      this.attachedDirectory(),
      {
        companyId: conversation.companyId,
        conversationId: conversation.conversationId,
        address: conversation.address,
        caseId: conversation.caseId,
      },
      at,
    );
  }

  /**
   * One authorized State read of an attached case, in one transaction that re-locks the caller first.
   *
   * The authority an earlier transaction decided is not the basis of this disclosure: the presenting
   * credential, its grant, its subject owner and C are re-read under their row locks here, the locked
   * rows are proved to be the resource the read decided about, and the case authority, the challenge,
   * the completion and the handoff are all read beside them at the instant this answer is produced.
   */
  private async attachedState(
    input: ReadInput,
    expected: IntakeConversation,
  ): Promise<ConversationStateOutcome> {
    try {
      return await this.store.transaction(expected.companyId, async (tx) => {
        const relocked = await this.relock(tx, input, expected);
        if (!relocked.ok) return relocked;
        const conversation = relocked.conversation;
        // The instant is sampled with the row locks in hand, so the authority, the challenge, the
        // completion and the handoff below are all judged against the state this transaction holds.
        const at = this.now();

        const authority = await this.authorityIn(tx, conversation, at);
        // The challenge is this conversation's own activated issuance: its intent is committed before
        // any reservation exists, so a challenge nobody has answered yet is still described here.
        const challenge = await tx.proof.readConversationChallenge({
          companyId: conversation.companyId,
          conversationId: conversation.conversationId,
        });
        const completion =
          challenge === null
            ? null
            : await tx.proof.readCompletion({
                companyId: conversation.companyId,
                conversationId: conversation.conversationId,
                clientMessageId: challenge.clientMessageId,
                challengeAlias: challenge.challengeAlias,
              });
        const handoff = await tx.visibility.readLatestHandoff({
          companyId: conversation.companyId,
          conversationId: conversation.conversationId,
        });

        const access = authority.ok ? 'verified' : 'locked';
        const verificationState = this.verificationStateOf(authority, {
          challenge,
          completionState: completion === null ? null : completion.state,
          at,
        });
        // H is exposed only while the challenge is answerable or being checked, and only from rows that
        // just proved the caller still owns exactly this target: a lost authority answers `unavailable`
        // below and takes the hint with it. The body is the seven documented State fields and nothing
        // else — no internal identity, no turn, no case and no authority.
        const hintable = verificationState === 'answerable' || verificationState === 'checking';
        return {
          ok: true as const,
          kind: 'state' as const,
          status: 200 as const,
          state: {
            conversationId: conversation.conversationId,
            createdAt: utcIso(conversation.createdAt),
            access,
            verificationState,
            challenge:
              hintable && challenge !== null
                ? { challengeId: challenge.challengeAlias, expiresAt: utcIso(challenge.expiresAt) }
                : null,
            // `S` travels with the `checking` state it belongs to and with nothing else: the exact
            // binding the slot stored, decided again against this transaction's own locks, target,
            // challenge and deadline just below.
            retrySubmissionId: this.retrySubmissionIdOf({
              verificationState,
              challenge,
              completionState: completion === null ? null : completion.state,
              at,
            }),
            handoff: authority.ok ? this.handoffHint(handoff) : null,
          },
        };
      });
    } catch (error) {
      return this.readFailure(error);
    }
  }

  /**
   * One authorized page of an attached case.
   *
   * The page is a three-step walk and each step is deliberately its own transaction: the locked read
   * that proves authority and captures the watermark, the projection that re-checks every message's
   * text under the revision in force (which owns its own decisions), and the short re-check that
   * re-proves authority and the revision afterwards. A page is returned only when all three agree; a
   * drift, an outage or a revoked authority returns `503` with no messages at all, never a partial
   * page.
   */
  private async attachedPage(
    request: ConversationReadRequest,
    input: ReadInput,
    expected: IntakeConversation,
  ): Promise<ConversationMessagePageOutcome> {
    const attached = this.attached;
    const cursors = this.cursors;
    if (attached === null || cursors === null) {
      return { ok: true, kind: 'requires_case_authorization' };
    }

    let resumed: TranscriptCursorPosition | null = null;
    if (request.cursor !== undefined && request.cursor !== null) {
      const decoded = cursors.decode(request.cursor, {
        owner: this.cursorOwner(expected, input),
        conversationId: expected.conversationId,
        pageSize: request.limit ?? null,
      });
      if (decoded.ok === false) return this.cursorFailure(decoded.reason);
      resumed = decoded.position;
    }

    // A continuation inherits the page size of the walk it continues; a first page defaults it.
    const limit = resumed?.pageSize ?? request.limit ?? DEFAULT_TRANSCRIPT_PAGE;
    if (!isCursorPageSize(limit)) {
      return conversationFailure('invalid_request', 'malformed_cursor');
    }

    let facts: AttachedPageFacts;
    try {
      const read = await this.store.transaction(expected.companyId, async (tx) =>
        this.readPageInTransaction(tx, input, expected, limit, resumed),
      );
      if (read.ok === false) return read;
      facts = read.facts;
    } catch (error) {
      return this.readFailure(error);
    }

    // The projection, with every message re-checked under the revision in force now. Nothing stored
    // is trusted: a stored message was decided under whatever revision existed when it was written.
    let revisionBefore: number | null;
    try {
      revisionBefore = await attached.projection.readRevision(expected.companyId);
    } catch {
      revisionBefore = null;
    }
    if (revisionBefore === null) return this.projectionOutage();

    const projected: ConversationMessage[] = [];
    for (const source of facts.sources) {
      if (source === null) continue;
      let verdict: Awaited<ReturnType<TranscriptProjectionPort['reviewMessage']>>;
      try {
        verdict = await attached.projection.reviewMessage({
          companyId: expected.companyId,
          caseId: facts.caseId,
          conversationId: expected.conversationId,
          messageId: source.member.messageId,
          role: source.member.role,
          direction: source.direction,
          text: source.text,
          at: this.now(),
        });
      } catch {
        return this.projectionOutage();
      }
      if (verdict.kind === 'unavailable') return this.projectionOutage();
      projected.push({
        messageId: source.member.messageId,
        role: source.member.role,
        createdAt: utcIso(source.member.createdAt),
        // A withheld message is reported as the one fixed sentence, never as its stored text and
        // never as a reason, a code or a policy detail.
        text: verdict.kind === 'keep' ? verdict.text : WITHHELD_MESSAGE_TEXT,
      });
    }

    // The final check: the revision in force and the whole read authority are judged again *after* the
    // content was read, on the caller's rows re-locked once more — the presenting credential, its live
    // READ grant, its subject owner, C, the case and the current target. A page read across a
    // tightening, a revocation or a lost case is therefore withheld whole rather than disclosed.
    //
    // The revision is compared inside that same transaction, under the guard's own fence and against the
    // active row it protects: a publication cannot land between the fence and the read, so the number this
    // answer is published under is the number the walk was projected under. The presentation's own deadline
    // is judged there too, at the instant sampled after those locks: a cursor that expired while this page
    // waited for its locks is refused instead of being walked one more step or handed back renewed.
    let checkedAt: Date;
    try {
      const recheck = await this.store.transaction(expected.companyId, async (tx) => {
        const relocked = await this.relock(tx, input, expected);
        if (!relocked.ok) return relocked;
        const at = this.now();
        await tx.guard.settings.fence(expected.companyId);
        const active = await tx.guard.settings.readActive(expected.companyId);
        if ((active?.revision ?? 0) !== revisionBefore) {
          return conversationFailure('temporarily_unavailable', 'revision_drift', {
            retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
          });
        }
        if (resumed !== null && at.getTime() >= resumed.expiresAt.getTime()) {
          return this.cursorFailure('expired');
        }
        const authority = await this.authorityIn(tx, relocked.conversation, at);
        if (!authority.ok) return this.authorityFailure(authority.reason);
        return { ok: true as const, at };
      });
      if (!recheck.ok) return recheck;
      checkedAt = recheck.at;
    } catch (error) {
      return this.readFailure(error);
    }

    const last = facts.members[facts.members.length - 1];
    const nextCursor =
      facts.hasMore && last !== undefined
        ? cursors.encodeAt(
            {
              owner: this.cursorOwner(expected, input),
              conversationId: expected.conversationId,
              pageSize: limit,
              watermark: facts.watermark,
              lastScanned: last.sequence,
            },
            // A continuation keeps the walk's own absolute deadline rather than starting a new one, and a
            // first page starts it at the instant the locks above were released with.
            resumed?.issuedAt ?? checkedAt,
          )
        : null;
    return { ok: true, kind: 'page', status: 200, page: { messages: projected, nextCursor } };
  }

  /**
   * The locked read of one page: authority, watermark and membership, all in the caller's transaction.
   *
   * The watermark is captured only for a first page and copied from the cursor for a continuation, so
   * a message attached while a walk is in progress can never be spliced into it. The conversation is
   * re-read for retirement in the same transaction, because a walk must not continue past it.
   */
  private async readPageInTransaction(
    tx: ConciergeTransactionScope,
    input: ReadInput,
    expected: IntakeConversation,
    limit: number,
    resumed: TranscriptCursorPosition | null,
  ): Promise<{ readonly ok: true; readonly facts: AttachedPageFacts } | ConversationFailure> {
    // The caller's rows are locked before anything is read for this page, so the authority, the
    // watermark and the membership are decided on the credential and the owner that hold them now — and
    // the instant those decisions are taken at is sampled with the locks in hand, after they returned.
    const relocked = await this.relock(tx, input, expected);
    if (!relocked.ok) return relocked;
    const conversation = relocked.conversation;
    const at = this.now();

    const authority = await this.authorityIn(tx, conversation, at);
    if (authority.ok === false) return this.authorityFailure(authority.reason);

    const watermark = await tx.visibility.readWatermark({
      companyId: conversation.companyId,
      conversationId: conversation.conversationId,
    });
    if (
      watermark === null ||
      watermark.caseId !== conversation.caseId ||
      watermark.retiredAt !== null ||
      watermark.conversationId !== conversation.conversationId
    ) {
      return this.authorityFailure('case_absent');
    }
    const highWater = resumed === null ? watermark.committed : resumed.watermark;
    const page = await tx.visibility.readPage({
      companyId: conversation.companyId,
      conversationId: conversation.conversationId,
      after: resumed === null ? null : resumed.lastScanned,
      watermark: highWater,
      limit,
    });
    return {
      ok: true,
      facts: {
        caseId: authority.caseId,
        watermark: highWater,
        members: page.members,
        sources: await this.readSources(tx, conversation, authority.caseId, page.members),
        hasMore: page.hasMore,
      },
    };
  }

  /**
   * The owner tuple one cursor is bound to: the tenant, the credential principal, the subject owner
   * the locked rows resolved and the endpoint the composition serves.
   *
   * The owner is required, because one principal can resolve several owners and a walk of the other
   * owner's conversation is not this caller's. The endpoint is included because a principal is bound
   * to exactly one endpoint, so a token minted by a sibling surface is not a candidate here.
   */
  private cursorOwner(conversation: IntakeConversation, input: ReadInput): TranscriptCursorOwner {
    return {
      companyId: conversation.companyId,
      principalId: conversation.principalId,
      ownerId: conversation.ownerId,
      endpoint: input.access.endpoint,
    };
  }

  /**
   * The membership rows, each paired with the stored message it names.
   *
   * A member whose message is absent, belongs to another case or address, or does not have the
   * direction its proven role requires is dropped *before* page membership is decided: a page never
   * reports a role it could not prove, and it never reports a row whose role it had to guess.
   */
  private async readSources(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    caseId: string,
    members: readonly TranscriptMember[],
  ): Promise<(ProjectedSource | null)[]> {
    const sources: (ProjectedSource | null)[] = [];
    for (const member of members) {
      const stored = await tx.messages.findById(conversation.companyId, member.messageId);
      if (stored === null) {
        sources.push(null);
        continue;
      }
      // The direction the proven role requires, read from the row's own shape: an inbound message
      // carries its delivery and sender, an outbound reply carries its recipient and content. A row
      // whose shape disagrees with the stamped role is excluded entirely rather than guessed at.
      const inbound = 'delivery' in stored;
      const expectedDirection = member.role === 'customer' ? 'inbound' : 'outbound';
      if (inbound !== (expectedDirection === 'inbound')) {
        sources.push(null);
        continue;
      }
      if (stored.caseId !== caseId) {
        sources.push(null);
        continue;
      }
      const address = inbound
        ? (stored as { from: { address: unknown } }).from.address
        : (stored as { to: { address: unknown } }).to.address;
      if (address !== conversation.address) {
        sources.push(null);
        continue;
      }
      const text = inbound
        ? (stored as { text: string }).text
        : (stored as { content: { text: string } }).content.text;
      sources.push({ member, direction: expectedDirection, text });
    }
    return sources;
  }

  /**
   * The typed verification state of one attached conversation, from committed rows only.
   *
   * `verified` is the completed success whose identity audit committed; `checking` is a counted slot
   * still being decided, a challenge whose success is owed its audit, or a success whose link is still
   * owed; `answerable` is a live, published challenge the customer can answer; `expired` is a challenge
   * or a record whose window has closed; `locked` is a challenge that can no longer be answered;
   * `issuing` is a case whose challenge is not published yet; and any lost authority — the case, its
   * origin, the address, the record or the resource the directory no longer describes — is reported as
   * `unavailable` with no hint, exactly as the contract requires.
   *
   * The challenge half is read from the issuance intent's own committed stage rather than from a proof
   * scope: the scope is written lazily by the first reservation, so an active challenge nobody has
   * attempted yet is still answerable here.
   */
  private verificationStateOf(
    authority: CaseReadDecision,
    facts: {
      readonly challenge: ConversationChallengeState | null;
      readonly completionState: ApiProofCompletion['state'] | null;
      readonly at: Date;
    },
  ): ConversationVerificationState {
    if (authority.ok) return 'verified';

    // The refusals a *not yet completed* challenge produces are the ordinary course of the challenge:
    // the link is only written by a completed verification, so an answerable or checking challenge is
    // described by its own committed state below, not as a lost authority.
    const pendingProof =
      authority.reason === 'link_absent' ||
      authority.reason === 'link_mismatch' ||
      authority.reason === 'verification_pending';
    if (!pendingProof) {
      if (authority.reason === 'audit_incomplete') return 'checking';
      // A record whose own window has closed, or one that can no longer be applied, is a proof that is
      // over; every other refusal — a case that is gone, unproven or no longer readable, a resource the
      // directory no longer names, an owner or an address that is somebody else's, a directory that did
      // not answer — is lost resource authority, and its state is suppressed rather than described.
      if (authority.reason === 'verification_lapsed') return 'expired';
      if (authority.reason === 'verification_unusable') return 'locked';
      return 'unavailable';
    }

    const { challenge, completionState, at } = facts;
    if (challenge === null) {
      // A case is attached and nothing is committed yet: the issuance stage owns the next step, and a
      // read reports exactly that rather than inventing a challenge.
      return 'issuing';
    }
    // The success is owed its audit or its link, and a counted slot the provider may still answer is
    // being decided: both are work in flight. `checking` is the only state that may carry the routing
    // hint `S` — the exact submission whose retry reopens that work — and the challenge alias H, and
    // neither is carried by any other state below.
    if (completionState === 'outstanding') return 'checking';
    if (challenge.pendingReservationId !== null) return 'checking';
    if (challenge.verificationStatus === 'succeeded') return 'checking';
    if (challenge.issuanceState === 'expired') return 'expired';
    if (challenge.verificationStatus === 'expired') return 'expired';
    if (challenge.issuanceState === 'unavailable') return 'locked';
    if (challenge.verificationStatus === 'locked') return 'locked';
    if (challenge.verificationStatus === 'failed' || challenge.verificationStatus === 'abandoned') {
      return 'locked';
    }
    // The one path that exposes H: an activated, published, live challenge with nothing counted yet.
    // A challenge the issuance stage has not published is `issuing`, and one past its canonical
    // deadline is `expired` — a deadline that has already passed is never answerable.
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

  private handoffHint(handoff: TranscriptHandoff | null): ConversationHandoffHint | null {
    if (handoff === null) return null;
    // Exactly the persisted status: the row's identity and creation instant stay in the store.
    return { status: handoff.status };
  }

  /**
   * The one public `S` this State may report, or null.
   *
   * `S` is routing metadata the customer already sent: it names the submission whose own waiting slot,
   * or whose own settled success, the bodyless exact retry may present again. It is therefore reported
   * only where a retry is the next step — the `checking` state — and only from the bindings the store
   * read beside the challenge, each of which re-derived its own scoped reference before it was
   * described. The transaction this runs in has already re-locked the presenting credential, its live
   * grant, its subject owner and `C`, and re-proved the case target, so the `S` is never disclosed for a
   * resource this caller no longer holds.
   *
   * Two deadlines bound it: the challenge's own canonical one, and the deadline the slot itself was
   * counted under. A submission whose window has closed is not a retry anybody may still make, so it is
   * answered as no hint at all rather than as a reference that can only fail. A pre-upgrade slot stored
   * no binding and is exactly that: a slot, with nothing to show.
   */
  private retrySubmissionIdOf(facts: {
    readonly verificationState: ConversationVerificationState;
    readonly challenge: ConversationChallengeState | null;
    readonly completionState: ApiProofCompletion['state'] | null;
    readonly at: Date;
  }): string | null {
    const { verificationState, challenge, completionState, at } = facts;
    if (verificationState !== 'checking' || challenge === null) return null;
    const instant = at.getTime();
    const deadline = challenge.expiresAt.getTime();
    if (!Number.isFinite(instant) || !Number.isFinite(deadline) || instant >= deadline) return null;

    // The slot the provider may still answer: its own counted window is the one that can be reopened.
    const slotDeadline = challenge.pendingSubmissionExpiresAt?.getTime() ?? Number.NaN;
    if (
      challenge.pendingReservationId !== null &&
      challenge.pendingSubmissionId !== null &&
      Number.isFinite(slotDeadline) &&
      instant < slotDeadline
    ) {
      return challenge.pendingSubmissionId;
    }
    // The success that is owed its audit, its link or its turn: the submission that earned it is what
    // completes it, and only the slot that actually settled this challenge can name it.
    if (completionState === 'outstanding') return challenge.verifiedSubmissionId;
    return null;
  }

  private attachedDirectory(): ResourceDirectoryPort {
    if (this.attached === null) throw new TypeError('the attached read was not composed');
    return this.attached.directory;
  }

  /** One cursor refusal, as the contract's own `400 invalid_cursor`. */
  private cursorFailure(reason: string): ConversationFailure {
    if (reason === 'expired') return conversationFailure('invalid_cursor', 'cursor_expired');
    if (reason === 'malformed' || reason === 'unsupported_version') {
      return conversationFailure('invalid_cursor', 'malformed_cursor');
    }
    return conversationFailure('invalid_cursor', 'cursor_mismatch');
  }

  /**
   * A refusal of the shared case authority, as the wire answer it corresponds to.
   *
   * A lost authority is a `403 verification_required`; a directory that did not answer is a `503`,
   * because it is an outage of the deployment and not a decision about this caller.
   */
  private authorityFailure(reason: CaseReadRefusal): ConversationFailure {
    if (reason === 'directory_unavailable') {
      return conversationFailure('temporarily_unavailable', 'persistence_unavailable', {
        retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
      });
    }
    return conversationFailure('verification_required', 'case_read_unauthorized');
  }

  /** A projection that could not decide, or a revision that could not be read: one bounded 503. */
  private projectionOutage(): ConversationFailure {
    return conversationFailure('temporarily_unavailable', 'transcript_unavailable', {
      retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
    });
  }

  /**
   * A read that failed below the transaction boundary. It applies no effect, so nothing is replayed
   * and no partial answer exists: the crossed-alias conflict the lock refuses is answered as the
   * intake answers it, and every other failure as one bounded typed 503 with a single `Retry-After`.
   */
  private readFailure(error: unknown): ConversationFailure {
    const reason: ConversationFailureReason =
      isConciergePersistenceError(error) && error.code === 'conflict'
        ? 'subject_alias_conflict'
        : 'persistence_unavailable';
    return conversationFailure('temporarily_unavailable', reason, {
      retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
    });
  }
}
