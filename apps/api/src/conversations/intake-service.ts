import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  isConciergePersistenceError,
  Prisma,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type ConversationScope,
  type IntakeConversation,
  type IntakeKid,
  type IntakePrincipal,
  type IntakeReceipt,
  type OccupiedTurnSlot,
} from '@teekirol/db';
import {
  assertUsableFingerprintKey,
  containsConfiguredProof,
  scanContent,
  type GuardFingerprintKey,
} from '@teekirol/guardrails';
import { webChatMessageId } from '@teekirol/integrations';
import { CODE_CEILINGS, type GuardReasonCode } from '@teekirol/shared-types';

import type { WebContentGate } from '../guardrails/content-gate.js';
import type { ResourceDirectoryPort } from '../cases/ports.js';
import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import {
  isTerminalChallengeProof,
  readConversationCaseAuthority,
  type TerminalChallengeProofState,
} from './case-read-authority.js';
import type { ConversationBearerCredential } from './credential.js';
import { isCanonicalUuidV4 } from './identifiers.js';
import type { SubjectBinding } from './keyring.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import {
  conversationFailure,
  utcIso,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import type { ConversationSessionLock } from './ports.js';
import { intersectScopes } from './scopes.js';

/**
 * The atomic intake of one API message.
 *
 * A send authenticates the credential, locks the conversation the subject owner holds, and then
 * decides the submission in the spec's order inside one transaction: the locked scope and clock,
 * the body, the proof check, the replay of an existing message id, the single unresolved turn, the
 * content gate and the reservation. Nothing may pre-empt that order, so a malformed message id
 * cannot answer `400` for a request that is really unauthenticated, and a refused submission cannot
 * spend an identity the caller resubmits.
 *
 * The same scoped `(C, M)` with the same exact text replays the original receipt, its `acceptedAt`
 * and its message id; a receipt is a tombstone, so a replay is a read. A different body for one `M`
 * is an audited conflict, and a witness this composition cannot verify is a spent key, never a
 * second admission. A proof-bearing body is audited and refused before any witness exists, so a
 * customer's code is never bound by a keyed digest of its own bytes.
 *
 * The locked grant is decided on the rows the lock read — for the `404`s it can return as well as
 * for a locked conversation — and once more with a fresh clock read after the gate wrote its own
 * decisions and immediately before the reservation, so a call that waited cannot commit a receipt
 * for a grant that expired or a conversation that retired meanwhile. Only a serialization race
 * re-runs the whole attempt, and only within a bounded number of attempts.
 *
 * The guard decision, its sanitized checkpoint, the restricted witness, the receipt and the sole
 * turn commit together, so a crash leaves no half-admitted message id behind. Nothing private
 * leaves the transaction: the outcome carries only the receipt.
 *
 * A genuinely new message of a conversation that already names a case is new *work*, and the worker
 * answers that work only on the case's current proof. Under the same session, principal, kid, owner
 * and conversation locks, and before the guard's admission or any receipt, this service therefore
 * proves the same case: its immutable Conversations origin, automation's ownership, the exact
 * resource and the one subject whose completed verification may read this conversation's private
 * address. A case whose proof no longer stands is answered with the contract's one `403
 * verification_required` and one owned refusal, and a challenge that is already over — expired,
 * locked or withheld — with `409 verification_unavailable`, because no fresh proof can be requested
 * on it. Either way nothing is created for the refusal — no receipt, no spent message id, no occupied
 * turn and no intent. Only the case is judged; the credential is never asked for a read scope it does
 * not have, because sending is its own grant.
 *
 * The bodyless retry answers the same receipt without a body. It decides the same credential,
 * route scope, subject and path identifiers — C and M, both refused before any ownership lookup, so
 * a malformed M names no owner and leaves no owned audit behind — then reads the receipt under the
 * conversation's row lock: the original 202 while the receipt is recoverable, `replay_unavailable`
 * once it is spent or past its replay window, and — after an absent message id has been spent as a
 * content-free tombstone under a grant the same transaction re-read with a fresh clock —
 * `intake_not_committed`, so a repeated retry and a late original converge on one answer. A live
 * receipt that still holds the unresolved slot is additionally bound to the presenting kid when the
 * scopes its locked rows grant hold the continuation grant of read *and* send; the binding is taken
 * under the conversation's session lock in a transaction of its own, after the row transaction that
 * decided the receipt has been released, and it never re-runs the precheck as authority: the owner
 * and address the precheck resolved are pinned, and a re-lock that resolves anybody else is refused
 * before any authority is appended.
 */

/** The witness domain: a digest of one delivery's exact text, not a content fingerprint. */
const WITNESS_DOMAIN = 'teekirol.conversations.intake-witness.v1';
const WITNESS_HEX = /^[a-f0-9]{64}$/;
/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;
/**
 * How many times one send or one retry may run whole.
 *
 * Only a genuine serialization or unique race re-runs the attempt, and a retry re-authenticates,
 * re-locks and re-reads the clock, so nothing is resumed from a transaction PostgreSQL aborted.
 * Every other answer — a refusal included — is final for the call.
 */
const DEFAULT_RETRY_LIMIT = 3;
const MIN_RETRY_LIMIT = 1;
const MAX_RETRY_LIMIT = 5;
/** The stored member a send needs, evaluated on the scopes the locked rows actually grant. */
const SEND_SCOPE = 'conversations_send' as const;
/**
 * The continuation grant a retry binding moves.
 *
 * Finishing unresolved work needs both halves: a kid that may only send can recover the receipt of
 * the message it sent, but it may not become the credential that continues that work.
 */
const CONTINUATION_SCOPES: readonly ConversationScope[] = [
  'conversations_read',
  'conversations_send',
];
/**
 * The one refusal an owned challenge that is already over answers: its guard decision and its wire
 * reason, both taken from the terminal stage the challenge itself reached.
 *
 * A challenge whose window closed is audited as the expired challenge it is, and one that ended
 * otherwise — locked, abandoned, or withheld by its issuance stage — as the challenge that is no
 * longer pending. The caller sees the contract's single `409 verification_unavailable` either way,
 * because which terminal state it was is not the customer's business.
 */
const TERMINAL_CHALLENGE_REFUSALS: Record<
  TerminalChallengeProofState,
  { readonly guard: GuardReasonCode; readonly reason: ConversationFailureReason }
> = {
  expired: { guard: 'challenge_expired', reason: 'challenge_expired' },
  locked: { guard: 'challenge_not_pending', reason: 'challenge_settled' },
};

