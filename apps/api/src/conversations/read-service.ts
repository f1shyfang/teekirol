import {
  isConciergePersistenceError,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type IntakeConversation,
} from '@teekirol/db';

import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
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
 * The authorized pre-case read of one conversation.
 *
 * Both documented reads answer from the same decision: the authenticator's three checks in the
 * spec's order, then C as a path identifier, then the exact tuple and C re-read under their row
 * locks, with the locked grant, the effective read scope and the conversation's retirement judged
 * on those rows and the clock read beside them.
 *
 * A conversation that already names a case stops at `requires_case_authorization` and exposes
 * nothing: attached projection needs case read authorization, the success audit, the committed
 * visibility watermark and a fresh content projection, none of which exists on this checkpoint. A
 * conversation without a case is answered exactly as the contract states the pre-case state, and
 * its page is empty. That holds after an admitted but not yet case-attached receipt too: an
 * admission grants no transcript, and nothing here reads receipts.
 */

/** The stored member a read needs, judged on the scopes the locked rows grant. */
const READ_SCOPE = 'conversations_read' as const;

/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

export interface ConversationReadRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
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
 * The 200 page of `listMessages` on a pre-case conversation.
 *
 * It is the empty page and nothing wider: a conversation without a case has no message
 * projection to page over, so no message shape exists yet and none can be reached through here.
 */
export interface ConversationPreCaseMessagePage {
  readonly messages: readonly [];
  readonly nextCursor: null;
}

/**
 * The internal answer for a conversation whose case is already attached.
 *
 * It is a discriminant, not a wire outcome: no transport may render it, and it carries no case,
 * message, verification or handoff data. Attached reads stay unavailable until case read
 * authorization and the projection exist, so the stage refuses rather than discloses.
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
  readonly state: ConversationPreCaseState;
}

export interface ConversationMessagePageRead {
  readonly ok: true;
  readonly kind: 'page';
  /** The internal outcome status: a transport would answer 200 with `page` as its body. */
  readonly status: 200;
  readonly page: ConversationPreCaseMessagePage;
}

export type ConversationStateOutcome =
  | ConversationStateRead
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

export type ConversationMessagePageOutcome =
  | ConversationMessagePageRead
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

export interface ConversationReadServiceOptions {
  readonly store: ConciergeStore;
  readonly authenticator: ConversationAuthenticator;
  /** The injected server clock: the locked rows are judged against it, never against a caller's. */
  readonly now?: () => Date;
}

/** The authenticated half of a read: one tuple, one resolved owner of the presented subject, one C. */
interface ReadInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
}

/** What one read decided: the pre-case conversation, the attached-case stop, or a refusal. */
type ReadDecision =
  | { readonly ok: true; readonly kind: 'pre_case'; readonly conversation: IntakeConversation }
  | ConversationCaseAuthorizationRequired
  | ConversationFailure;

export class ConversationReadService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly now: () => Date;

  constructor(options: ConversationReadServiceOptions) {
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.now = options.now ?? (() => new Date());
  }

  /** `getConversation`: the caller's own State for C. */
  async readState(request: ConversationReadRequest): Promise<ConversationStateOutcome> {
    const decided = await this.decide(request);
    if (decided.ok === false || decided.kind === 'requires_case_authorization') return decided;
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

  /** `listMessages`: one page of currently authorized messages for C. */
  async readMessages(request: ConversationReadRequest): Promise<ConversationMessagePageOutcome> {
    const decided = await this.decide(request);
    if (decided.ok === false || decided.kind === 'requires_case_authorization') return decided;
    // A pre-case conversation has no message projection and no visibility watermark to page over,
    // so the whole page is empty and there is no cursor to hand out.
    return { ok: true, kind: 'page', status: 200, page: { messages: [], nextCursor: null } };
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
   * Re-read the authenticated tuple, its owner and the owner's conversation under their locks.
   *
   * The clock is read with the locked rows in hand, so lifetime, revocation, scope and retirement
   * are judged against the database's current state rather than any pre-lock read. The grant is
   * decided first and covers every answer the lock can return, so a credential that lost its
   * authority while this call waited keeps its `401`/`403` over the `404` a resource would give.
   */
  private async lock(tx: ConciergeTransactionScope, input: ReadInput): Promise<ReadDecision> {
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

    const at = this.now();
    const refusedGrant = lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, at);
    if (refusedGrant !== null) return refusedGrant;
    if (locked.kind !== 'locked') {
      return conversationFailure('not_found', 'conversation_not_found');
    }

    const { conversation } = locked;
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return refusedConversation;
    if (conversation.caseId !== null) return { ok: true, kind: 'requires_case_authorization' };
    return { ok: true, kind: 'pre_case', conversation };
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
