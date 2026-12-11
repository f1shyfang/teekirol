/**
 * Owner-scoped conversation intake.
 *
 * This namespace is the only place where one admitted message, the conversation's committed
 * admission order and the conversation's sole turn slot are written, and it exists so the guarded
 * admission of a later service can commit the guard decision, the sanitized checkpoint, the
 * restricted replay witness, the receipt and the slot in one company-bound transaction.
 *
 * Three properties are structural:
 *
 * - Every method names the authenticated tuple. There is no lookup by a public identifier alone: a
 *   principal and kid are re-read from the exact `(company, principal, endpoint)` and the subject
 *   owner is resolved from the retained versioned HMAC aliases of that tuple, so a row of another
 *   company, principal or endpoint cannot be read or written here. Every version of the one
 *   presented subject is matched in the same tuple and all of them have to name one owner: the
 *   owner is a single decision over the whole set, so an active and a retained version that were
 *   bound to different owners are refused instead of being resolved by picking the current one.
 * - The subject owner is resolved, never created. A read that finds no owner, no conversation or a
 *   retired conversation reports that state; it does not adopt an address, write an alias or open a
 *   conversation. Creation belongs to the start path.
 * - Locks are the row locks of the rows named in the fixed order: principal, kid, owner's
 *   conversation, then the admission's own receipt and derived records. No advisory lock is taken
 *   here, so a caller that already holds the session advisory lock cannot nest one, and no
 *   transaction of this module waits on model or provider IO while holding a row.
 */
import { randomUUID } from 'node:crypto';

import { ConversationScope, Prisma } from '@prisma/client';
import type {
  ConversationReceiptState,
  ConversationReceipt as ConversationReceiptRow,
} from '@prisma/client';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';

/** One provisioned partner principal, as re-read under its row lock. */
export interface IntakePrincipal {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopeCeiling: readonly ConversationScope[];
  /** Non-null means every outstanding conversation and work row of this principal is fenced. */
  readonly retiredAt: Date | null;
}

/** One credential grant, as re-read under its row lock. Never the digest: it is not ours to reuse. */
export interface IntakeKid {
  readonly kidId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopes: readonly ConversationScope[];
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

/**
 * One conversation, as re-read under its row lock.
 *
 * `sessionId` and `address` are the conversation's private internal identifiers. They are returned
 * here for the app's own stable derivations — the `webChatMessageId` of an admitted message and the
 * scope of this conversation's checkpoint — and never for a public answer: no partner receives them,
 * no lookup resolves a conversation by either of them, and no legacy resolver may see them.
 */
export interface IntakeConversation {
  readonly conversationId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  /** The internal session id: private, internal-only, never derived from the public conversation. */
  readonly sessionId: string;
  /** The conversation's own generated address: private, internal-only, never returned to a caller. */
  readonly address: string;
  /** Null until the case, its immutable origin and the link commit together. */
  readonly caseId: string | null;
  /** The committed admission order; a receipt's ordinal is allocated from this under the lock. */
  readonly admissionCounter: bigint;
  readonly createdAt: Date;
  readonly retireAt: Date;
  readonly retiredAt: Date | null;
}

/**
 * One message id of one conversation.
 *
 * An `accepted` row is the 202 receipt and the durable work identity. A `negative` row is only an
 * occupied key: it carries no acceptance time, message id, admission order, admitting kid, retry
 * binding, decision, checkpoint, witness or replay deadline, so a bodyless retry can never be
 * answered as if something had been admitted.
 */
export interface IntakeReceipt {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly messageId: string | null;
  readonly inboundRef: string | null;
  readonly acceptedAt: Date | null;
  readonly admissionOrdinal: bigint | null;
  readonly admittingKidId: string | null;
  readonly eligibleKidId: string | null;
  readonly witnessDigest: string | null;
  readonly witnessKeyVersion: string | null;
  readonly witnessExpiresAt: Date | null;
  readonly checkpointId: string | null;
  readonly decisionId: string | null;
  readonly state: ConversationReceiptState;
  readonly replayExpiresAt: Date | null;
  readonly disposedAt: Date | null;
}

/** The conversation's sole unresolved turn. The primary key is the conversation, so there is one. */
export interface OccupiedTurnSlot {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly reservedAt: Date;
}

/** One versioned binding of an authenticated subject: its HMAC under one accepted key version. */
export interface IntakeSubjectAlias {
  readonly keyVersion: string;
  readonly subjectHmac: string;
}

export interface LockConversationAccessInput {
  readonly companyId: string;
  readonly principalId: string;
  /** The configured endpoint the credential was issued for; it is part of the principal identity. */
  readonly endpoint: string;
  readonly kidId: string;
  /**
   * The versioned HMACs of the one presented subject: the active key version and any retained
   * version still accepted, as a bounded list.
   *
   * All of them are one subject, so the owner they resolve to has to be one owner. The list is
   * never treated as a candidate order: an active binding and a retained binding that disagree are
   * a conflict, not a fallback.
   */
  readonly aliases: readonly IntakeSubjectAlias[];
  readonly conversationId: string;
  /**
   * The owner an earlier, unprotected resolution proposed. When it disagrees with the owner the
   * retained aliases of this tuple resolve to the request is refused instead of being re-pointed at
   * another owner.
   */
  readonly expectedOwnerId?: string;
}

/** The authenticated tuple a grant lock names: the principal identity and the presenting kid. */
export interface LockConversationGrantInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly kidId: string;
}

/**
 * The grant re-read under its row locks.
 *
 * The two states are the two answers a caller can give before it reads any resource: the locked
 * principal and kid, or no credential of this exact company, principal and endpoint. Nothing about
 * expiry, revocation, retirement or scope is decided here — the rows are returned as they stand and
 * the caller judges them at the instant it reads beside them.
 */
export type LockConversationGrantResult =
  | { readonly kind: 'locked'; readonly principal: IntakePrincipal; readonly kid: IntakeKid }
  | { readonly kind: 'credential_not_found' };

/**
 * The outcome of re-reading an authenticated tuple under its locks.
 *
 * The four states are kept apart because they are different answers to the caller: an absent
 * credential is `401`, an absent owner is `404` and so is an absent, retired or unowned
 * conversation, and none of them is an empty success.
 */
export type LockConversationAccessResult =
  | {
      readonly kind: 'locked';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly ownerId: string;
      readonly conversation: IntakeConversation;
    }
  /** No principal of this exact company and endpoint, or no such kid of that principal. */
  | { readonly kind: 'credential_not_found' }
  /**
   * The subject was authenticated but this tuple retains no owner for it. Nothing was created.
   *
   * The locked principal and kid travel with the answer so the caller can still decide the grant
   * on the rows the lock actually read: a credential that expired, was revoked or lost a scope
   * while this call waited for the lock keeps its own precedence over this `404`. They are
   * internal evidence of the lock and are never part of a public answer.
   */
  | {
      readonly kind: 'owner_not_found';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
    }
  /**
   * The conversation is absent, retired, or not this owner's. Nothing was created.
   *
   * The locked grant and the owner the retained aliases resolved to travel with the answer for
   * the same reason: `404` is decided after the credential, never instead of it.
   */
  | {
      readonly kind: 'conversation_not_found';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly ownerId: string;
    };