/** The guard refusals that name an unusable request rather than refused content. */
const SHAPE_REFUSALS: readonly string[] = [
  'empty_text',
  'invalid_request_shape',
  'malformed_unicode',
  'unsupported_encoding',
];

export interface ConversationSendRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
  /** M: the client message id, a canonical lowercase UUIDv4. */
  readonly clientMessageId: string;
  /** The text exactly as submitted: measured, witnessed and admitted without normalisation. */
  readonly text: string;
}

/**
 * The bodyless retry of one message id.
 *
 * It names the same credential, subject and path identifiers as a send and nothing else: the
 * original body is never re-presented, never compared and never stored again.
 */
export interface ConversationRetryRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** C: the public conversation id, a canonical lowercase UUIDv4. */
  readonly conversationId: string;
  /** M: the client message id, a canonical lowercase UUIDv4. */
  readonly clientMessageId: string;
}

/** The 202 receipt, exactly as the wire contract states it. */
export interface ConversationReceiptWire {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly acceptedAt: string;
  readonly status: 'accepted';
}

export interface ConversationAcceptedOutcome {
  readonly ok: true;
  /** The internal outcome status: the HTTP adapter answers 202 with `receipt` as its body. */
  readonly status: 202;
  readonly receipt: ConversationReceiptWire;
}

export type ConversationSendOutcome = ConversationAcceptedOutcome | ConversationFailure;

export interface ConversationSendServiceOptions {
  readonly store: ConciergeStore;
  readonly authenticator: ConversationAuthenticator;
  readonly contentGate: WebContentGate;
  /** The version new admissions witness under; its version is stored on every receipt. */
  readonly witnessKey: GuardFingerprintKey;
  /** Versions a retained receipt may still be compared under, after a rotation. */
  readonly retainedWitnessKeys?: readonly GuardFingerprintKey[];
  /** Exact synthetic proof values that must never be witnessed or admitted. */
  readonly configuredProofs?: readonly string[];
  /**
   * The conversation's own session lock, as the legacy intake already provides it.
   *
   * An authorized rebind is the only caller of it: the binding is taken under that advisory lock,
   * on the collection's dedicated connection, so no protected transaction has to hold it or
   * reacquire it. It is required, because a rebind that cannot serialize on the conversation is
   * not an authorized binding at all.
   */
  readonly withChatSession: ConversationSessionLock;
  /**
   * The trusted directory an already-attached case is proved against, or nothing.
   *
   * A new message of a conversation whose case is already open is new work: the turn it occupies is
   * answered by the worker as an ordinary verified turn of that case, which demands the case's
   * current proof. This directory is what lets the intake prove the same thing before it writes the
   * admission, so nothing is admitted that no later stage could support. It is composed only beside
   * the follow-up seam — the composition that will answer such a turn — and absent here the intake
   * admits exactly as it always did and contacts no directory.
   */
  readonly caseDirectory?: ResourceDirectoryPort | null;
  /** Attempts one send or retry may take, 1–5. Nothing is retried beyond this bound. */
  readonly retryLimit?: number;
  /** The injected server clock: callers never supply an instant. */
  readonly now?: () => Date;
}

interface SendInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly text: string;
}

/** The scoped shape both a send and a retry lock through: one tuple, one conversation. */
interface LockScopeInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly conversationId: string;
  /**
   * The owner an unprotected resolution already proposed, when there is one.
   *
   * The lock refuses a subject that now resolves to a different owner instead of re-pointing at it,
   * and a caller that pins one still compares the owner and address it locked with its own.
   */
  readonly expectedOwnerId?: string;
}

/** A bodyless retry's authenticated request: the same scope and path, and no text. */
interface RetryInput extends LockScopeInput {
  readonly clientMessageId: string;
}

/**
 * A retry that decided to bind, carrying the conversation the precheck resolved.
 *
 * The owner and the private address are read again inside the protected rebind and have to agree
 * with these before any authority is appended, so a binding never crosses to a conversation the
 * precheck did not resolve. The address only keys the session lock; it is never part of an answer,
 * never logged and never returned.
 */
interface RetryBinding extends RetryInput {
  /** The owner the precheck resolved: the rebind refuses a conversation owned by anyone else. */
  readonly expectedOwnerId: string;
  readonly address: string;
}

/** The rows one attempt re-read under their locks, with the instant it read them under. */
type LockedTarget =
  | {
      readonly kind: 'locked';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
      readonly at: Date;
    }
  /** The lock's own answer: a grant or a conversation refused before any receipt is read. */
  | { readonly kind: 'refused'; readonly outcome: ConversationSendOutcome };

/**
 * One attempt's result: settled answers the caller, retry hands the delivery back to the bounded
 * loop above it, which re-authorizes and re-locks from scratch.
 */
type AttemptResult =
  | { readonly kind: 'settled'; readonly outcome: ConversationSendOutcome }
  | { readonly kind: 'retry' };

/** What one retry's receipt transaction decided: the answer, or a binding still to be taken. */
type RetryDecision = AttemptResult | { readonly kind: 'rebind'; readonly binding: RetryBinding };

/** The scope one audited refusal is named by: a usable delivery id, or an opaque reference. */
interface RefusalScope {
  readonly clientMessageId?: string;
  readonly submissionRef?: string;
}

/** What a stored witness says about the body in hand. */
type WitnessCheck = 'equal' | 'different' | 'unavailable';

export class ConversationSendService {
  private readonly store: ConciergeStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly gate: WebContentGate;
  private readonly witnessKey: GuardFingerprintKey;
  private readonly witnessKeys: ReadonlyMap<string, GuardFingerprintKey>;
  private readonly proofs: readonly string[];
  private readonly sessionLock: ConversationSessionLock;
  private readonly caseDirectory: ResourceDirectoryPort | null;
  private readonly retryLimit: number;
  private readonly now: () => Date;

  constructor(options: ConversationSendServiceOptions) {
    assertUsableFingerprintKey(options.witnessKey);
    const retryLimit = options.retryLimit ?? DEFAULT_RETRY_LIMIT;
    if (
      !Number.isInteger(retryLimit) ||
      retryLimit < MIN_RETRY_LIMIT ||
      retryLimit > MAX_RETRY_LIMIT
    ) {
      throw new TypeError(
        `the retry limit must be an integer between ${MIN_RETRY_LIMIT} and ${MAX_RETRY_LIMIT}`,
      );
    }
    const keys = new Map<string, GuardFingerprintKey>([
      [options.witnessKey.keyVersion, options.witnessKey],
    ]);
    for (const key of options.retainedWitnessKeys ?? []) {
      assertUsableFingerprintKey(key);
      // A version decides which key verified a retained receipt, so two keys for one version
      // would make that decision depend on ring order.
      if (keys.has(key.keyVersion)) throw new TypeError('a witness key version is declared twice');
      keys.set(key.keyVersion, key);
    }
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.gate = options.contentGate;
    this.witnessKey = options.witnessKey;
    this.witnessKeys = keys;
    this.proofs = options.configuredProofs ?? [];
    this.sessionLock = options.withChatSession;
    this.caseDirectory = options.caseDirectory ?? null;
    this.retryLimit = retryLimit;
    this.now = options.now ?? (() => new Date());
  }