export interface ReadIntakeReceiptInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}

export interface ReadOccupiedTurnInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
}

/**
 * The tenant tuple of one conversation a first case is bound to.
 *
 * The owner and the private address are part of the identity, not of the answer: a binding is
 * proven for exactly one owner's conversation, at the address that conversation was created with,
 * and the outer session advisory lock was taken on that address. A row of another company,
 * principal, owner or address is therefore indistinguishable from an absent one.
 */
export interface ConversationCaseBindingScope {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  /** The conversation's own private address: internal, never returned to a partner. */
  readonly address: string;
}

/** One case one conversation is being bound to. */
export interface BindCaseInput extends ConversationCaseBindingScope {
  readonly caseId: string;
}

/**
 * The outcome of writing the link.
 *
 * `bound` is the only answer that changed a row. `already_bound` is a conversation that names a
 * case already: the caller compares that case's own origin and customer binding before it reports
 * it as the same answer. `not_bindable` is a conversation that is absent, retired, past its
 * retention deadline or no longer at the named address. The last two wrote nothing.
 */
export type BindCaseResult =
  | { readonly kind: 'bound'; readonly caseId: string }
  | { readonly kind: 'already_bound'; readonly caseId: string }
  | { readonly kind: 'not_bindable' };

/**
 * One admission the caller has already decided.
 *
 * The caller supplies the genuine evidence of the decision it committed in this same transaction —
 * the intake decision, the sanitized checkpoint, the exact-text witness and the stable message id
 * it derived for that text. The repository derives everything else: the admission instant, the
 * committed ordinal, the scoped inbound reference the worker and an explicit retry resolve the work
 * by, and the exact 24-hour recovery window measured from that same admission instant. The reference
 * is never passed in, because only the conversation's own private session and this message id may
 * form it.
 */
export interface ReserveAcceptedIntakeInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The kid that admitted this text; the receipt keeps it as its admitting credential. */
  readonly admittingKidId: string;
  /** The stable server message id derived for exactly this admitted text. */
  readonly messageId: string;
  /** The sanitized checkpoint committed with this admission. */
  readonly checkpointId: string;
  /** The intake decision that authorized this admission. */
  readonly decisionId: string;
  /**
   * The keyed witness of the exact decoded text, before trim and redaction. It is written once,
   * can only ever be cleared, and cannot outlive the replay window.
   *
   * Its lifetime is not a caller input: the repository derives the invocation's recovery window
   * from the one acceptance instant it takes under the lock, so no caller can date, shorten or
   * lengthen the window a retained witness and receipt stay readable for.
   */
  readonly witness: {
    readonly digest: string;
    readonly keyVersion: string;
  };
}

/**
 * The outcome of a reservation.
 *
 * `recorded` and `occupied` are the two states a caller has to answer from under the same lock: an
 * existing message id is compared with its witness before a new one is refused for the occupied
 * slot. They are reported here as well, so the answer does not depend on interpreting a driver
 * error, and so a duplicate submission can never overwrite an occupied key.
 */
export type ReserveAcceptedIntakeResult =
  | { readonly kind: 'reserved'; readonly receipt: IntakeReceipt; readonly turn: OccupiedTurnSlot }
  /** This message id already holds a receipt in this conversation; nothing was written. */
  | { readonly kind: 'recorded'; readonly receipt: IntakeReceipt }
  /** Another admitted message holds the conversation's sole turn; no key was consumed. */
  | { readonly kind: 'occupied'; readonly slot: OccupiedTurnSlot }
  /** The conversation is absent, retired or past its retention deadline for this principal. */
  | { readonly kind: 'not_open' };

export interface RecordNegativeIntakeInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}

/**
 * The outcome of spending a message id that never committed.
 *
 * `already_recorded` keeps the first record standing, so a delayed original admission and a
 * repeated missing retry converge on the row that exists rather than on two answers.
 */
export type RecordNegativeIntakeResult =
  | { readonly kind: 'recorded'; readonly receipt: IntakeReceipt }
  | { readonly kind: 'already_recorded'; readonly receipt: IntakeReceipt }
  | { readonly kind: 'not_open' };

export interface ReauthorizeIntakeInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The kid presenting the exact bodyless retry; it must be one of this conversation's principal. */
  readonly kidId: string;
}

/**
 * The outcome of binding a retry credential to one exact receipt.
 *
 * The history is appended, never rewritten, so `sequence` is the binding's own place in it.
 * `not_live` covers a negative tombstone, a receipt that has been spent, withheld or is past its
 * replay window, a receipt whose turn has already been released, and a conversation that is retired
 * or past its retention deadline. The answer there is a denial rather than a new authority, and it
 * carries the receipt as it stands, so the caller answers from the receipt that was actually
 * admitted instead of inventing one.
 */
export type ReauthorizeIntakeResult =
  | {
      readonly kind: 'bound';
      readonly sequence: number;
      readonly boundAt: Date;
      readonly eligibleKidId: string;
    }
  /** No receipt of this exact conversation and message id under this principal. */
  | { readonly kind: 'not_found' }
  /** The receipt exists but may not take a binding: a tombstone, spent, withheld, expired or done. */
  | { readonly kind: 'not_live'; readonly receipt: IntakeReceipt }
  /** The kid is not a live grant of this conversation's principal. Nothing was written. */
  | { readonly kind: 'kid_mismatch' };

/**
 * One unit of admitted Conversations work, as the bounded queue scan reads it.
 *
 * The durable queue is the conversation's persisted session, the accepted receipt and the occupied
 * turn. Every field is a candidate, not an authority: the scan takes no lock and the worker re-reads
 * the binding under the conversation's row lock before it acts, so the candidate carries only the
 * keys that lock is taken with and the credential hint that decides which kid is re-read.
 *
 * `address` is the conversation's own private stored address — the key of its session advisory lock
 * — and never a derived or caller-supplied value. `eligibleKidId` is the kid an authorized bodyless
 * retry bound, which the worker may take as its optimistic credential; `admittingKidId` is the kid
 * that admitted the text. Neither is trusted: the locked re-read decides which one is current.
 */
export interface ConversationWorkCandidate {
  readonly conversationId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  /** The conversation's private stored address: internal, never returned to a partner. */
  readonly address: string;
  readonly clientMessageId: string;
  readonly admittingKidId: string | null;
  readonly eligibleKidId: string | null;
}