  async send(request: ConversationSendRequest): Promise<ConversationSendOutcome> {
    // Syntactic credential refusal first: the cheapest check and the one the whole processing
    // order hangs off. Everything else is decided per attempt, because a retry must re-authorize.
    const parsed = this.authenticator.parseAuthorization(request.authorization);
    if (!parsed.ok) return conversationFailure('invalid_credential', parsed.reason);

    for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
      const result = await this.attempt(parsed.credential, request);
      if (result.kind === 'settled') return result.outcome;
    }
    // A delivery that lost every attempt to a race is answered retryably, never unbounded.
    return temporarilyUnavailable('serialization_conflict');
  }

  /**
   * The bodyless retry of one message id: no text is accepted, required or re-sent.
   *
   * It authenticates exactly as a send does — credential, the `retry` route scope, subject, then C
   * — and repeats that whole authentication per attempt, so a bounded re-run re-authorizes instead
   * of resuming. The receipt itself is decided under the conversation's row lock: the original 202
   * while it is recoverable, `replay_unavailable` once it is spent or expired, and
   * `intake_not_committed` after an absent message id has been spent as a content-free tombstone.
   * A live receipt that still holds the unresolved turn is additionally bound to this presenting kid
   * when that kid holds the continuation grant, which happens under the conversation's session lock
   * in a transaction of its own — never inside the row transaction that read the receipt.
   */
  async retry(request: ConversationRetryRequest): Promise<ConversationSendOutcome> {
    // Syntactic credential refusal first, for the same reason the send decides it first: the
    // rest of the order hangs off it, and a retry must re-authorize per attempt anyway.
    const parsed = this.authenticator.parseAuthorization(request.authorization);
    if (!parsed.ok) return conversationFailure('invalid_credential', parsed.reason);

    for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
      const result = await this.attemptRetry(parsed.credential, request);
      if (result.kind === 'settled') return result.outcome;
    }
    // An empty retry applies no effect, so a lost race is answered retryably, never unbounded.
    return temporarilyUnavailable('serialization_conflict');
  }

  /**
   * One whole authentication and send, in the spec's order: credential, route scope, subject and
   * path identifier, then the locked conversation and its body. The authentication is repeated
   * whole, so a later bounded retry above this method re-authorizes instead of resuming it.
   */
  private async attempt(
    credential: ConversationBearerCredential,
    request: ConversationSendRequest,
  ): Promise<AttemptResult> {
    const authenticated = await this.authenticator.authenticateCredential(credential);
    if (!authenticated.ok) return settled(authenticated);
    const { access } = authenticated;
    const scopeFailure = this.authenticator.authorizeOperation(access, 'send');
    if (scopeFailure !== null) return settled(scopeFailure);
    const bound = this.authenticator.bindSubject(request.subject, access);
    if (!bound.ok) return settled(bound);
    // C is judged before anything is locked, so a malformed path cannot mask the answer the
    // conversation itself would give, and no row is read for it.
    if (!isCanonicalUuidV4(request.conversationId)) {
      return settled(conversationFailure('invalid_request', 'malformed_conversation_id'));
    }

    const input: SendInput = { ...request, access, subjectBindings: bound.subjectBindings };
    try {
      return settled(await this.store.transaction(access.companyId, (tx) => this.runSend(tx, input)));
    } catch (error) {
      return this.attemptFailure(error);
    }
  }

  /**
   * One whole authentication and empty retry, in the same order: credential, the `retry` scope,
   * subject, then both path identifiers C and M, then the locked conversation and its receipt.
   *
   * The receipt decision runs in a transaction of its own, so it releases its locks before an
   * authorized rebind takes the conversation's session lock. A genuine race at either stage re-runs
   * the whole attempt, which re-authenticates and re-locks from scratch.
   */
  private async attemptRetry(
    credential: ConversationBearerCredential,
    request: ConversationRetryRequest,
  ): Promise<AttemptResult> {
    const authenticated = await this.authenticator.authenticateCredential(credential);
    if (!authenticated.ok) return settled(authenticated);
    const { access } = authenticated;
    const scopeFailure = this.authenticator.authorizeOperation(access, 'retry');
    if (scopeFailure !== null) return settled(scopeFailure);
    const bound = this.authenticator.bindSubject(request.subject, access);
    if (!bound.ok) return settled(bound);
    // Both path identifiers are judged before anything is locked, so neither a malformed C nor a
    // malformed M can mask the answer the conversation itself would give, and no row is read for
    // either. A retry's M is a path identifier like C, not a body field: it is refused here, before
    // any owner is resolved, so the refusal carries no owned content audit.
    if (!isCanonicalUuidV4(request.conversationId)) {
      return settled(conversationFailure('invalid_request', 'malformed_conversation_id'));
    }
    if (!isCanonicalUuidV4(request.clientMessageId)) {
      return settled(conversationFailure('invalid_request', 'malformed_client_message_id'));
    }

    const input: RetryInput = {
      access,
      subjectBindings: bound.subjectBindings,
      conversationId: request.conversationId,
      clientMessageId: request.clientMessageId,
    };
    let decision: RetryDecision;
    try {
      decision = await this.store.transaction(access.companyId, (tx) => this.runRetry(tx, input));
    } catch (error) {
      return this.attemptFailure(error);
    }
    // The row transaction that decided the receipt has committed or rolled back and released its
    // locks; only now is the conversation's session lock taken, for the binding alone.
    if (decision.kind !== 'rebind') return decision;
    try {
      return settled(await this.rebind(decision.binding));
    } catch (error) {
      return this.attemptFailure(error);
    }
  }

  /**
   * One attempt answered a failure: a genuine race re-runs the whole attempt and every other
   * answer — a lock's authority refusal included — is final for the call.
   */
  private attemptFailure(error: unknown): AttemptResult {
    // A genuine race re-runs the whole attempt: two writers of one unique row, a transaction
    // PostgreSQL aborted, or a reservation that found the receipt another writer committed.
    // Nothing else is replayed.
    if (isSerializationConflict(error)) return { kind: 'retry' };
    // The lock's own authority answer. The transaction is already rolled back, so the refusal
    // leaves no receipt, no checkpoint and no refusal record behind.
    if (error instanceof IntakeRollbackError) return settled(error.outcome);
    if (error instanceof IntakeUnavailableError) {
      return settled(temporarilyUnavailable(error.reason));
    }
    // One subject whose retained aliases name two owners is a crossed write, refused rather
    // than resolved by picking one.
    if (isConciergePersistenceError(error) && error.code === 'conflict') {
      return settled(temporarilyUnavailable('subject_alias_conflict'));
    }
    // Anything else came out of the transaction boundary itself: one bounded typed 503 with one
    // Retry-After, never a raw error, message or identifier.
    return settled(temporarilyUnavailable('persistence_unavailable'));
  }

  /**
   * Re-read the authenticated tuple, its owner and the owner's conversation under their locks.
   *
   * The clock is read with the locked rows in hand, so grant, scope and retention are judged
   * against the database's current state rather than any pre-lock read. The grant is decided first
   * and covers every outcome the lock can return: a credential that expired, was revoked or lost
   * the send scope while this call waited for the lock keeps its own `401`/`403` precedence over the
   * `404` an absent owner or conversation would otherwise answer. An absent owner and an absent,
   * retired or unowned conversation are one answer: this principal has no such resource, and
   * nothing is created to make one.
   */
  private async lockTarget(
    tx: ConciergeTransactionScope,
    input: LockScopeInput,
  ): Promise<LockedTarget> {
    const { access } = input;
    const locked = await tx.intake.lockAccess({
      companyId: access.companyId,
      principalId: access.principalId,
      endpoint: access.endpoint,
      kidId: access.kidId,
      conversationId: input.conversationId,
      aliases: input.subjectBindings.map(({ keyVersion, subjectHmac }) => ({ keyVersion, subjectHmac })),
      ...(input.expectedOwnerId === undefined ? {} : { expectedOwnerId: input.expectedOwnerId }),
    });
    if (locked.kind === 'credential_not_found') {
      return { kind: 'refused', outcome: conversationFailure('invalid_credential', 'unknown_kid') };
    }

    const at = this.now();
    const refusedGrant = lockedGrantRefusal(locked.principal, locked.kid, SEND_SCOPE, at);
    if (refusedGrant !== null) return { kind: 'refused', outcome: refusedGrant };
    if (locked.kind !== 'locked') {
      return { kind: 'refused', outcome: conversationFailure('not_found', 'conversation_not_found') };
    }

    const { principal, kid, conversation } = locked;
    // Past its retention deadline the conversation keeps its receipt tombstones but admits and
    // replays nothing.
    const refusedConversation = lockedConversationRefusal(conversation, at);
    if (refusedConversation !== null) return { kind: 'refused', outcome: refusedConversation };
    return { kind: 'locked', principal, kid, conversation, at };
  }

  /**
   * One empty retry of one message id, decided under the conversation's row lock.
   *
   * Nothing here reads, requires or compares text, and M arrives already judged as a path
   * identifier: an existing receipt is answered from its own row, and an absent one is spent as a
   * tombstone before it is refused, with the grant re-read immediately before that spend. A live
   * receipt that still holds the unresolved turn is bound to this presenting kid only when the
   * scopes its locked rows grant hold the read *and* send halves of the continuation grant; that
   * binding is returned to the caller, because it has to be taken under the session lock in a
   * transaction of its own.
   */
  private async runRetry(
    tx: ConciergeTransactionScope,
    input: RetryInput,
  ): Promise<RetryDecision> {
    const { access } = input;
    const delivery = {
      companyId: access.companyId,
      principalId: access.principalId,
      conversationId: input.conversationId,
      clientMessageId: input.clientMessageId,
    };
    const target = await this.lockTarget(tx, input);
    if (target.kind === 'refused') return settled(target.outcome);
    const { principal, kid, conversation, at } = target;

    const existing = await tx.intake.readReceipt(delivery);
    if (existing === null) {
      // Nothing was ever admitted under this message id, so the id is spent as a content-free
      // tombstone *before* the caller is told that: a repeated retry reads that tombstone and a
      // delayed original send cannot enter afterward, so both converge on the same definitive 409.
      //
      // The clock and the locked grant are read once more immediately before that spend: a kid that
      // expired, was revoked or lost its scope while this call read the receipt must not consume an
      // M, and the refusal is answered without writing a receipt, checkpoint or guard decision.
      const spendAt = this.now();
      const refusedGrant = lockedGrantRefusal(principal, kid, SEND_SCOPE, spendAt);
      if (refusedGrant !== null) return settled(refusedGrant);

      const spent = await tx.intake.recordNegative(delivery);
      if (spent.kind === 'not_open') {
        return settled(conversationFailure('not_found', 'conversation_not_found'));
      }
      if (spent.kind === 'already_recorded') {
        // A row already holds this M, so nothing was spent and this retry may not claim the message
        // was absent: it answers from the receipt that now stands, decided under this same lock.
        return settled(this.spentReceipt(spent.receipt, this.now()) ?? accepted(spent.receipt));
      }
      return settled(conversationFailure('intake_not_committed', 'intake_not_committed'));
    }

    const refusedReceipt = this.spentReceipt(existing, at);
    if (refusedReceipt !== null) return settled(refusedReceipt);

    const occupied = await tx.intake.readOccupiedTurn(delivery);
    const holdsTurn = occupied !== null && occupied.clientMessageId === delivery.clientMessageId;
    // The continuation grant this binding would move is decided on the scopes the locked rows grant
    // now, not on the set the request authenticated with before the lock.
    const lockedScopes = intersectScopes(principal.scopeCeiling, kid.scopes);
    const mayBind =
      holdsTurn && grantsContinuation(lockedScopes) && existing.eligibleKidId !== access.kidId;
    if (!mayBind) {
      // The original receipt is everything this retry recovers: a send-only credential recovers it
      // without moving the continuation authority, and so does a receipt whose turn was released
      // or one already bound to this kid.
      return settled(accepted(existing));
    }
    return {
      kind: 'rebind',
      binding: {
        ...input,
        expectedOwnerId: conversation.ownerId,
        address: conversation.address,
      },
    };
  }

  /**
   * Bind this retry's kid to the exact receipt, under the conversation's session lock.
   *
   * The row transaction that decided the receipt has released its locks by now, so the advisory
   * lock is taken through the collection's own session port — outside any protected transaction,
   * and never reacquired inside one — and the binding then runs in a transaction of its own.
   */
  private rebind(binding: RetryBinding): Promise<ConversationSendOutcome> {
    const { companyId } = binding.access;
    return this.sessionLock(companyId, binding.address, () =>
      this.store.transaction(companyId, (tx) => this.runRebind(tx, binding)),
    );
  }

  /**
   * The protected binding itself: the authority, the owner, C and the same M are re-locked and the
   * clock is retaken before the append, because the precheck that asked for this binding is only a
   * filter. An owner, tenant, kid, conversation or deadline that moved since then decides here.
   */
  private async runRebind(
    tx: ConciergeTransactionScope,
    binding: RetryBinding,
  ): Promise<ConversationSendOutcome> {
    const { access } = binding;
    const delivery = {
      companyId: access.companyId,
      principalId: access.principalId,
      conversationId: binding.conversationId,
      clientMessageId: binding.clientMessageId,
    };
    const target = await this.lockTarget(tx, binding);
    if (target.kind === 'refused') return target.outcome;
    const { principal, kid, conversation } = target;

    // The owner and the address the empty retry resolved are pinned into this transaction: the
    // precheck is only a filter, so a conversation this lock now resolves to another owner, or one
    // whose address is no longer the one the session lock was taken on, is refused before any
    // authority is appended and nothing crosses from one conversation to another.
    if (
      conversation.ownerId !== binding.expectedOwnerId ||
      conversation.address !== binding.address
    ) {
      return temporarilyUnavailable('conversation_binding_mismatch');
    }

    // The continuation grant is re-decided on the rows this transaction locked: a kid that lost
    // either half of it since the empty retry read it becomes the authority of nothing.
    if (!grantsContinuation(intersectScopes(principal.scopeCeiling, kid.scopes))) {
      return conversationFailure('insufficient_scope', 'missing_scope');
    }

    // The exact receipt of this conversation and message id, read under the conversation lock that
    // this transaction holds and the repository repeats before it appends.
    const existing = await tx.intake.readReceipt(delivery);
    if (existing === null) return conversationFailure('not_found', 'conversation_not_found');

    // The clock is retaken immediately before the append, so the binding answers for the state this
    // transaction now holds rather than the state the empty retry saw.
    const at = this.now();
    const refusedGrant =
      lockedGrantRefusal(principal, kid, SEND_SCOPE, at) ??
      lockedConversationRefusal(conversation, at);
    if (refusedGrant !== null) return refusedGrant;
    const refusedReceipt = this.spentReceipt(existing, at);
    if (refusedReceipt !== null) return refusedReceipt;

    // A receipt that already names this kid needs no second binding: the authority history is
    // append-only, so a repeat of the same retry adds nothing to it.
    if (existing.eligibleKidId === access.kidId) return accepted(existing);

    const appended = await tx.intake.reauthorize({ ...delivery, kidId: access.kidId });
    if (appended.kind === 'bound') {
      // The queue's half of this rebind, in this same transaction and before the answer: the held
      // continuation of exactly this `(C, M)` is due at this instant again, with the bounded schedule it
      // was paused under reset and its generation advanced. It is the read+send grant proved above that
      // makes that continuation runnable, so it is made runnable here rather than left behind a pause a
      // later pass would have to wait out — and the generation it advances is what refuses a pause a
      // delayed pass derived from the state before this rebind. Nothing else about the retry changes: the
      // receipt, the authority history and the turn are the ones `reauthorize` just bound.
      await tx.proof.reauthorizeContinuation({
        companyId: delivery.companyId,
        conversationId: delivery.conversationId,
        clientMessageId: delivery.clientMessageId,
        at,
      });
      return accepted(existing);
    }
    if (appended.kind === 'not_found') {
      return conversationFailure('not_found', 'conversation_not_found');
    }
    // A kid that is not a live grant of this conversation's principal moves nothing; the refusal is
    // the bounded credential answer, never a partial binding.
    if (appended.kind === 'kid_mismatch') {
      return conversationFailure('invalid_credential', 'unknown_kid');
    }
    // The receipt moved under these locks — its turn was released, or it was spent or withheld —
    // so the answer is built from the receipt as it now stands: the original 202 while that is
    // still recoverable, and its typed 409 otherwise.
    return this.spentReceipt(appended.receipt, at) ?? accepted(appended.receipt);
  }

  /**
   * The bodyless refusal of a receipt already in hand, or `null` while it is recoverable.
   *
   * A negative tombstone carries no admission, so it can only answer that no content exists. An
   * accepted receipt is recoverable exactly while the replay access it proves is open: it is
   * admitted, carries its message id and acceptance instant, was not disposed and is inside its
   * replay window — the same liveness the repository binds a retry under. A retry presents no text,
   * so nothing here compares bodies: an unreadable witness is not what makes a bodyless replay
   * unavailable.
   */
  private spentReceipt(existing: IntakeReceipt, at: Date): ConversationFailure | null {
    if (existing.state === 'negative') {
      return conversationFailure('intake_not_committed', 'intake_not_committed');
    }
    const { messageId, acceptedAt, disposedAt, replayExpiresAt } = existing;
    const recoverable =
      existing.state === 'accepted' &&
      messageId !== null &&
      acceptedAt !== null &&
      disposedAt === null &&
      replayExpiresAt !== null &&
      replayExpiresAt.getTime() > at.getTime();
    return recoverable ? null : conversationFailure('replay_unavailable', 'witness_unavailable');
  }

  private async runSend(
    tx: ConciergeTransactionScope,
    input: SendInput,
  ): Promise<ConversationSendOutcome> {
    const { access } = input;
    const target = await this.lockTarget(tx, input);
    if (target.kind === 'refused') return target.outcome;
    const { principal, kid, conversation, at } = target;

    if (!isCanonicalUuidV4(input.clientMessageId)) {
      // An owned but unusable message id is still an owned refusal, so it leaves a durable typed
      // decision. It is named by a server-generated opaque reference rather than by the malformed
      // value, so nothing the caller submitted ever becomes part of a decision identity.
      await this.auditRefusal(
        tx,
        conversation,
        { submissionRef: randomUUID() },
        'invalid_request_shape',
        at,
      );
      return conversationFailure('invalid_request', 'malformed_client_message_id');
    }
    const refusalScope: RefusalScope = { clientMessageId: input.clientMessageId };

    // The complete body is measured before any trim and against an inclusive ceiling, so a padded
    // submission is refused on its real size and a whitespace-only oversized one is a `413`, never
    // an empty-text `400`. An oversized body commits its typed size decision and nothing else:
    // no receipt, no checkpoint and no turn.
    const text = input.text;
    if (typeof text !== 'string') {
      await this.auditRefusal(tx, conversation, refusalScope, 'invalid_request_shape', at);
      return conversationFailure('invalid_request', 'content_refused');
    }
    if (text.length > CODE_CEILINGS.messageBodyCodeUnits) {
      await this.auditRefusal(tx, conversation, refusalScope, 'body_too_large', at);
      return conversationFailure('payload_too_large', 'text_too_large');
    }
    if (text.trim().length === 0) {
      await this.auditRefusal(tx, conversation, refusalScope, 'empty_text', at);
      return conversationFailure('invalid_request', 'content_refused');
    }

    // A proof is decided before any witness exists — for a new message id and for an existing one
    // alike — so a code the customer typed into free text is refused and audited and never bound
    // by a keyed digest of its own bytes. The configured value is checked first, then the labelled
    // detector, and a scan that could not collect every match is refused as if it had found one.
    const proof = proofRefusal(text, this.proofs);
    if (proof !== null) {
      await this.auditRefusal(tx, conversation, refusalScope, proof, at);
      return conversationFailure('content_refused', 'content_refused');
    }

    // An existing message id is answered from its own row before a new message is refused for the
    // occupied turn, and before anything is admitted for it.
    const delivery = {
      companyId: access.companyId,
      principalId: access.principalId,
      conversationId: conversation.conversationId,
      clientMessageId: input.clientMessageId,
    };
    const existing = await tx.intake.readReceipt(delivery);
    if (existing !== null) return this.replay(tx, conversation, existing, input, at);

    const occupied = await tx.intake.readOccupiedTurn(delivery);
    if (occupied !== null) {
      // The conversation's single unresolved turn is another message's. Nothing is consumed for
      // this one, so its message id stays available once the turn is free.
      //
      // One occupied turn is not the ordinary case and is not answered as one: an admission whose own
      // recovery window has already ended is cleanup's work, and this fresh turn is deferred retryably
      // until that fenced retirement has run. It is deliberately neither a `turn_pending` refusal —
      // which would tell the customer their message waits behind live work — nor a new admission
      // queued behind expired work, and no receipt, checkpoint, spent key or slot is written for it.
      if (await this.isRetentionOwed(tx, delivery, conversation, occupied, at)) {
        return conversationFailure('temporarily_unavailable', 'retention_pending', {
          retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
        });
      }
      await this.auditRefusal(tx, conversation, refusalScope, 'turn_pending', at);
      return conversationFailure('turn_pending', 'turn_occupied');
    }

    const refusedCase = await this.newCaseRefusal(tx, conversation);
    if (refusedCase !== null) return refusedCase;

    const verdict = await this.gate.admitInboundWithin(tx.guard, {
      companyId: access.companyId,
      sessionId: conversation.sessionId,
      address: conversation.address,
      clientMessageId: input.clientMessageId,
      text,
      receivedAt: utcIso(at),
      ...(conversation.caseId === null ? {} : { caseId: conversation.caseId }),
    });
    if (verdict.kind === 'unavailable') throw new IntakeUnavailableError('guard_unavailable');
    if (verdict.kind === 'refused') return refusalFailure(verdict.reason.code);
    const checkpointId = verdict.checkpointId;
    // Only the recorded decision may admit, and only with the checkpoint it wrote in this same
    // transaction: an admission without one is a fault, not a reason to write a bare receipt.
    if (checkpointId === undefined) throw new IntakeUnavailableError('guard_unavailable');

    // The clock is read once more, after the guard's own decisions were written and immediately
    // before the reservation: a send paused while the guard ran must not commit a receipt under a
    // grant that expired meanwhile, nor for a conversation that retired. Throwing rolls the whole
    // intake back — the guard's decisions included — so neither answer leaves a write behind.
    const reserveAt = this.now();
    const late =
      lockedGrantRefusal(principal, kid, SEND_SCOPE, reserveAt) ??
      lockedConversationRefusal(conversation, reserveAt);
    if (late !== null) throw new IntakeRollbackError(late);

    const reserved = await tx.intake.reserveAccepted({
      ...delivery,
      admittingKidId: access.kidId,
      checkpointId,
      decisionId: verdict.decisionId,
      messageId: webChatMessageId({
        companyId: access.companyId,
        address: conversation.address,
        clientMessageId: input.clientMessageId,
      }),
      witness: {
        digest: this.witness(input, this.witnessKey).toString('hex'),
        keyVersion: this.witnessKey.keyVersion,
      },
    });
    // This transaction holds the conversation row, so neither a recorded key nor an occupied turn
    // can appear underneath it: either one is a crossed state that must roll this admission back
    // rather than answer from a row another writer left.
    if (reserved.kind === 'occupied') throw new IntakeUnavailableError('turn_occupied');
    if (reserved.kind === 'recorded') throw new IntakeUnavailableError('serialization_conflict');
    if (reserved.kind === 'not_open') throw new IntakeUnavailableError('persistence_unavailable');
    return accepted(reserved.receipt);
  }

  /**
   * Whether the admission occupying this conversation's turn is cleanup's own outstanding work.
   *
   * The slot names the exact message id that holds it, so its receipt is read through the same scoped
   * delivery and nothing else, and the conversation this transaction already holds is read beside it:
   * the admission is closed at the earlier of the receipt's recovery deadline and the conversation's
   * own retirement deadline, exactly as the retention pass judges it. A message accepted within 24
   * hours of a conversation's 30-day retirement is therefore cleanup's work at that retirement, not a
   * turn this customer waits behind. A receipt that is absent, spent, negative or still inside both
   * windows is not this answer, and neither is a slot whose admission has already been disposed of.
   *
   * Nothing is written and nothing is consumed: the caller answers a fresh turn with a retryable
   * deferral and leaves this message id free for the cleanup to release.
   */
  private async isRetentionOwed(
    tx: ConciergeTransactionScope,
    delivery: {
      readonly companyId: string;
      readonly principalId: string;
      readonly conversationId: string;
    },
    conversation: IntakeConversation,
    occupied: OccupiedTurnSlot,
    at: Date,
  ): Promise<boolean> {
    const holding = await tx.intake.readReceipt({
      companyId: delivery.companyId,
      principalId: delivery.principalId,
      conversationId: delivery.conversationId,
      clientMessageId: occupied.clientMessageId,
    });
    if (holding === null || holding.state !== 'accepted') return false;
    // The conversation's own retirement is the second deadline and the earlier one decides. It is
    // read on the row this transaction holds, so no page and no clock decides it here.
    if (conversation.retiredAt !== null || conversation.retireAt.getTime() <= at.getTime()) return true;
    if (holding.replayExpiresAt === null) return false;
    return holding.replayExpiresAt.getTime() <= at.getTime();
  }

  /**
   * The answer for a message id this conversation already holds. Equal exact text replays the
   * original receipt, different text is an audited conflict, and a witness this composition cannot
   * verify — absent, spent, expired or written under key material it no longer holds — is a spent
   * key. A negative tombstone carries no admission, so it can only answer that no content exists.
   */
  private async replay(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    existing: IntakeReceipt,
    input: SendInput,
    at: Date,
  ): Promise<ConversationSendOutcome> {
    if (existing.state === 'negative') {
      return conversationFailure('intake_not_committed', 'intake_not_committed');
    }
    const check = existing.state === 'accepted' ? this.compare(existing, input, at) : 'unavailable';
    if (check === 'unavailable') {
      return conversationFailure('replay_unavailable', 'witness_unavailable');
    }
    if (check === 'different') {
      await this.auditRefusal(
        tx,
        conversation,
        { clientMessageId: input.clientMessageId },
        'replay_conflict',
        at,
      );
      return conversationFailure('message_conflict', 'text_conflict');
    }
    return accepted(existing);
  }

  /**
   * Compare the body in hand with the receipt's restricted witness, in constant time. The receipt
   * names the key version that wrote its digest, so a rotation keeps old receipts comparable, and a
   * version this composition does not hold is a key it cannot verify rather than a mismatch it may
   * overwrite. The witness lives exactly as long as the replay access it proves.
   */
  private compare(existing: IntakeReceipt, input: SendInput, at: Date): WitnessCheck {
    const { witnessDigest, witnessKeyVersion, witnessExpiresAt, replayExpiresAt } = existing;
    if (witnessDigest === null || witnessKeyVersion === null) return 'unavailable';
    if (!WITNESS_HEX.test(witnessDigest)) return 'unavailable';
    if (witnessExpiresAt === null || witnessExpiresAt.getTime() <= at.getTime()) return 'unavailable';
    if (replayExpiresAt === null || replayExpiresAt.getTime() <= at.getTime()) return 'unavailable';
    const key = this.witnessKeys.get(witnessKeyVersion);
    if (key === undefined) return 'unavailable';
    return timingSafeEqual(Buffer.from(witnessDigest, 'hex'), this.witness(input, key))
      ? 'equal'
      : 'different';
  }

  /**
   * The stable keyed digest of one delivery's exact text.
   *
   * The domain, the scoped delivery and `JSON.stringify(text)` are the only inputs. The
   * serialisation keeps every UTF-16 code unit distinct — a lone surrogate is escaped, not
   * replaced — so two bodies that differ anywhere in their code units never share a digest.
   */
  private witness(input: SendInput, key: GuardFingerprintKey): Buffer {
    const parts = [
      WITNESS_DOMAIN,
      input.access.companyId,
      input.access.principalId,
      input.conversationId,
      input.clientMessageId,
      JSON.stringify(input.text),
    ];
    const hmac = createHmac('sha256', key.secret);
    for (const part of parts) {
      hmac.update(part, 'utf8');
      hmac.update('\u0000', 'utf8');
    }
    return hmac.digest();
  }

  /**
   * The refusal a genuinely new message of an already-attached case owes, or `null` when the case
   * still carries it.
   *
   * A message admitted here becomes the conversation's new held turn, and the worker answers that
   * turn only on the case's *current* proof: the immutable `conversations_v1` origin, automation's
   * ownership of the case, the exact resource the completed verification was scoped to and the one
   * subject the directory names for this conversation's own private address. A case whose proof is
   * no longer live therefore cannot carry the turn, so the admission is refused here rather than
   * written and paused later: one owned refusal is recorded under this transaction's own guard
   * writer, no receipt is committed, no message id is spent and no turn slot is taken. The refusal is
   * named by a server-generated opaque reference, not by the caller's message id, because that id is
   * deliberately still unspent: the same delivery can be admitted once the case is proved again.
   *
   * One refusal is *not* "prove this case again": the conversation's own challenge is already over.
   * The authority reports the challenge's persisted proof state beside the reason it refused, so a
   * proof refusal on a challenge that expired, was locked or was withheld by its issuance stage is
   * answered as `409 verification_unavailable` — no fresh proof can be requested on it, and the
   * operation's contract says exactly that. The state is never inferred from an unproven case: a case
   * whose origin, resource, owner or address no longer stands, and a directory that did not answer,
   * keep the answers they always had. Either way the answer is written as one owned refusal under this
   * transaction's own guard writer, so nothing is admitted, no message id is spent and no turn slot is
   * taken.
   *
   * Only a conversation that names a case is judged: a first message, an exact replay and a message
   * whose turn is still occupied never reach this check. A composition without the follow-up seam
   * has no directory, and then nothing is asked and nothing is refused. A directory that did not
   * answer, and an own issuance this read could not resolve into a fact or a stage, are outages
   * rather than decisions about the case: they roll the whole intake back and are answered retryably.
   */
  private async newCaseRefusal(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
  ): Promise<ConversationFailure | null> {
    const directory = this.caseDirectory;
    if (conversation.caseId === null || directory === null) return null;

    const checkedAt = this.now();
    const authority = await readConversationCaseAuthority(tx, directory, {
      conversation,
      at: checkedAt,
    });
    if (authority.ok) return null;
    if (authority.reason === 'directory_unavailable') {
      throw new IntakeUnavailableError('persistence_unavailable');
    }
    // The conversation's own issuance could not be resolved into a fact or a stage — an activation whose
    // required record does not resolve, an ambiguity of exact candidates, a row shape this release cannot
    // classify, or an activation this read could not read again. That is the same unavailability as a
    // directory that did not answer: nothing is decided about this case, so no refusal is recorded, no
    // message id is spent and no turn is taken, and the whole intake rolls back for the caller to retry.
    if (authority.kind === 'issuance_unresolved') {
      throw new IntakeUnavailableError('persistence_unavailable');
    }
    // The challenge's own persisted stage, where this refusal is one of the challenge's rather than lost
    // authority: only a terminal stage answers `409 verification_unavailable`, and a refusal that
    // classifies nothing (the integrity answer above) never reaches this branch.
    if (authority.kind === 'challenge_proof' && isTerminalChallengeProof(authority.proofState)) {
      const refusal = TERMINAL_CHALLENGE_REFUSALS[authority.proofState];
      await this.auditRefusal(
        tx,
        conversation,
        { submissionRef: randomUUID() },
        refusal.guard,
        checkedAt,
      );
      return conversationFailure('verification_unavailable', refusal.reason);
    }
    await this.auditRefusal(
      tx,
      conversation,
      { submissionRef: randomUUID() },
      'verification_required',
      checkedAt,
    );
    return conversationFailure('verification_required', 'case_unproven');
  }

  /**
   * Record one typed refusal beside the work it refuses, through the caller's own guard scope, so
   * it commits or rolls back with this intake. The refusal is named by the delivery's message id
   * when there is a usable one, and by an opaque reference otherwise, so no rejected value ever
   * becomes part of a decision identity. A ledger that cannot record it throws: the caller is
   * answered retryably rather than refused without an audit.
   */
  private async auditRefusal(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    scope: RefusalScope,
    reason: GuardReasonCode,
    at: Date,
  ): Promise<void> {
    const recorded = await this.gate.refuseInboundWithin(tx.guard, {
      companyId: conversation.companyId,
      sessionId: conversation.sessionId,
      ...(scope.clientMessageId === undefined ? {} : { clientMessageId: scope.clientMessageId }),
      ...(scope.submissionRef === undefined ? {} : { submissionRef: scope.submissionRef }),
      reason,
      receivedAt: utcIso(at),
      ...(conversation.caseId === null ? {} : { caseId: conversation.caseId }),
    });
    if (recorded !== 'recorded') throw new IntakeUnavailableError('guard_unavailable');
  }
}

/**
 * Whether a credential may take the continuation authority of one unresolved receipt.
 *
 * Both halves are required: recovering the receipt of a message one sent is a send-only caller's
 * business, but becoming the credential that finishes that work needs read as well.
 */
function grantsContinuation(scopes: readonly ConversationScope[]): boolean {
  return CONTINUATION_SCOPES.every((scope) => scopes.includes(scope));
}

/** The receipt outcome, built only from an admitted receipt of this exact delivery. */
function accepted(receipt: IntakeReceipt): ConversationAcceptedOutcome {
  const { messageId, acceptedAt } = receipt;
  if (messageId === null || acceptedAt === null) {
    throw new IntakeUnavailableError('persistence_unavailable');
  }
  return {
    ok: true,
    status: 202,
    receipt: {
      conversationId: receipt.conversationId,
      clientMessageId: receipt.clientMessageId,
      messageId,
      acceptedAt: utcIso(acceptedAt),
      status: 'accepted',
    },
  };
}

/**
 * The proof refusal a submission carries, or `null` when it carries none.
 *
 * A configured synthetic value and a labelled verification secret are one detection: the value is
 * never returned, and the caller learns only that a proof is present. A scan that could not
 * collect every match is refused as if it had found one, because a proof it could not report
 * would otherwise reach a witness.
 */