export interface ReadWorkCandidatesInput {
  readonly companyId: string;
  /** The configured endpoint this composition serves; part of every candidate's principal. */
  readonly endpoint: string;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/**
 * The whole binding one candidate names, as the worker re-resolves it under its row locks.
 *
 * The caller only names rows it read as a candidate; every field is re-read here, in the fixed order
 * principal, kid, owner's conversation, then the admission's own receipt and turn. Nothing is
 * adopted: a tuple that no longer matches is answered as absent or as a binding the caller must
 * abandon.
 */
export interface LockWorkBindingInput extends ConversationCaseBindingScope {
  readonly endpoint: string;
  readonly kidId: string;
  readonly clientMessageId: string;
}

/** The locked binding, or nothing. A null receipt or turn is a changed binding for the caller. */
export type LockWorkBindingResult =
  | {
      readonly kind: 'locked';
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
      readonly receipt: IntakeReceipt | null;
      readonly turn: OccupiedTurnSlot | null;
    }
  /** No principal or kid of this exact company, endpoint and principal: nothing is locked. */
  | { readonly kind: 'credential_not_found' }
  /** The conversation is absent for this company, principal, owner and address. */
  | { readonly kind: 'conversation_not_found' };

/**
 * The company-bound intake namespace of one transaction.
 *
 * Every method runs in the caller's transaction, so the guard decision, the checkpoint, the witness,
 * the receipt and the slot either all commit or none of them do. They are meant to be called in the
 * order the caller's protected operation performs them: `lockAccess` once, then the receipt and slot
 * reads, then at most one of `reserveAccepted` / `recordNegative`, and `reauthorize` for an explicit
 * retry of a live receipt.
 */
export interface ConversationIntakeRepository {
  /**
   * Re-read the authenticated principal and kid under their row locks, and nothing else.
   *
   * The principal is locked before the kid, so two requests for one credential can never deadlock on
   * the pair in opposite orders. This is the grant half of `lockAccess`, and its own caller is a route
   * with no conversation to resolve — a start, or a refusal that names only the principal-derived
   * scope: an expired, revoked, retired or narrowed grant is decided before anything is spent or
   * dispatched for it.
   */
  lockGrant(input: LockConversationGrantInput): Promise<LockConversationGrantResult>;
  /**
   * Re-read the authenticated tuple and its owner's conversation under their row locks.
   *
   * The grant is locked first, exactly as `lockGrant` does. The subject owner then comes from the
   * versioned HMAC aliases of this tuple: every presented version is matched in one statement and the
   * distinct owners are decided once, so several aliases of one owner are the same answer, two owners
   * are refused, and no alias is missed because it is not the current key version. The conversation is
   * locked through that owner, unretired. A caller that resolved a candidate owner outside the
   * transaction passes it as `expectedOwnerId` and a disagreement is refused instead of silently
   * re-pointed.
   *
   * The principal and kid the lock read travel with every outcome that read them — the `404`s
   * included — so the caller decides the grant (expiry, revocation, scope) on the locked rows
   * before it answers for a resource. They are internal evidence and never a public field.
   */
  lockAccess(input: LockConversationAccessInput): Promise<LockConversationAccessResult>;
  /** Read the receipt of exactly `(company, principal, conversation, M)`. Call it under the lock. */
  readReceipt(input: ReadIntakeReceiptInput): Promise<IntakeReceipt | null>;
  /** Read the conversation's sole occupying turn, through the conversation's own principal. */
  readOccupiedTurn(input: ReadOccupiedTurnInput): Promise<OccupiedTurnSlot | null>;
  /** Advance the committed admission order and write the admitted receipt and its slot. */
  reserveAccepted(input: ReserveAcceptedIntakeInput): Promise<ReserveAcceptedIntakeResult>;
  /** Spend a message id that never committed, as a content-free tombstone. */
  recordNegative(input: RecordNegativeIntakeInput): Promise<RecordNegativeIntakeResult>;
  /**
   * Append one explicit retry binding and point the live exact receipt at that kid.
   *
   * It binds only outstanding work: the conversation has to be live, the exact receipt of `(C, M)`
   * has to be admitted and unspent, that receipt has to be the one holding the conversation's sole
   * unresolved turn, and the presenting kid has to be a live grant of this conversation's principal.
   * Anything short of that writes nothing. The caller's protected retry has already rechecked its
   * live send under the shared session lock; this method only binds the retry to the receipt.
   */
  reauthorize(input: ReauthorizeIntakeInput): Promise<ReauthorizeIntakeResult>;
  /**
   * The bounded, non-locking scan of this company and endpoint's admitted, unfinished work.
   *
   * It reads only work a pass can actually progress: a live conversation inside its retention window
   * with an accepted, unspent receipt carrying a message, checkpoint, decision and acceptance
   * instant, the turn that receipt still occupies, and no prepared issuance intent for that exact
   * `(C, M)`. An attached case is a candidate too — the prepared intent may still be missing after a
   * restart — but only while it is still this checkpoint's own automation case on a proven
   * `conversations_v1` origin, so a case an operator claimed or paused cannot fill the bounded page.
   * The endpoint is part of the candidate's principal, so a work row of another composition's
   * endpoint is not this one's work.
   *
   * The answer is a bounded page in committed admission order, oldest first, and it takes no lock:
   * a worker that is only looking must not block the admission or the retry that commits beside it.
   * Every candidate is re-resolved under the conversation lock before it is acted on.
   */
  readWorkCandidates(input: ReadWorkCandidatesInput): Promise<ConversationWorkCandidate[]>;
  /**
   * Re-read one candidate's binding under its row locks, in the module's fixed order.
   *
   * The principal and the kid are locked first, then the conversation through its whole tenant
   * tuple and private address, then the admission's receipt and the turn it occupies. An expired,
   * revoked or retired grant is still returned as it stands: the caller decides the authority, on
   * the rows this lock actually read and the instant read beside them. Nothing is created, and a
   * retired conversation is returned too, so the caller answers for the state it holds.
   */
  lockWorkBinding(input: LockWorkBindingInput): Promise<LockWorkBindingResult>;
  /**
   * Lock C through its whole tenant tuple, including the private address, for a case binding.
   *
   * It is taken before the case exists, so the conversation a bind is decided for is the row this
   * transaction holds for the rest of the work: the case, its origin, its evidence, the message
   * attachment and the guard's decision. A retired conversation is returned as it stands.
   */
  lockCaseConversation(scope: ConversationCaseBindingScope): Promise<IntakeConversation | null>;
  /**
   * Write the conversation's case link once, as a compare-and-set.
   *
   * Only an unretired conversation inside its retention window, still at the named address and
   * still naming no case takes the link, so the deferred origin check at commit is decided about a
   * case this transaction bound, never about a row another writer moved. A conversation that
   * already names a case is reported with that case and is not rewritten: the caller proves that
   * case's origin and customer binding before it answers with it.
   */
  bindCase(input: BindCaseInput): Promise<BindCaseResult>;
}

interface PrincipalRow {
  readonly principalId: string;
  readonly companyId: string;
  readonly endpoint: string;
  readonly scopeCeiling: string[];
  readonly retiredAt: Date | null;
}

interface KidRow {
  readonly kidId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopes: string[];
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

interface ConversationRow {
  readonly conversationId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly address: string;
  readonly caseId: string | null;
  readonly admissionCounter: bigint;
  readonly createdAt: Date;
  readonly retireAt: Date;
  readonly retiredAt: Date | null;
}

interface AliasRow {
  readonly ownerId: string;
}

interface TurnRow {
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly reservedAt: Date;
}

interface SequenceRow {
  readonly sequence: number;
}

interface WorkCandidateRow {
  readonly conversationId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
  readonly clientMessageId: string;
  readonly admittingKidId: string | null;
  readonly eligibleKidId: string | null;
}

/** The bounded queue page: how many candidates one scan may name, and its default. */
const DEFAULT_WORK_SCAN = 16;
const MAX_WORK_SCAN = 64;

function workScanLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_WORK_SCAN;
  if (!Number.isInteger(limit) || limit < 1) {
    throw contractViolation('a work scan needs a positive whole page size', { limit });
  }
  return Math.min(limit, MAX_WORK_SCAN);
}

const SCOPE_MEMBERS: ReadonlySet<string> = new Set<string>(Object.values(ConversationScope));

/** A grant is read as the members this release knows, so an unknown one cannot be evaluated. */
function toScopes(stored: readonly string[], label: string): ConversationScope[] {
  return stored.map((scope) => {
    if (!SCOPE_MEMBERS.has(scope)) {
      throw contractViolation(`${label} grants a scope this release does not know`, { scope });
    }
    return scope as ConversationScope;
  });
}

function toPrincipal(row: PrincipalRow): IntakePrincipal {
  return {
    companyId: row.companyId,
    principalId: row.principalId,
    endpoint: row.endpoint,
    scopeCeiling: toScopes(row.scopeCeiling, 'the principal'),
    retiredAt: row.retiredAt,
  };
}

function toKid(row: KidRow): IntakeKid {
  return {
    kidId: row.kidId,
    companyId: row.companyId,
    principalId: row.principalId,
    endpoint: row.endpoint,
    scopes: toScopes(row.scopes, 'the kid'),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

function toConversation(row: ConversationRow): IntakeConversation {
  return {
    conversationId: row.conversationId,
    companyId: row.companyId,
    principalId: row.principalId,
    ownerId: row.ownerId,
    sessionId: row.sessionId,
    address: row.address,
    caseId: row.caseId,
    admissionCounter: row.admissionCounter,
    createdAt: row.createdAt,
    retireAt: row.retireAt,
    retiredAt: row.retiredAt,
  };
}

function toReceipt(row: ConversationReceiptRow): IntakeReceipt {
  return {
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    companyId: row.companyId,
    principalId: row.principalId,
    messageId: row.messageId,
    inboundRef: row.inboundRef,
    acceptedAt: row.acceptedAt,
    admissionOrdinal: row.admissionOrdinal,
    admittingKidId: row.admittingKidId,
    eligibleKidId: row.eligibleKidId,
    witnessDigest: row.witnessDigest,
    witnessKeyVersion: row.witnessKeyVersion,
    witnessExpiresAt: row.witnessExpiresAt,
    checkpointId: row.checkpointId,
    decisionId: row.decisionId,
    state: row.state,
    replayExpiresAt: row.replayExpiresAt,
    disposedAt: row.disposedAt,
  };
}

function toTurnSlot(row: TurnRow): OccupiedTurnSlot {
  return {
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    reservedAt: row.reservedAt,
  };
}

function toWorkCandidate(row: WorkCandidateRow): ConversationWorkCandidate {
  return {
    conversationId: row.conversationId,
    companyId: row.companyId,
    principalId: row.principalId,
    ownerId: row.ownerId,
    address: row.address,
    clientMessageId: row.clientMessageId,
    admittingKidId: row.admittingKidId,
    eligibleKidId: row.eligibleKidId,
  };
}

const MAX_REPLAY_SECONDS = 24 * 60 * 60;

/**
 * How many versions of one subject's HMAC a caller may present.
 *
 * The active key version and the retained versions still honoured for an in-flight request fit far
 * inside this bound. The list is capped rather than trusted, so no caller can turn one lookup into
 * an unbounded alias scan.
 */
const MAX_SUBJECT_ALIASES = 8;

/**
 * The presented subject bindings, refused here rather than sent to the database as a fragment.
 *
 * An empty list is a caller contract violation: nothing was authenticated, so there is nothing to
 * resolve. Each entry has to be the complete versioned binding, because a half-named alias would
 * silently widen the lookup.
 */
function assertSubjectAliases(
  companyId: string,
  principalId: string,
  aliases: readonly IntakeSubjectAlias[],
): readonly IntakeSubjectAlias[] {
  if (!Array.isArray(aliases) || aliases.length === 0) {
    throw contractViolation('at least one versioned subject alias is required', {
      companyId,
      principalId,
    });
  }
  if (aliases.length > MAX_SUBJECT_ALIASES) {
    throw contractViolation('a request may present only a bounded set of subject aliases', {
      companyId,
      principalId,
      presented: aliases.length,
      bound: MAX_SUBJECT_ALIASES,
    });
  }
  for (const alias of aliases) {
    if (
      typeof alias?.keyVersion !== 'string' ||
      alias.keyVersion.length === 0 ||
      typeof alias.subjectHmac !== 'string' ||
      alias.subjectHmac.length === 0
    ) {
      throw contractViolation('every subject alias needs a key version and an HMAC', {
        companyId,
        principalId,
        keyVersion: alias?.keyVersion ?? null,
      });
    }
  }
  return aliases;
}

export function createConversationIntakeRepository(
  context: RepositoryContext,
): ConversationIntakeRepository {
  const { tx } = context;

  /**
   * Lock and re-read the exact conversation of this company and principal, or nothing.
   *
   * The row is named by its whole tuple — company, principal and public id, plus the owner when the
   * caller resolved one — so a conversation of another principal, another owner or another company
   * is indistinguishable from an absent one. A retired conversation is returned with its
   * `retiredAt`, and each caller decides whether that is an absent resource or a closed one.
   */
  async function lockConversation(input: {
    companyId: string;
    principalId: string;
    conversationId: string;
    ownerId?: string;
  }): Promise<ConversationRow | null> {
    const ownerFilter =
      input.ownerId === undefined ? Prisma.empty : Prisma.sql`AND "ownerId" = ${input.ownerId}::uuid`;
    const rows = await tx.$queryRaw<ConversationRow[]>`
      SELECT "conversationId", "companyId", "principalId", "ownerId", "sessionId", "address", "caseId",
             "admissionCounter", "createdAt", "retireAt", "retiredAt"
      FROM "Conversation"
      WHERE "companyId" = ${input.companyId}::uuid
        AND "principalId" = ${input.principalId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        ${ownerFilter}
      FOR UPDATE`;
    return rows[0] ?? null;
  }

  /**
   * The conversation's own occupying turn, joined through the conversation so the principal has to
   * agree as well.
   */
  async function readOccupied(
    conversationId: string,
    companyId: string,
    principalId: string,
  ): Promise<OccupiedTurnSlot | null> {
    const rows = await tx.$queryRaw<TurnRow[]>`
      SELECT t."conversationId", t."clientMessageId", t."reservedAt"
      FROM "ConversationTurn" t
      JOIN "Conversation" c
        ON c."companyId" = t."companyId"
       AND c."conversationId" = t."conversationId"
      WHERE t."companyId" = ${companyId}::uuid
        AND t."conversationId" = ${conversationId}::uuid
        AND c."principalId" = ${principalId}::uuid`;
    const row = rows[0];
    return row === undefined ? null : toTurnSlot(row);
  }

  /** Re-read one receipt of the exact tuple, whoever wrote it. */
  async function readStoredReceipt(input: {
    companyId: string;
    principalId: string;
    conversationId: string;
    clientMessageId: string;
  }): Promise<IntakeReceipt | null> {
    const row = await tx.conversationReceipt.findFirst({
      where: {
        companyId: input.companyId,
        principalId: input.principalId,
        conversationId: input.conversationId,
        clientMessageId: input.clientMessageId,
      },
    });
    return row === null ? null : toReceipt(row);
  }

  /**
   * The one owner every presented version of the subject agrees on, or nothing.
   *
   * All bindings are matched in one statement and answered as a set of distinct owners, so the
   * decision is taken once, over the whole set. That is what keeps an active and a retained key
   * version from deciding the owner differently: an alias is never rewritten, so two versions of one
   * subject that were retained against two owners are a refusal, not a reason to prefer whichever
   * version happens to be current. The read takes no lock, because an alias is never updated, only
   * inserted for a subject that had no owner yet.
   */
  async function resolveOwner(input: {
    companyId: string;
    principalId: string;
    endpoint: string;
    aliases: readonly IntakeSubjectAlias[];
  }): Promise<AliasRow | null> {
    const bindings = Prisma.join(
      input.aliases.map(
        (alias) => Prisma.sql`(${alias.keyVersion}::varchar, ${alias.subjectHmac}::varchar)`,
      ),
      ', ',
    );
    const rows = await tx.$queryRaw<AliasRow[]>`
      SELECT DISTINCT "ownerId"
      FROM "ConversationSubjectAlias"
      WHERE "companyId" = ${input.companyId}::uuid
        AND "principalId" = ${input.principalId}::uuid
        AND "endpoint" = ${input.endpoint}
        AND ("hmacKeyVersion", "subjectHmac") IN (${bindings})
      LIMIT 2`;
    const owner = rows[0];
    if (owner === undefined) return null;
    if (rows.length > 1) {
      throw conflict('the authenticated subject aliases name more than one owner', {
        companyId: input.companyId,
        principalId: input.principalId,
        endpoint: input.endpoint,
        keyVersions: input.aliases.map((alias) => alias.keyVersion),
      });
    }
    return owner;
  }

  /**
   * The presenting kid, re-read as a live grant of this conversation's principal.
   *
   * A kid of another principal or company, a revoked or expired kid, and a kid whose principal has
   * been retired are one answer: no part of that credential may move a retry binding. The read takes
   * no lock, because the conversation is already locked and locking the kid here would invert the
   * principal-then-kid order every other method of this module takes.
   */
  async function readLiveGrant(input: {
    companyId: string;
    principalId: string;
    kidId: string;
    now: Date;
  }): Promise<string | null> {
    const rows = await tx.$queryRaw<{ kidId: string }[]>`
      SELECT k."kidId"
      FROM "ConversationKid" k
      JOIN "ConversationPrincipal" p
        ON p."companyId" = k."companyId"
       AND p."principalId" = k."principalId"
       AND p."endpoint" = k."endpoint"
      WHERE k."companyId" = ${input.companyId}::uuid
        AND k."principalId" = ${input.principalId}::uuid
        AND k."kidId" = ${input.kidId}::uuid
        AND k."revokedAt" IS NULL
        AND (k."expiresAt" IS NULL OR k."expiresAt" > ${input.now.toISOString()}::timestamptz)
        AND p."retiredAt" IS NULL`;
    const row = rows[0];
    return row === undefined ? null : row.kidId;
  }

  /**
   * Lock C through its whole tenant tuple, address included.
   *
   * The row named by another company, principal, owner or address is absent here, so a caller can
   * neither bind nor read a conversation it did not already hold, and a conversation that changed
   * address under it — which no writer may do — is not silently adopted either.
   */
  async function lockCaseTarget(
    input: ConversationCaseBindingScope,
  ): Promise<IntakeConversation | null> {
    const rows = await tx.$queryRaw<ConversationRow[]>`
      SELECT "conversationId", "companyId", "principalId", "ownerId", "sessionId", "address", "caseId",
             "admissionCounter", "createdAt", "retireAt", "retiredAt"
      FROM "Conversation"
      WHERE "companyId" = ${input.companyId}::uuid
        AND "principalId" = ${input.principalId}::uuid
        AND "ownerId" = ${input.ownerId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        AND "address" = ${input.address}
      FOR UPDATE`;
    const row = rows[0];
    return row === undefined ? null : toConversation(row);
  }

  return {
    async lockGrant(input) {
      assertCompany(context, input.companyId);

      // Principal first, then kid: the pair is always taken in this order, so two requests for one
      // credential cannot deadlock on it.
      const principalRows = await tx.$queryRaw<PrincipalRow[]>`
        SELECT "principalId", "companyId", "endpoint", "scopeCeiling"::text[] AS "scopeCeiling", "retiredAt"
        FROM "ConversationPrincipal"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
        FOR UPDATE`;
      const principalRow = principalRows[0];
      if (principalRow === undefined) return { kind: 'credential_not_found' };

      const kidRows = await tx.$queryRaw<KidRow[]>`
        SELECT "kidId", "companyId", "principalId", "endpoint", "scopes"::text[] AS "scopes",
               "expiresAt", "revokedAt"
        FROM "ConversationKid"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
          AND "kidId" = ${input.kidId}::uuid
        FOR UPDATE`;
      const kidRow = kidRows[0];
      if (kidRow === undefined) return { kind: 'credential_not_found' };

      return { kind: 'locked', principal: toPrincipal(principalRow), kid: toKid(kidRow) };
    },

    async lockAccess(input) {
      assertCompany(context, input.companyId);
      const aliases = assertSubjectAliases(input.companyId, input.principalId, input.aliases);

      const grant = await this.lockGrant({
        companyId: input.companyId,
        principalId: input.principalId,
        endpoint: input.endpoint,
        kidId: input.kidId,
      });
      if (grant.kind === 'credential_not_found') return { kind: 'credential_not_found' };
      const { principal, kid } = grant;

      // The owner comes from the retained versioned HMAC aliases of this tuple, resolved as one
      // decision: several aliases of one owner are the same answer, two owners are refused, and no
      // owner is a `404`. A caller's earlier candidate owner has to be that same owner.
      const alias = await resolveOwner({
        companyId: input.companyId,
        principalId: input.principalId,
        endpoint: input.endpoint,
        aliases,
      });
      if (alias === null) {
        // Nothing was created for an unresolved subject, but the grant the lock read is handed
        // back, so the caller answers an expired or revoked credential before it answers `404`.
        return { kind: 'owner_not_found', principal, kid };
      }
      if (input.expectedOwnerId !== undefined && input.expectedOwnerId !== alias.ownerId) {
        throw conflict('the conversation is not owned by the authenticated subject', {
          conversationId: input.conversationId,
          expectedOwnerId: input.expectedOwnerId,
          retainedOwnerId: alias.ownerId,
        });
      }

      const conversationRow = await lockConversation({
        companyId: input.companyId,
        principalId: input.principalId,
        ownerId: alias.ownerId,
        conversationId: input.conversationId,
      });
      if (conversationRow === null || conversationRow.retiredAt !== null) {
        return { kind: 'conversation_not_found', principal, kid, ownerId: alias.ownerId };
      }

      return {
        kind: 'locked',
        principal,
        kid,
        ownerId: alias.ownerId,
        conversation: toConversation(conversationRow),
      };
    },

    async readReceipt(input) {
      assertCompany(context, input.companyId);
      return readStoredReceipt(input);
    },

    async readOccupiedTurn(input) {
      assertCompany(context, input.companyId);
      return readOccupied(input.conversationId, input.companyId, input.principalId);
    },

    async reserveAccepted(input) {
      assertCompany(context, input.companyId);
      const now = context.clock();

      // The conversation row is taken first, whether or not this caller already locked it in
      // `lockAccess`; it is the same transaction, so this only states the order of the write.
      const locked = await lockConversation({
        companyId: input.companyId,
        principalId: input.principalId,
        conversationId: input.conversationId,
      });
      if (locked === null) return { kind: 'not_open' };
      if (locked.retiredAt !== null || locked.retireAt.getTime() <= now.getTime()) {
        return { kind: 'not_open' };
      }

      // An occupied message id is answered from its own row before a new message is refused for the
      // slot: the caller compares the witness of an existing admission, and only then does a second
      // admitted message run into the single slot.
      const existing = await readStoredReceipt(input);
      if (existing !== null) return { kind: 'recorded', receipt: existing };

      const occupied = await readOccupied(input.conversationId, input.companyId, input.principalId);
      if (occupied !== null) return { kind: 'occupied', slot: occupied };

      // The recovery window is exact and is derived here, from the one acceptance instant this
      // transaction takes under the conversation lock. It is not a caller input and not a
      // configuration value, so no caller can date, shorten or lengthen the window a retained
      // witness and receipt stay readable for: the witness lives exactly as long as the replay
      // access it proves, and both end 24 hours after acceptance.
      const acceptedAt = now;
      const replayExpiresAt = new Date(acceptedAt.getTime() + MAX_REPLAY_SECONDS * 1_000);
      const witnessExpiresAt = replayExpiresAt;

      // The admission order is committed before the receipt that cites it, in one statement under
      // the row lock, so draining outstanding work follows the order admissions committed in.
      const advanced = await tx.$queryRaw<{ admissionCounter: bigint }[]>`
        UPDATE "Conversation"
        SET "admissionCounter" = "admissionCounter" + 1,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "retiredAt" IS NULL
          AND "retireAt" > ${now.toISOString()}::timestamptz
        RETURNING "admissionCounter"`;
      const ordinal = advanced[0];
      if (ordinal === undefined) return { kind: 'not_open' };

      // The scoped inbound reference is the conversation's own private session and this message id;
      // it is derived here so a caller cannot name a delivery of another conversation or message.
      const inboundRef = `${locked.sessionId}:${input.clientMessageId}`;

      try {
        await tx.conversationReceipt.create({
          data: {
            conversationId: input.conversationId,
            clientMessageId: input.clientMessageId,
            companyId: input.companyId,
            principalId: input.principalId,
            messageId: input.messageId,
            inboundRef,
            acceptedAt,
            admissionOrdinal: ordinal.admissionCounter,
            admittingKidId: input.admittingKidId,
            eligibleKidId: null,
            witnessDigest: input.witness.digest,
            witnessKeyVersion: input.witness.keyVersion,
            witnessExpiresAt,
            checkpointId: input.checkpointId,
            decisionId: input.decisionId,
            state: 'accepted',
            replayExpiresAt,
            disposedAt: null,
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the message id could not be admitted', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }

      try {
        await tx.conversationTurn.create({
          data: {
            conversationId: input.conversationId,
            companyId: input.companyId,
            clientMessageId: input.clientMessageId,
            state: 'accepted',
            reservedAt: now,
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the conversation turn could not be reserved', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }

      const receipt = await readStoredReceipt(input);
      if (receipt === null) {
        throw conflict('the admitted receipt is not visible in its own transaction', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }

      return {
        kind: 'reserved',
        receipt,
        turn: {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          reservedAt: now,
        },
      };
    },

    async recordNegative(input) {
      assertCompany(context, input.companyId);
      const now = context.clock();

      const locked = await lockConversation({
        companyId: input.companyId,
        principalId: input.principalId,
        conversationId: input.conversationId,
      });
      if (locked === null) return { kind: 'not_open' };
      if (locked.retiredAt !== null || locked.retireAt.getTime() <= now.getTime()) {
        return { kind: 'not_open' };
      }

      // Whatever already occupies this message id stands. A committed admission is not replaced by
      // a tombstone, and a repeated missing retry answers from the tombstone it already has.
      const existing = await readStoredReceipt(input);
      if (existing !== null) return { kind: 'already_recorded', receipt: existing };

      // The tombstone is only an occupied key: no acceptance instant, message id, admission order,
      // admitting kid, decision, checkpoint, witness or replay deadline is invented for it. It is
      // disposed at the instant it is written, because that is the only durable fact it carries.
      try {
        await tx.conversationReceipt.create({
          data: {
            conversationId: input.conversationId,
            clientMessageId: input.clientMessageId,
            companyId: input.companyId,
            principalId: input.principalId,
            messageId: null,
            inboundRef: null,
            acceptedAt: null,
            admissionOrdinal: null,
            admittingKidId: null,
            eligibleKidId: null,
            witnessDigest: null,
            witnessKeyVersion: null,
            witnessExpiresAt: null,
            checkpointId: null,
            decisionId: null,
            state: 'negative',
            replayExpiresAt: null,
            disposedAt: now,
          },
        });
      } catch (error) {
        translatePrismaError(error, 'the message id could not be spent', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }

      const recorded = await readStoredReceipt(input);
      if (recorded === null) {
        throw conflict('the spent message id is not visible in its own transaction', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }
      return { kind: 'recorded', receipt: recorded };
    },

    async reauthorize(input) {
      assertCompany(context, input.companyId);

      // The conversation is locked first, so an explicit retry is serialized with admissions and
      // with other bindings of the same conversation, and the exact principal is re-read from it.
      const locked = await lockConversation({
        companyId: input.companyId,
        principalId: input.principalId,
        conversationId: input.conversationId,
      });
      if (locked === null) return { kind: 'not_found' };

      // The receipt is read under that lock, and the clock is read only now, after the locks: a
      // liveness answer must never be older than the lock it is answered under, or a receipt that
      // expired while this caller waited would still be bound.
      const stored = await readStoredReceipt(input);
      const now = context.clock();

      // A retired or past-retention conversation binds nothing at all. Where the receipt exists it
      // is returned as it stands, so the caller answers from the message that was admitted instead
      // of pretending it never existed.
      if (locked.retiredAt !== null || locked.retireAt.getTime() <= now.getTime()) {
        return stored === null ? { kind: 'not_found' } : { kind: 'not_live', receipt: stored };
      }
      if (stored === null) return { kind: 'not_found' };

      if (!isLive(stored, now)) return { kind: 'not_live', receipt: stored };

      // Only the receipt that still holds the conversation's sole unresolved turn may take a
      // binding: the binding belongs to outstanding work, and a message whose slot was released is
      // finished, so a bodyless retry must not revive it as if it were still pending.
      const occupied = await readOccupied(input.conversationId, input.companyId, input.principalId);
      if (occupied === null || occupied.clientMessageId !== stored.clientMessageId) {
        return { kind: 'not_live', receipt: stored };
      }

      // A binding is moved by a live grant of this conversation's principal, and by nothing else: a
      // kid of another principal, a revoked or expired kid and a retired principal all write nothing.
      const granted = await readLiveGrant({
        companyId: input.companyId,
        principalId: input.principalId,
        kidId: input.kidId,
        now,
      });
      if (granted === null) return { kind: 'kid_mismatch' };

      // Only the exact live receipt moves, and only to the presenting kid. The predicate repeats
      // the liveness the read established, so the write cannot advance a receipt that was spent by
      // retention in the meantime, and it can never touch another message of this conversation. It
      // repeats the slot as well, so the binding and the outstanding work it authorizes cannot drift
      // apart between the read and the write.
      const updated = await tx.$queryRaw<{ eligibleKidId: string | null }[]>`
        UPDATE "ConversationReceipt"
        SET "eligibleKidId" = ${input.kidId}::uuid
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid
          AND "state" = 'accepted'
          AND "messageId" IS NOT NULL
          AND "disposedAt" IS NULL
          AND "replayExpiresAt" IS NOT NULL
          AND "replayExpiresAt" > ${now.toISOString()}::timestamptz
          AND EXISTS (
            SELECT 1
            FROM "ConversationTurn" t
            WHERE t."companyId" = ${input.companyId}::uuid
              AND t."conversationId" = ${input.conversationId}::uuid
              AND t."clientMessageId" = ${input.clientMessageId}::uuid
          )
        RETURNING "eligibleKidId"`;
      if (updated.length === 0) {
        const current = await readStoredReceipt(input);
        if (current === null) return { kind: 'not_found' };
        return { kind: 'not_live', receipt: current };
      }

      // The history is append-only and its sequence is never reused, so A→B→A keeps three events.
      // The next number is taken in the inserting statement under the conversation lock.
      const appended = await tx.$queryRaw<SequenceRow[]>`
        INSERT INTO "ConversationReceiptAuthority"
          ("authorityId", "conversationId", "clientMessageId", "companyId", "principalId",
           "sequence", "kidId", "boundAt")
        SELECT ${randomUUID()}::uuid,
               ${input.conversationId}::uuid,
               ${input.clientMessageId}::uuid,
               ${input.companyId}::uuid,
               ${input.principalId}::uuid,
               COALESCE(MAX(a."sequence"), 0) + 1,
               ${input.kidId}::uuid,
               ${now.toISOString()}::timestamptz
        FROM "ConversationReceiptAuthority" a
        WHERE a."conversationId" = ${input.conversationId}::uuid
          AND a."clientMessageId" = ${input.clientMessageId}::uuid
        RETURNING "sequence"`;
      const sequence = appended[0];
      if (sequence === undefined) {
        throw conflict('the retry binding could not be appended', {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
        });
      }

      return {
        kind: 'bound',
        sequence: sequence.sequence,
        boundAt: now,
        eligibleKidId: input.kidId,
      };
    },

    async readWorkCandidates(input) {
      assertCompany(context, input.companyId);
      if (typeof input.endpoint !== 'string' || input.endpoint.length === 0) {
        throw contractViolation('the work scan needs the endpoint it serves', {
          companyId: input.companyId,
        });
      }
      const limit = workScanLimit(input.limit);
      const now = context.clock().toISOString();

      // A candidate is the whole admitted unit of work and nothing else: the conversation still
      // inside its retention window, the accepted unspent receipt with every identity the work needs,
      // and the turn that receipt still occupies. The receipt is joined to the turn on its own message
      // id, so the slot the worker will find is this admission's. The credential join is on the
      // receipt's exact current kid — the kid an authorized retry bound, else the kid that admitted
      // the text — and it drops the rows whose grant is already spent, revoked or the wrong member:
      // an obviously ineligible old row must not occupy a page of the bounded scan when the locked
      // re-read would only pause it again. That re-read stays authoritative; this join is a filter.
      // The last two joins and the filters below keep the page moving as well: prepared work belongs
      // to the next stage, and an attached case that is no longer this checkpoint's automation case is
      // not this pass's work.
      //
      // An attached case is worked for two statuses and under one further condition. `open` is the
      // case a finished proof leaves; `awaiting_operator` is the same case after the customer's own
      // request for an adviser moved it, and it is included only while automation still owns it
      // unpaused *and* this conversation already carries an activated challenge whose message is not
      // this one — the established follow-up path. A conversation with no such challenge is the
      // first-case preparation's own work, and an operator-held case whose proof never opened one is
      // not this pass's to answer.
      const rows = await tx.$queryRaw<WorkCandidateRow[]>`
        SELECT c."conversationId", c."companyId", c."principalId", c."ownerId", c."address",
               r."clientMessageId", r."admittingKidId", r."eligibleKidId"
        FROM "Conversation" c
        JOIN "ConversationPrincipal" p
          ON p."companyId" = c."companyId"
         AND p."principalId" = c."principalId"
        JOIN "ConversationReceipt" r
          ON r."companyId" = c."companyId"
         AND r."principalId" = c."principalId"
         AND r."conversationId" = c."conversationId"
        JOIN "ConversationTurn" t
          ON t."companyId" = c."companyId"
         AND t."conversationId" = c."conversationId"
         AND t."clientMessageId" = r."clientMessageId"
        JOIN "ConversationKid" k
          ON k."companyId" = r."companyId"
         AND k."principalId" = r."principalId"
         AND k."endpoint" = p."endpoint"
         AND k."kidId" = COALESCE(r."eligibleKidId", r."admittingKidId")
        LEFT JOIN "ConversationIssuanceIntent" i
          ON i."companyId" = c."companyId"
         AND i."conversationId" = c."conversationId"
         AND i."clientMessageId" = r."clientMessageId"
        LEFT JOIN "ServiceCase" sc
          ON sc."companyId" = c."companyId"
         AND sc."caseId" = c."caseId"
        LEFT JOIN "CaseOriginRecord" o
          ON o."companyId" = c."companyId"
         AND o."caseId" = c."caseId"
        WHERE c."companyId" = ${input.companyId}::uuid
          AND p."endpoint" = ${input.endpoint}
          AND p."retiredAt" IS NULL
          AND 'conversations_send'::"ConversationScope" = ANY(p."scopeCeiling")
          AND c."retiredAt" IS NULL
          AND c."retireAt" > ${now}::timestamptz
          AND r."state" = 'accepted'
          AND r."messageId" IS NOT NULL
          AND r."checkpointId" IS NOT NULL
          AND r."decisionId" IS NOT NULL
          AND r."acceptedAt" IS NOT NULL
          AND r."disposedAt" IS NULL
          AND r."replayExpiresAt" > ${now}::timestamptz
          AND k."revokedAt" IS NULL
          AND (k."expiresAt" IS NULL OR k."expiresAt" > ${now}::timestamptz)
          AND 'conversations_send'::"ConversationScope" = ANY(k."scopes")
          AND i."intentId" IS NULL
          AND (
            c."caseId" IS NULL
            OR (
              sc."status" IN ('open', 'awaiting_operator')
              AND sc."ownerKind" = 'automation'
              AND sc."ownerId" IS NULL
              AND sc."automationPaused" = false
              AND o."origin" = 'conversations_v1'
              AND o."classification" = 'proven'
              AND o."capability" = 'read_and_handoff'
              AND (
                sc."status" = 'open'
                OR EXISTS (
                  SELECT 1
                  FROM "ConversationIssuanceIntent" f
                  WHERE f."companyId" = c."companyId"
                    AND f."conversationId" = c."conversationId"
                    AND f."activatedAt" IS NOT NULL
                    AND f."clientMessageId" <> r."clientMessageId"
                )
              )
            )
          )
        ORDER BY r."acceptedAt", c."conversationId", r."admissionOrdinal"
        LIMIT ${limit}`;
      return rows.map(toWorkCandidate);
    },

    async lockWorkBinding(input) {
      assertCompany(context, input.companyId);

      // Principal first, then kid: the same order every other method of this module takes, so a
      // worker can never deadlock with an admission or a retry on the same pair.
      const principalRows = await tx.$queryRaw<PrincipalRow[]>`
        SELECT "principalId", "companyId", "endpoint", "scopeCeiling"::text[] AS "scopeCeiling", "retiredAt"
        FROM "ConversationPrincipal"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
        FOR UPDATE`;
      const principalRow = principalRows[0];
      if (principalRow === undefined) return { kind: 'credential_not_found' };

      const kidRows = await tx.$queryRaw<KidRow[]>`
        SELECT "kidId", "companyId", "principalId", "endpoint", "scopes"::text[] AS "scopes",
               "expiresAt", "revokedAt"
        FROM "ConversationKid"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
          AND "kidId" = ${input.kidId}::uuid
        FOR UPDATE`;
      const kidRow = kidRows[0];
      if (kidRow === undefined) return { kind: 'credential_not_found' };

      // Then C through its whole tenant tuple, private address included, exactly as the first-case
      // bind locks it: the row a worker acts on is the row this transaction holds from here on.
      const conversation = await lockCaseTarget({
        companyId: input.companyId,
        principalId: input.principalId,
        ownerId: input.ownerId,
        conversationId: input.conversationId,
        address: input.address,
      });
      if (conversation === null) return { kind: 'conversation_not_found' };

      // The admission and what it still occupies, read under the conversation lock that orders
      // every write of this conversation. Both may have moved since the scan: that is the caller's
      // to compare against the candidate it took.
      const receipt = await readStoredReceipt({
        companyId: input.companyId,
        principalId: input.principalId,
        conversationId: input.conversationId,
        clientMessageId: input.clientMessageId,
      });
      const turn = await readOccupied(input.conversationId, input.companyId, input.principalId);

      return {
        kind: 'locked',
        principal: toPrincipal(principalRow),
        kid: toKid(kidRow),
        conversation,
        receipt,
        turn,
      };
    },

    async lockCaseConversation(input) {
      assertCompany(context, input.companyId);
      return lockCaseTarget(input);
    },

    async bindCase(input) {
      assertCompany(context, input.companyId);
      const now = context.clock();

      // The link is written once, by the transaction that proved the case, its origin, its
      // evidence and this conversation's own address, so the predicate is the whole proof and not
      // just the row id: a conversation that took a case meanwhile, retired, passed its retention
      // deadline or is not at this address changes nothing.
      const bound = await tx.$queryRaw<{ caseId: string }[]>`
        UPDATE "Conversation"
        SET "caseId" = ${input.caseId}::uuid,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "ownerId" = ${input.ownerId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "address" = ${input.address}
          AND "caseId" IS NULL
          AND "retiredAt" IS NULL
          AND "retireAt" > ${now.toISOString()}::timestamptz
        RETURNING "caseId"`;
      const written = bound[0];
      if (written !== undefined) return { kind: 'bound', caseId: written.caseId };

      // Nothing was written, so the answer is read back through the same tuple: a conversation
      // that already names a case is reported with it, and one that does not is not bindable.
      const current = await lockCaseTarget(input);
      if (current === null || current.caseId === null) return { kind: 'not_bindable' };
      return { kind: 'already_bound', caseId: current.caseId };
    },
  };
}

/**
 * Whether a receipt may still take an explicit retry binding.
 *
 * It has to be an admitted receipt within its replay window: a negative tombstone was never
 * admitted, and a spent, withheld or expired receipt is answered as `409 replay_unavailable`
 * rather than re-authorized. This is the receipt's own liveness; `reauthorize` additionally requires
 * the conversation to be live and this receipt to still hold the conversation's unresolved turn.
 */
function isLive(receipt: IntakeReceipt, now: Date): boolean {
  return (
    receipt.state === 'accepted' &&
    receipt.messageId !== null &&
    receipt.disposedAt === null &&
    receipt.replayExpiresAt !== null &&
    receipt.replayExpiresAt.getTime() > now.getTime()
  );
}