function proofRefusal(
  text: string,
  configuredProofs: readonly string[],
): GuardReasonCode | null {
  if (containsConfiguredProof(text, configuredProofs)) return 'verification_secret';
  const scan = scanContent(text, { configuredProofs });
  if (scan.spans.some((span) => span.detectorClass === 'verification_secret')) {
    return 'verification_secret';
  }
  return scan.saturated ? 'detector_saturated' : null;
}

/**
 * The failure one recorded refusal answers with. The guard's own reason is committed beside the
 * refusal, so this only names the bounded code the caller sees: an oversized body is the size
 * contract, a submission the shape refused is a request error, and every other refusal is content
 * the policy will not admit.
 */
function refusalFailure(reason: string): ConversationFailure {
  if (reason === 'body_too_large') return conversationFailure('payload_too_large', 'text_too_large');
  if (SHAPE_REFUSALS.includes(reason)) {
    return conversationFailure('invalid_request', 'content_refused');
  }
  return conversationFailure('content_refused', 'content_refused');
}

/** The one shape of a temporary refusal: typed, bounded and carrying integer `Retry-After`. */
function temporarilyUnavailable(reason: ConversationFailureReason): ConversationFailure {
  return conversationFailure('temporarily_unavailable', reason, {
    retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
  });
}

/** A genuine race: two transactions wrote the same unique row, or PostgreSQL aborted one. */
function isRetryableRace(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002' || error.code === 'P2034') return true;
    if (error.code === 'P2010') {
      const raw = (error.meta as { code?: string } | null | undefined)?.code;
      return raw === '40001' || raw === '40P01' || raw === '23505';
    }
    return false;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505';
}

/**
 * The only failures that re-run the whole attempt: a race PostgreSQL aborted or a duplicate
 * unique row, and a reservation that found the receipt another writer committed under this same
 * lock. Every other failure answers without replaying anything.
 */
function isSerializationConflict(error: unknown): boolean {
  return (
    isRetryableRace(error) ||
    (error instanceof IntakeUnavailableError && error.reason === 'serialization_conflict')
  );
}

/** One settled attempt, as the bounded loops in `send` and `retry` read it. */
function settled(outcome: ConversationSendOutcome): AttemptResult {
  return { kind: 'settled', outcome };
}

/**
 * The authority answer taken after the guard ran.
 *
 * It carries the failure the caller sees and is thrown only to roll the whole intake back — the
 * guard's decisions and checkpoint included — so an expired grant or a retired conversation is
 * reported without committing a receipt or a refusal record for it.
 */
class IntakeRollbackError extends Error {
  readonly outcome: ConversationFailure;

  constructor(outcome: ConversationFailure) {
    super(outcome.reason);
    this.name = 'IntakeRollbackError';
    this.outcome = outcome;
  }
}

/** A suspect state that has to roll the whole intake back and answer a typed 503. */
class IntakeUnavailableError extends Error {
  readonly reason: ConversationFailureReason;

  constructor(reason: ConversationFailureReason) {
    super(reason);
    this.name = 'IntakeUnavailableError';
    this.reason = reason;
  }
}
