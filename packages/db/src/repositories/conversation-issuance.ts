/**
 * Owner-scoped Conversations issuance intents and their lifecycle.
 *
 * One row per admitted `(conversation, message id)` is the durable issuance the approved
 * specification describes: the intent binds the held turn, the conversation's exact case, the
 * independently generated verification id, public alias and issue key, the limits the current guard
 * revision implies, the resource and action the challenge is about, the trusted subject actor, a
 * keyed reference to that actor's registered contact and the fixed local connector. The row is then
 * claimed forward — `prepared → contacting → active`, or terminally `expired | unavailable` — and
 * never back: there is no return to `prepared` and no renewal, because the deadline and every
 * identity are part of the tuple the migration refuses to let move.
 *
 * Four properties are structural:
 *
 * - The locked rows are the authority. `lockTarget` and `lockClaim` take the case anchor and its
 *   immutable origin in the order every case-scoped writer takes them, read the case as it now
 *   stands, and then lock the exact intent. A caller that resolved a candidate outside the
 *   transaction compares what comes back; nothing is re-pointed and nothing is adopted.
 * - Every stage change is one compare-and-set: the caller passes the exact state and generation it
 *   read, and a row that moved is answered as it now stands instead of being overwritten.
 * - A prepared intent is never replaced. `insertPrepared` inserts with `ON CONFLICT DO NOTHING` on
 *   the receipt's own identity, so a repeat or a restarted pass finds the first row and answers with
 *   it.
 * - Nothing here contacts a provider, writes a `VerificationRecord`, publishes a prompt or records
 *   proof. The provider's actual handle is written once by the activation statement into its own
 *   restricted relation and is read back only through `readProtectedHandle`; no general projection of
 *   an intent carries it.
 */
import { Prisma } from '@prisma/client';
import { actionKindSchema, resourceTypeSchema } from '@teekirol/shared-types';
import type {
  ActionKind,
  CaseOriginRecord,
  Channel,
  ResourceType,
  ServiceCase,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation } from '../errors.js';
import type { ConciergeCaseRepository } from './cases.js';
import type { ConciergeCaseOriginRepository } from './origin.js';

/** The stage of one issuance. The three live ones move forward; the two others are terminal. */
export type IssuanceIntentState = 'prepared' | 'contacting' | 'active' | 'expired' | 'unavailable';

const INTENT_STATES: ReadonlySet<string> = new Set<IssuanceIntentState>([
  'prepared',
  'contacting',
  'active',
  'expired',
  'unavailable',
]);

/** The stages an intent can be terminated from, and the terminal stages it can reach. */
export type LiveIssuanceState = 'prepared' | 'contacting' | 'active';
export type TerminalIssuanceState = 'expired' | 'unavailable';

/**
 * The one handle spelling the protected relation accepts: a bounded fixture handle.
 *
 * A handle is a fixed prefix and 32 bytes of base64url, so anything else — a code, an address, a
 * proof, a longer provider string — is refused before it reaches the restricted table.
 */
const HANDLE_FORM = /^fxh_[A-Za-z0-9_-]{43}$/;

/** A canonical server UUID, as every identity column of this table is stored. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One stored intent, in whatever stage it has reached. */
export interface IssuanceIntent {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  /** The public alias `H` of the challenge this intent prepares. */
  readonly challengeAlias: string;
  /** The immutable key the single provider issue call is made under. */
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly subjectActorId: string;
  /** A keyed, domain-separated reference to the registered contact; never the address itself. */
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly state: IssuanceIntentState;
  /** How often the provider call has been claimed: 0 while prepared. */
  readonly generation: number;
  /** When the provider call was claimed, so it may have been called from that instant on. */
  readonly contactingAt: Date | null;
  /** When the provider's acceptance was bound to this intent. */
  readonly activatedAt: Date | null;
  /** When the intent became terminal. Never cleared. */
  readonly terminalAt: Date | null;
  /** When the one prompt was published. Set at most once. */
  readonly promptedAt: Date | null;
  readonly startedAt: Date;
  readonly expiresAt: Date;
  readonly preparedAt: Date;
}

/**
 * The intent of one `(C, M)` that is still prepared.
 *
 * The earlier stage of this module answers with this narrower type: the identities it was prepared
 * with, and the stage an already-prepared turn is reported in.
 */
export type PreparedIssuanceIntent = IssuanceIntent & { readonly state: 'prepared' };

/** The case a prepared intent is issued for, together with its immutable origin. */
export interface LockedIssuanceCase {
  readonly serviceCase: ServiceCase;
  readonly origin: CaseOriginRecord;
}

export interface LockIssuanceTargetInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The case the caller's locked conversation names; it is locked before it is read. */
  readonly caseId: string;
}

export interface LockIssuanceTargetResult {
  /** The case and its origin, or null when either is absent. */
  readonly case: LockedIssuanceCase | null;
  /** The intent of this exact (C, M), or null when nothing has been prepared yet. */
  readonly intent: IssuanceIntent | null;
}

export interface InsertPreparedIssuanceInput {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly subjectActorId: string;
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly startedAt: Date;
  readonly expiresAt: Date;
}

export type InsertPreparedIssuanceResult =
  | { readonly kind: 'inserted'; readonly intent: IssuanceIntent }
  /** This exact (C, M) already had a prepared intent: the first identities stand and are returned. */
  | { readonly kind: 'existing'; readonly intent: IssuanceIntent };

/** Why one intent is in a bounded due page. */
export type IssuanceDue =
  /** `prepared` or `contacting`: the provider work is unresolved and must be claimed or looked up. */
  | 'issuance_open'
  /** `active` without a prompt: the one prompt is still to be published. */
  | 'prompt_pending'
  /** `active` at or past its deadline: the pending challenge is to be expired. */
  | 'deadline_passed';

/** One bounded, non-locking due row. Nothing is locked and nothing is decided by reading it. */
export interface IssuanceCandidate {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  /** The conversation's owner, so the locked re-read can name the exact owner tuple. */
  readonly ownerId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The conversation's private address: the key of the session lock this work runs under. */
  readonly address: string;
  /**
   * The receipt's current credential, as the due scan read it: a hint for the locked re-read and
   * never an authority. A bound kid that has since expired pauses the turn instead of borrowing the
   * admitting one.
   */
  readonly eligibleKidId: string | null;
  readonly admittingKidId: string | null;
  readonly caseId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly state: IssuanceIntentState;
  readonly generation: number;
  readonly expiresAt: Date;
  readonly due: IssuanceDue;
}

export interface ReadIssuanceCandidatesInput {
  readonly companyId: string;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/** The exact intent a claim was taken for, with the case and origin it names locked first. */
export interface LockIssuanceClaimInput {
  readonly companyId: string;
  readonly intentId: string;
  /** The `(C, M)` the caller read as a candidate; a disagreement is the caller's to refuse. */
  readonly conversationId: string;
  readonly clientMessageId: string;
}

export type LockIssuanceClaimResult =
  | {
      readonly kind: 'locked';
      readonly case: LockedIssuanceCase | null;
      readonly intent: IssuanceIntent;
    }
  /** No intent of this company and id exists. Nothing was locked. */
  | { readonly kind: 'intent_not_found' };

/** One compare-and-set against the stage a caller read. */
export interface IssuanceCasInput {
  readonly companyId: string;
  readonly intentId: string;
  /** The generation the caller read. Any other value means the row moved under it. */
  readonly expectedGeneration: number;
  /** The injected server instant the transition happened at. */
  readonly at: Date;
}

export interface ActivateIssuanceInput extends IssuanceCasInput {
  /** The immutable provider issue key this activation must name exactly. */
  readonly issueKey: string;
  /** The channel the challenge is delivered on, as the intent's case records it. */
  readonly channel: Channel;
  /**
   * The provider's actual bounded handle.
   *
   * It is written once, into the protected relation rather than a column of the intent, in the same
   * statement that activates the intent. Nothing in a general intent projection can reach it, and
   * only `readProtectedHandle` reads it back.
   */
  readonly protectedHandle: string;
}

export interface TerminateIssuanceInput extends IssuanceCasInput {
  /** The exact live stage the caller read. */
  readonly expectedState: LiveIssuanceState;
  readonly state: TerminalIssuanceState;
}

export type IssuanceTransition =
  | { readonly kind: 'advanced'; readonly intent: IssuanceIntent }
  /** Nothing matched the exact stage and generation; the row is answered as it now stands. */
  | { readonly kind: 'unchanged'; readonly intent: IssuanceIntent | null };

/** The exact held link of one admitted `(C, M)`: tenant, private address, message, case, challenge. */
export interface IssuanceHeldLinkInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
}

export interface SyncCaseVerificationInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  /**
   * The summary the locked case carried when the caller read it, or `null` when it read none.
   *
   * This is the *only* other summary the write may replace, and only while that row still carries
   * exactly this id, is still `pending` and has no `VerificationRecord` of this company behind it.
   * An opened case document's placeholder is such an id: it summarizes a challenge that was never
   * recorded, so a real one taking its place is the intended handover. A challenge that does have a
   * record — pending, succeeded or otherwise — is never the predecessor this names, and a summary
   * this caller did not lock is never replaced either.
   */
  readonly expectedPriorVerificationId: string | null;
  /** The challenge's own deadline: the summary never states a later one. */
  readonly expiresAt: Date;
  /** The instant the summary was written. */
  readonly at: Date;
}

/** The conversation whose already-ended challenge is looked up. */
export interface RetiredIssuanceLookupInput {
  readonly companyId: string;
  readonly conversationId: string;
}

/** The conversation's own terminal challenge, if it has one. */
export interface RetiredIssuance {
  readonly intentId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly state: TerminalIssuanceState;
}

/**
 * The exact conversation whose own issuance a read reports when no activated challenge was read.
 *
 * Every value is an identity the caller already holds under its own locks — the tenant, the
 * conversation, the case it is attached to, the principal and owner that admitted it and the
 * conversation's own private address — so nothing here is a selector a caller could use to name
 * another conversation's row. The read proves each one against the persisted row.
 */
export interface UnactivatedIssuanceLookupInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly caseId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly address: string;
}

/**
 * One committed issuance that ended before it ever activated, as an issuance-only fact.
 *
 * It is the lifecycle row itself and nothing else: the intent's own identity, the admitted message
 * it was prepared for, the terminal stage it reached and that stage's instants. It deliberately
 * carries no public challenge alias, no submission identity, no verification and no provider handle,
 * because a challenge that never activated has none of them — and a caller that receives this fact
 * may describe that the challenge is over, never a proof to present against it.
 */
export interface TerminalUnactivatedIssuance {
  /** The exact lifecycle identity of the terminal intent. */
  readonly intentId: string;
  /** The admitted `M` the intent was prepared for, whose receipt this read proves. */
  readonly clientMessageId: string;
  /** The terminal stage the intent reached. */
  readonly state: TerminalIssuanceState;
  /** The instant it reached that stage. */
  readonly terminalAt: Date;
  /** The immutable deadline it was prepared with. */
  readonly expiresAt: Date;
}

/**
 * What this conversation's own issuance says when no activated challenge could be read.
 *
 * The challenge read describes an activated issuance and nothing else, so every other answer comes
 * from the lifecycle row alone, under the identities the caller already holds:
 *
 *  * `absent` — no issuance of this exact conversation, current case and principal matches every bound
 *    identity, so there is no issuance fact at all. A conversation that has issued nothing yet keeps
 *    the issuance stage's own next step.
 *  * `pending` — exactly one intent the issuance stage still owns: a genuinely `prepared` or
 *    `contacting` issuance that has not ended and has not activated, so the next step is the issuance
 *    stage's. Nothing else is reported as pending, because nothing else is that stage.
 *  * `terminal` — one intent that ended before it ever activated, with its terminal instants and
 *    nothing a caller could present as a proof.
 *  * `activated_with_history` — one activated intent whose required record joins exactly as the
 *    challenge read joins it, so that read was simply taken before the activation committed. It
 *    carries the intent's own admitted message and its own verification id, because the caller's
 *    bounded re-read has to name both of them and not merely the case.
 *  * `activated_without_history` — one activated intent whose required record does not join: history
 *    this release cannot resolve, and therefore one no classification may be inferred from.
 *  * `ambiguous` — more than one exact candidate: an ambiguity this read refuses to resolve rather
 *    than a row it picks.
 *  * `unresolved` — one row whose stored shape this release cannot classify as either a stage it still
 *    owns or the never-activated terminal fact — a terminal intent whose admitted receipt is not
 *    among the ones this read joins, or a stage no enum of this schema spells. It is an inconsistency
 *    of persisted state and never a pending issuance.
 *
 * The last three are the distinctions a caller must not decide by guessing: each describes rows this
 * release could not resolve into a fact or a stage, so a caller answers them as its own bounded
 * unavailability rather than as a classification of anything.
 */
export type UnactivatedIssuanceRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'terminal'; readonly issuance: TerminalUnactivatedIssuance }
  | {
      readonly kind: 'activated_with_history';
      /** The admitted `M` the activated intent itself was prepared for. */
      readonly clientMessageId: string;
      /** The intent's own verification id: the record its activation requires. */
      readonly verificationId: string;
    }
  | { readonly kind: 'activated_without_history' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'unresolved' };

/**
 * One activated challenge's protected payload that is already due for disposal, or `null`-shaped work
 * a later pass reads again.
 *
 * Every value is a fact the disposal must re-read and compare: the tenant tuple a pass locks, the
 * conversation's own private address, the admitted message, the exact lifecycle identity and the two
 * instants that decide whether the payload may go — when the challenge ended terminally and when the
 * admission was spent. The payload itself is deliberately absent: a page never carries the value it
 * qualifies for removal, so no log, no report and no caller outside this module can see it.
 */
export interface HandleRetentionCandidate {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  /** The conversation's private stored address: the key of the session lock a pass takes. */
  readonly address: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The exact lifecycle identity of the terminal intent whose payload this is. */
  readonly intentId: string;
  /** When that challenge ended terminally; the exact instant the payload stopped being readable. */
  readonly terminalAt: Date;
  /**
   * When the admission was spent, as the receipt itself records it.
   *
   * This is the durable due evidence: the spend only happens once the earlier of the receipt's own
   * recovery deadline and the conversation's retirement deadline has passed, and the instant it
   * recorded is immutable, so no pass has to guess a window that is no longer stored.
   */
  readonly spentAt: Date;
}

/**
 * The position one page of previous-version payloads stopped at, in the scan's own committed order.
 *
 * It is the last row the caller was handed — the spent instant plus the row's own remaining keys —
 * never a count, so a pass that is retried neither loses nor repeats work, and a payload that cannot
 * be removed yet is still read again by a later pass.
 */
export interface HandleRetentionCursor {
  readonly spentAt: Date;
  readonly conversationId: string;
  readonly clientMessageId: string;
}

export interface ReadHandleRetentionCandidatesInput {
  readonly companyId: string;
  /** The configured endpoint this pass serves; part of every candidate's principal. */
  readonly endpoint: string;
  /** The instant the page is judged at: only payloads already due at or before it are returned. */
  readonly at: Date;
  /** The last row of the previous page; omitted for the first page. */
  readonly after?: HandleRetentionCursor;
  /** At most this many candidates, clamped to the module's own bound. */
  readonly limit?: number;
}

/** The exact terminal, spent, activated payload the caller is asking to remove. */
export interface DisposeIssuanceHandleInput {
  readonly companyId: string;
  readonly intentId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /**
   * The instant the disposal is judged at.
   *
   * It is never earlier than the instant the admission was actually spent: the in-transaction
   * disposal passes the exact spent instant the receipt recorded, and the previous-version scan
   * passes the deterministic clock it read under its own lock.
   */
  readonly at: Date;
}

/**
 * The outcome of one guarded removal.
 *
 * `disposed` is the only answer that changed a row. `absent` is a payload another pass — or this one,
 * on a repeat — already removed, and `retained` is a row that is still there because it is not this
 * call's work: a live stage, an accepted receipt, a reversed chronology or proof work the app still
 * owes. Nothing is written for either.
 */
export type DisposeIssuanceHandleResult =
  | { readonly kind: 'disposed' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'retained' };

/** The exact occupied turn slot to release: one company, one conversation, one message. */
export interface IssuanceTurnReleaseInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}

export interface ConversationIssuanceRepository {
  /** Lock the case with its origin, then this (C, M)'s intent, in the module's order. */
  lockTarget(input: LockIssuanceTargetInput): Promise<LockIssuanceTargetResult>;
  /**
   * Write the one prepared intent of this exact (C, M), or report the one already there.
   *
   * The conflict target is the receipt's own identity, so two attempts can never produce two intents
   * and the second never rewrites the first: a caller that loses the race is answered with the stored
   * row. The migration additionally refuses an update or a delete, so no later writer can move an
   * identity the intent was prepared with.
   */
  insertPrepared(input: InsertPreparedIssuanceInput): Promise<InsertPreparedIssuanceResult>;
  /**
   * A bounded, non-locking page of this company's due intents.
   *
   * Two kinds are due: the provider work that is unresolved (`prepared`, `contacting`) and the live
   * challenge whose one prompt is still unpublished or whose window has passed. That window is the
   * earlier of the intent's own immutable deadline and the deadline its exact persisted pending
   * verification carries — the record of this tenant, this case and this challenge — so a challenge
   * that ended early is due at that earlier instant and one that is still live is not. Terminal rows
   * are never returned. The page is ordered by that same window, so a persistent row cannot starve the
   * work behind it, and nothing here locks, claims or decides anything: the locked re-read is the
   * authority and every field may have moved by the time it runs.
   */
  readCandidates(input: ReadIssuanceCandidatesInput): Promise<IssuanceCandidate[]>;
  /**
   * Lock the case and its origin that an exact intent names, then reload the intent itself.
   *
   * The intent's own tuple is read first only to learn what to lock; nothing is decided from it. The
   * case anchor and origin are locked in this module's order, and the locked intent returned is the
   * authority the caller compares against the candidate it took.
   */
  lockClaim(input: LockIssuanceClaimInput): Promise<LockIssuanceClaimResult>;
  /**
   * Claim the one provider call: `prepared -> contacting`, generation 0 -> 1.
   *
   * It only matches a prepared intent at the caller's exact generation, and only while the claim
   * instant is inside the intent's own deadline, so no caller can start provider work that is
   * already out of date.
   */
  beginContacting(input: IssuanceCasInput): Promise<IssuanceTransition>;
  /**
   * Claim a read-only lookup of an already contacting intent, generation n -> n + 1.
   *
   * The claim is the fence two reconcilers meet on: one of them moves the generation and looks the
   * original issue key up, the other is answered with the row as it now stands.
   */
  claimLookup(input: IssuanceCasInput): Promise<IssuanceTransition>;
  /**
   * Bind the provider's acceptance and activate: `contacting -> active`, exact issue key and
   * generation.
   *
   * The activation instant has to be strictly before the deadline, and the same transaction writes
   * the provider's actual handle into the protected relation — a deferred constraint refuses a
   * commit that leaves an active intent without it. Nothing about a `VerificationRecord` is written
   * here: the caller commits that record, the case summary and the hold with this transition.
   */
  activate(input: ActivateIssuanceInput): Promise<IssuanceTransition>;
  /**
   * Mark the one prompt of an active challenge as published.
   *
   * Only an active intent at the caller's exact generation, and only once, takes the marker.
   */
  markPrompted(input: IssuanceCasInput): Promise<IssuanceTransition>;
  /**
   * End an intent: `expired` or `unavailable`, from the exact live stage and generation the caller
   * read.
   *
   * `expired` additionally requires the terminal instant to be at or after the intent's own
   * deadline, so a stale terminal transition cannot retire a challenge that is still answerable. The
   * transition only writes this row: it never writes, changes or represents the verification record,
   * so a challenge that already succeeded is left exactly as it stands. This support exists for the
   * pending case — expiring a live challenge whose proof has not succeeded — and a successful proof
   * is not a terminal issuance outcome.
   */
  terminate(input: TerminateIssuanceInput): Promise<IssuanceTransition>;
  /**
   * Read one active intent's protected handle, for the proof phase and nothing else.
   *
   * This is the only read path to the handle: it is a separate statement against the restricted
   * relation, never a column of a general intent projection, and it answers nothing for an intent
   * that never activated.
   */
  readProtectedHandle(intentId: string): Promise<string | null>;
  /**
   * A bounded, non-locking page of previous-version payloads that are already due for disposal.
   *
   * One row is one activated challenge's protected handle whose intent already ended terminally, whose
   * own admission is already `spent`, and whose spent instant is at or before the instant the page is
   * judged at — the shape an earlier binary leaves on disk, because its disposal ended the challenge
   * and spent the receipt without removing the payload, and no scan of accepted receipts can ever
   * reach it again. The page orders by that immutable spent instant, so a payload that cannot be
   * removed yet cannot starve the work behind it, and it carries no handle value: every row is only a
   * candidate the disposal re-reads under the conversation's own session lock.
   *
   * The read is deliberately not decided by settlement. A counted slot the provider may still answer
   * or a completion the app still owes keeps the payload exactly where it is, and that is judged from
   * the rows in the short transaction, not from a page.
   */
  readHandleRetentionCandidates(
    input: ReadHandleRetentionCandidatesInput,
  ): Promise<HandleRetentionCandidate[]>;
  /**
   * Remove one exact protected payload, once it is provably due, or report that it is not this call's.
   *
   * The statement names the whole tuple — company, intent, conversation, message — and matches only a
   * payload whose intent ended terminally after activation, whose persisted conversation carries that
   * same tenant tuple and still has the case the intent was prepared for, whose case still carries the
   * proven `conversations_v1` read-and-handoff origin, whose own *original* receipt is `spent` no later
   * than the instant passed in, whose terminal instant precedes that spend, whose spend is at or after
   * the earlier of the receipt's own `replayExpiresAt` and the conversation's `retireAt`, and whose
   * challenge holds no pending slot, no outstanding completion and no queued continuation. Those
   * conditions are repeated in the guarded DDL trigger of the relation, so a writer that reaches the
   * table directly cannot remove a payload this call could not, and a row that fails one of them
   * matches nothing here rather than raising. Nothing else is written: the intent, its identities, its
   * terminal stage, the receipt's identity and decision and every audit row are the history they
   * already are.
   *
   * A removal this call does not qualify is answered `retained` and committed as a no-op, and a repeat
   * or a restart answers `absent`. Neither is an error: a payload that has already gone cannot go
   * again, and an intent can never be reactivated, so it cannot be recreated either.
   */
  disposeHandle(input: DisposeIssuanceHandleInput): Promise<DisposeIssuanceHandleResult>;
  /**
   * Update the case's verification summary to the challenge this intent activated.
   *
   * It only touches this company's case row and writes the new verification id, `pending` and the
   * bounded expiry together, so the case can never summarize a challenge with a different id or a
   * different deadline. The answer is whether exactly one row changed.
   *
   * A summary that names another id is replaced only in the one case where nothing would be
   * overwritten: it is exactly the predecessor the caller locked, it is still `pending`, and this
   * company has no `VerificationRecord` for it. That predecessor is the placeholder an opened case
   * document carries; a challenge with a record behind it, whatever its status, is left as it stands.
   */
  syncCaseVerification(input: SyncCaseVerificationInput): Promise<boolean>;
  /**
   * Hold this exact admitted inbound message for this exact challenge.
   *
   * The delivery row must be this tenant's, at the conversation's own private address, recorded for
   * this admission's own delivery reference, for this conversation's receipt of this `(C, M)` and in
   * this case, and it must not already be held for another challenge: siblings and legacy links are
   * never cleared or adopted by this call. It reports whether the link was taken.
   */
  holdExact(input: IssuanceHeldLinkInput): Promise<boolean>;
  /**
   * Clear the held link of this exact admitted message, and nothing else.
   *
   * It only matches the delivery that is held for this challenge, at this tenant, address, delivery
   * reference, receipt and case: no sibling link and no legacy link is touched, and it reports
   * whether it cleared one.
   */
  clearHeld(input: IssuanceHeldLinkInput): Promise<boolean>;
  /**
   * The conversation's own challenge that already ended terminally, if it has one.
   *
   * A conversation's first challenge is the only one this checkpoint starts: once one ended `expired`
   * or `unavailable`, a replacement would be a second attempt at an answer the authority already
   * withheld, and a repaired target would silently manufacture a new prompt under it. The read is one
   * scoped, non-locking SELECT by conversation, and it is internal to the issuance service and store:
   * no public error is added for it, so a later admission surface stays gated.
   */
  findRetiredIntent(input: RetiredIssuanceLookupInput): Promise<RetiredIssuance | null>;
  /**
   * What this conversation's own issuance says when no activated challenge could be read.
   *
   * A challenge that expired or was withheld before its first activation wrote no verification
   * record, so it has no proof scope, no slot and no completion to read — the committed intent is the
   * only row that describes it. This read therefore answers from the lifecycle row alone, and only
   * for a row that is deterministically bound to the identities the caller already holds: this
   * company and conversation, the conversation's *current* case, its principal, its owner and its
   * private address, the admitted receipt of the exact `(C, M)` the intent was prepared for (still
   * `accepted`, or `spent` once retention disposed of the replay payload) and the case's proven
   * `conversations_v1` read-and-handoff origin.
   *
   * It reports the distinctions the caller cannot make from the challenge read alone, and never a
   * stage it did not read: a terminal row that never activated is `terminal`; a row the issuance stage
   * still owns — a genuinely `prepared` or `contacting` intent — is `pending`; an activated row is
   * answered by whether the record its activation requires joins *exactly as the challenge read joins
   * it* — `activated_with_history` when it does, which means the challenge read was merely taken before
   * that activation committed, and `activated_without_history` when it does not, which is history no
   * classification may be inferred from. A row that carries an activation or a prompt marker is never
   * reported as `terminal`, so an activated issuance missing its history stays an integrity question
   * rather than a fabricated one.
   *
   * Only the record an activation requires is judged. A proof scope, a counted slot the provider may
   * still answer, a completion the app still owes and a retired provider payload are optional or already
   * spent parts of that history, and none of them is part of this question.
   *
   * It is one non-locking statement and it decides nothing, and it is bounded: at most two of this
   * conversation's intents are read, and only one is answered. More than one exact candidate — two
   * terminal rows, or a terminal row beside a later live or activated one — answers `ambiguous` rather
   * than picking a row, so a superseded terminal row is never reported beside the issuance that
   * replaced it. A single row whose stored shape is neither a stage this read still owns nor the
   * never-activated terminal fact answers `unresolved`, never `pending`: an issuance this release
   * cannot classify is never described as the issuance stage's next step.
   */
  readUnactivatedIssuance(input: UnactivatedIssuanceLookupInput): Promise<UnactivatedIssuanceRead>;
  /**
   * Release this conversation's occupied turn slot, for this exact message only.
   *
   * It is the existing conditional removal of the `ConversationTurn` row: exactly this company and
   * conversation, occupied by exactly this `M`, and nothing else. It does not depend on a verification
   * or a held link — a `prepared` or `contacting` intent that ended terminally has neither — so the
   * caller can write its bounded audit and this release in one commit. The caller clears an active
   * challenge's held link separately with `clearHeld`. The receipt, the checkpoint and the rest of the
   * admission are left for the later scope that cleans a terminal case up.
   */
  releaseTurn(input: IssuanceTurnReleaseInput): Promise<boolean>;
}

interface IntentRow {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly action: string;
  readonly subjectActorId: string;
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly state: string;
  readonly generation: number;
  readonly contactingAt: Date | null;
  readonly activatedAt: Date | null;
  readonly terminalAt: Date | null;
  readonly promptedAt: Date | null;
  readonly startedAt: Date;
  readonly expiresAt: Date;
  readonly preparedAt: Date;
}

interface CandidateRow {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly address: string;
  readonly eligibleKidId: string | null;
  readonly admittingKidId: string | null;
  readonly caseId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly state: string;
  readonly generation: number;
  readonly expiresAt: Date;
  readonly due: string;
}

/** One previous-version payload the scan hands back: the tuple, the two instants, and no handle. */
interface HandleRetentionRow {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly address: string;
  readonly terminalAt: Date;
  readonly disposedAt: Date;
}

/**
 * One row of the bounded issuance read, exactly as its single statement returns it.
 *
 * The three flags are the join facts the row was found with, not a verdict: `activated` is the
 * intent's own activation marker, `historyResolved` is whether the record an activation requires
 * joined exactly as the challenge read joins it, and `terminalUnactivated` is whether the row is the
 * schema's never-activated terminal shape bound to its admitted receipt.
 */
interface UnactivatedIssuanceRow {
  readonly intentId: string;
  readonly clientMessageId: string;
  readonly verificationId: string;
  readonly state: string;
  readonly terminalAt: Date | null;
  readonly expiresAt: Date;
  readonly activated: boolean;
  readonly historyResolved: boolean;
  readonly terminalUnactivated: boolean;
}

/** The stages the issuance stage still owns: an intent that has neither ended nor activated. */
const PENDING_ISSUANCE_STATES: ReadonlySet<string> = new Set(['prepared', 'contacting']);

/**
 * The one answer the bounded issuance rows describe.
 *
 * It is a pure function of the rows, so the distinctions a caller relies on are decided — and checked
 * through the port itself — without a database: no row is `absent`, more than one is `ambiguous`
 * rather than a row this read picks, an activated row is described by whether its required history
 * joined, and only the schema's never-activated terminal shape is reported as `terminal`.
 *
 * `pending` is reserved for the one shape the issuance stage owns — a `prepared` or `contacting` intent
 * with no activation marker — because that is the only row whose next step is the issuance stage's.
 * Everything else that is neither that stage nor the terminal fact is `unresolved`: a terminal stage
 * whose admitted receipt this read does not join, a marked live-stage row without its terminal
 * instant, or a stage this release cannot read. An unresolved row is never described as a pending
 * issuance and never as a stage or an instant it does not know.
 */
function unactivatedIssuanceOf(rows: readonly UnactivatedIssuanceRow[]): UnactivatedIssuanceRead {
  if (rows.length === 0) return { kind: 'absent' };
  if (rows.length > 1) return { kind: 'ambiguous' };
  const row = rows[0];
  if (row === undefined) return { kind: 'absent' };
  // An activation is described by the record it requires — present or not — and by nothing else: the
  // row is never the pre-activation terminal fact and never a live stage.
  if (row.activated === true) {
    return row.historyResolved === true
      ? // The record joins, so the challenge read was merely taken before this activation committed:
        // the row's own admitted message and verification id travel with the answer, because that is
        // what the caller's bounded re-read has to name besides the case.
        {
          kind: 'activated_with_history',
          clientMessageId: row.clientMessageId,
          verificationId: row.verificationId,
        }
      : { kind: 'activated_without_history' };
  }
  // The issuance stage's own next step, and the only shape reported as pending.
  if (PENDING_ISSUANCE_STATES.has(row.state)) return { kind: 'pending' };
  // The never-activated terminal fact: the schema's terminal stages, its terminal instant and its own
  // admitted receipt, all of which the statement's condition requires.
  const state = row.state === 'expired' || row.state === 'unavailable' ? row.state : null;
  if (row.terminalUnactivated === true && state !== null && row.terminalAt !== null) {
    return {
      kind: 'terminal',
      issuance: {
        intentId: row.intentId,
        clientMessageId: row.clientMessageId,
        state,
        terminalAt: row.terminalAt,
        expiresAt: row.expiresAt,
      },
    };
  }
  // Anything else is a stored shape this release cannot classify: an ended stage whose receipt is not
  // the admitted one, a stage the relation's enum does not spell, or a marked row without its instant.
  return { kind: 'unresolved' };
}

/** The prepared tuple, then the lifecycle. The protected handle is never part of it. */
const INTENT_COLUMNS = Prisma.sql`
  "intentId", "companyId", "principalId", "conversationId", "clientMessageId", "caseId",
  "verificationId", "challengeAlias", "issueKey", "settingsRevision", "attemptLimit",
  "resourceType", "resourceId", "action", "subjectActorId", "contactRef", "contactKeyVersion",
  "connectorId", "state", "generation", "contactingAt", "activatedAt", "terminalAt", "promptedAt",
  "startedAt", "expiresAt", "preparedAt"`;

const DEFAULT_CANDIDATE_SCAN = 16;
const MAX_CANDIDATE_SCAN = 64;

/**
 * The namespaces this one reads through, so the case anchor, its origin row and the case document
 * are locked and parsed exactly as every other case-scoped writer does.
 */
export interface IssuanceRepositories {
  readonly cases: ConciergeCaseRepository;
  readonly origin: ConciergeCaseOriginRepository;
}

export function createConversationIssuanceRepository(
  context: RepositoryContext,
  repositories: IssuanceRepositories,
): ConversationIssuanceRepository {
  const { tx, companyId } = context;
  const { cases, origin } = repositories;

  /** Read the intent of one exact (C, M). `FOR UPDATE` is this module's issuance lock step. */
  async function readIntent(input: {
    readonly conversationId: string;
    readonly clientMessageId: string;
    readonly lock: boolean;
  }): Promise<IssuanceIntent | null> {
    const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
      SELECT ${INTENT_COLUMNS}
      FROM "ConversationIssuanceIntent"
      WHERE "companyId" = ${companyId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        AND "clientMessageId" = ${input.clientMessageId}::uuid
      ${input.lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
    const row = rows[0];
    return row === undefined ? null : toIntent(row);
  }

  /** Read one exact intent by its own identity, under this company. */
  async function readById(intentId: string, lock: boolean): Promise<IssuanceIntent | null> {
    const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
      SELECT ${INTENT_COLUMNS}
      FROM "ConversationIssuanceIntent"
      WHERE "companyId" = ${companyId}::uuid
        AND "intentId" = ${intentId}::uuid
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
    const row = rows[0];
    return row === undefined ? null : toIntent(row);
  }

  /** The case anchor and its immutable origin, locked in this module's order. */
  async function lockCase(callCompanyId: string, caseId: string): Promise<LockedIssuanceCase | null> {
    const originRow = await origin.lock(callCompanyId, caseId);
    const serviceCase = originRow === null ? null : await cases.findById(callCompanyId, caseId);
    return originRow === null || serviceCase === null
      ? null
      : { serviceCase, origin: originRow };
  }

  /**
   * Answer a compare-and-set with the row as it now stands.
   *
   * A transition that changed nothing is not a fault: the caller read a stage that has moved, and the
   * row it now holds is what it has to decide against.
   */
  async function answer(intentId: string, advanced: IntentRow | undefined): Promise<IssuanceTransition> {
    if (advanced !== undefined) return { kind: 'advanced', intent: toIntent(advanced) };
    return { kind: 'unchanged', intent: await readById(intentId, false) };
  }

  /**
   * Set or clear the held link of exactly this admitted delivery.
   *
   * The predicate is the precise logical delivery the unmodified scoped writer created for this
   * admission: this tenant, the conversation's own private address, the empty endpoint scope that
   * writer records, the admission's own delivery reference (`M`) as text, the message id the receipt
   * admitted, this case, and the message's own channel. A sibling delivery, a link recorded by the
   * legacy writer under another scope, and another challenge's hold are all left exactly as they are.
   * The caller has already proved the receipt and its exact turn under the session lock.
   */
  async function holdOrClear(
    input: IssuanceHeldLinkInput,
    verificationId: string,
    move: 'hold' | 'clear',
  ): Promise<number> {
    if (move === 'hold') {
      return tx.$executeRaw`
        UPDATE "InboundDelivery" d
        SET "heldVerificationId" = ${verificationId}::uuid
        FROM "ConversationReceipt" r
        JOIN "Conversation" c
          ON c."companyId" = r."companyId"
         AND c."principalId" = r."principalId"
         AND c."conversationId" = r."conversationId"
        JOIN "CaseMessage" m
          ON m."companyId" = r."companyId"
         AND m."messageId" = r."messageId"
        WHERE r."companyId" = ${companyId}::uuid
          AND r."conversationId" = ${input.conversationId}::uuid
          AND r."clientMessageId" = ${input.clientMessageId}::uuid
          AND r."state" = 'accepted'
          AND r."messageId" IS NOT NULL
          AND c."caseId" = ${input.caseId}::uuid
          AND m."caseId" = ${input.caseId}::uuid
          AND m."direction" = 'inbound'
          AND d."companyId" = r."companyId"
          AND d."endpointRef" = ''
          AND d."deliveryId" = r."clientMessageId"::text
          AND d."messageId" = r."messageId"
          AND d."address" = c."address"
          AND d."channel" = m."channel"
          AND d."heldVerificationId" IS NULL`;
    }
    return tx.$executeRaw`
      UPDATE "InboundDelivery" d
      SET "heldVerificationId" = NULL
      FROM "ConversationReceipt" r
      JOIN "Conversation" c
        ON c."companyId" = r."companyId"
       AND c."principalId" = r."principalId"
       AND c."conversationId" = r."conversationId"
      JOIN "CaseMessage" m
        ON m."companyId" = r."companyId"
       AND m."messageId" = r."messageId"
      WHERE r."companyId" = ${companyId}::uuid
        AND r."conversationId" = ${input.conversationId}::uuid
        AND r."clientMessageId" = ${input.clientMessageId}::uuid
        AND r."state" = 'accepted'
        AND r."messageId" IS NOT NULL
        AND c."caseId" = ${input.caseId}::uuid
        AND m."caseId" = ${input.caseId}::uuid
        AND m."direction" = 'inbound'
        AND d."companyId" = r."companyId"
        AND d."endpointRef" = ''
        AND d."deliveryId" = r."clientMessageId"::text
        AND d."messageId" = r."messageId"
        AND d."address" = c."address"
        AND d."channel" = m."channel"
        AND d."heldVerificationId" = ${verificationId}::uuid`;
  }

  return {
    async lockTarget(input) {
      assertCompany(context, input.companyId);

      // The case anchor, then its immutable origin, then the case as it now stands: the same order
      // every case-scoped writer of this transaction takes, and the order the first-case bind used
      // to write them.
      return {
        case: await lockCase(input.companyId, input.caseId),
        intent: await readIntent({
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          lock: true,
        }),
      };
    },

    async insertPrepared(input) {
      assertCompany(context, input.companyId);
      const inserted = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        INSERT INTO "ConversationIssuanceIntent" (
          "intentId", "companyId", "principalId", "conversationId", "clientMessageId", "caseId",
          "verificationId", "challengeAlias", "issueKey", "settingsRevision", "attemptLimit",
          "resourceType", "resourceId", "action", "subjectActorId", "contactRef", "contactKeyVersion",
          "connectorId", "state", "generation", "startedAt", "expiresAt", "preparedAt")
        VALUES (
          ${input.intentId}::uuid, ${input.companyId}::uuid, ${input.principalId}::uuid,
          ${input.conversationId}::uuid, ${input.clientMessageId}::uuid, ${input.caseId}::uuid,
          ${input.verificationId}::uuid, ${input.challengeAlias}::uuid, ${input.issueKey}::uuid,
          ${input.settingsRevision}, ${input.attemptLimit},
          ${input.resourceType}, ${input.resourceId}, ${input.action}, ${input.subjectActorId},
          ${input.contactRef}, ${input.contactKeyVersion}, ${input.connectorId},
          'prepared', 0, ${input.startedAt}::timestamptz, ${input.expiresAt}::timestamptz,
          ${input.startedAt}::timestamptz)
        ON CONFLICT ("conversationId", "clientMessageId") DO NOTHING
        RETURNING ${INTENT_COLUMNS}`);
      const created = inserted[0];
      if (created !== undefined) return { kind: 'inserted', intent: toIntent(created) };

      // The conflict is this exact (C, M) already being prepared: the first row is the answer, and
      // nothing of it is rewritten.
      const existing = await readIntent({
        conversationId: input.conversationId,
        clientMessageId: input.clientMessageId,
        lock: false,
      });
      if (existing === null) {
        throw conflict('the prepared issuance intent conflicted with a row that is no longer visible', {
          conversationId: input.conversationId,
        });
      }
      return { kind: 'existing', intent: existing };
    },

    async readCandidates(input) {
      assertCompany(context, input.companyId);
      const limit = candidateScanLimit(input.limit);
      const now = context.clock().toISOString();

      // Two kinds of work, one page, and no lock of any kind. An unresolved issuance is due at any
      // age, so it can be claimed or looked up. A live challenge is due while its one prompt has not
      // been published, or once the window it was published under has passed and it has to be ended.
      // That window is the earlier of its own immutable deadline and the deadline its exact persisted
      // pending verification carries — the record this tenant, this case and this challenge own — so a
      // challenge that was written shorter is reached on its own shorter deadline, whether or not its
      // prompt went out. A challenge with no pending record is judged on its immutable deadline alone.
      const rows = await tx.$queryRaw<CandidateRow[]>`
        SELECT i."intentId", i."companyId", i."principalId", c."ownerId", i."conversationId",
               i."clientMessageId", c."address", r."eligibleKidId", r."admittingKidId", i."caseId",
               i."verificationId", i."issueKey", i."state", i."generation", i."expiresAt",
               CASE
                 WHEN i."state" IN ('prepared', 'contacting') THEN 'issuance_open'
                 WHEN LEAST(i."expiresAt", COALESCE(v."expiresAt", i."expiresAt")) <= ${now}::timestamptz
                   THEN 'deadline_passed'
                 ELSE 'prompt_pending'
               END AS "due"
        FROM "ConversationIssuanceIntent" i
        JOIN "Conversation" c
          ON c."companyId" = i."companyId"
         AND c."principalId" = i."principalId"
         AND c."conversationId" = i."conversationId"
        JOIN "ConversationReceipt" r
          ON r."conversationId" = i."conversationId"
         AND r."clientMessageId" = i."clientMessageId"
        -- The challenge's own pending verification, by its exact tenant, case and challenge: at most
        -- one row, and nothing is read for a challenge that has none or whose record already ended.
        LEFT JOIN "VerificationRecord" v
          ON v."companyId" = i."companyId"
         AND v."caseId" = i."caseId"
         AND v."verificationId" = i."verificationId"
         AND v."status" = 'pending'
        WHERE i."companyId" = ${companyId}::uuid
          AND (
            i."state" IN ('prepared', 'contacting')
            OR (
              i."state" = 'active'
              AND (
                i."promptedAt" IS NULL
                OR LEAST(i."expiresAt", COALESCE(v."expiresAt", i."expiresAt")) <= ${now}::timestamptz
              )
            )
          )
        ORDER BY LEAST(i."expiresAt", COALESCE(v."expiresAt", i."expiresAt")), i."intentId"
        LIMIT ${limit}`;
      return rows.map(toCandidate);
    },

    async lockClaim(input) {
      assertCompany(context, input.companyId);

      // The tuple to lock, read inside this transaction's snapshot and decided by nobody: the locked
      // re-read below is what the caller compares against its candidate. The lookup names the whole
      // exact `(C, M)` the caller claims, so an intent id that now names another conversation or
      // another message is not this caller's work and answers nothing.
      const probe = await tx.$queryRaw<{ caseId: string }[]>`
        SELECT "caseId"
        FROM "ConversationIssuanceIntent"
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid`;
      const probeRow = probe[0];
      if (probeRow === undefined) return { kind: 'intent_not_found' };

      const lockedCase = await lockCase(input.companyId, probeRow.caseId);
      const intent = await readById(input.intentId, true);
      // The locked row has to be the same exact `(C, M)` the probe named: anything else is a
      // disagreement this caller refuses instead of acting on.
      if (
        intent === null ||
        intent.conversationId !== input.conversationId ||
        intent.clientMessageId !== input.clientMessageId
      ) {
        return { kind: 'intent_not_found' };
      }
      return { kind: 'locked', case: lockedCase, intent };
    },

    async beginContacting(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at);
      assertGeneration(input.expectedGeneration);
      const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        UPDATE "ConversationIssuanceIntent"
        SET "state" = 'contacting',
            "generation" = "generation" + 1,
            "contactingAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "state" = 'prepared'
          AND "generation" = ${input.expectedGeneration}
          AND ${at}::timestamptz >= "startedAt"
          AND ${at}::timestamptz < "expiresAt"
        RETURNING ${INTENT_COLUMNS}`);
      return answer(input.intentId, rows[0]);
    },

    async claimLookup(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at);
      assertGeneration(input.expectedGeneration);
      const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        UPDATE "ConversationIssuanceIntent"
        SET "generation" = "generation" + 1
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "state" = 'contacting'
          AND "generation" = ${input.expectedGeneration}
          AND ${at}::timestamptz < "expiresAt"
        RETURNING ${INTENT_COLUMNS}`);
      return answer(input.intentId, rows[0]);
    },

    async activate(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at);
      assertGeneration(input.expectedGeneration);
      assertCanonicalUuid(input.issueKey, 'an activation needs the exact provider issue key');
      if (typeof input.protectedHandle !== 'string' || !HANDLE_FORM.test(input.protectedHandle)) {
        throw contractViolation('an activation needs the provider handle it was issued with', {
          intentId: input.intentId,
        });
      }
      if (typeof input.channel !== 'string' || input.channel.length === 0) {
        throw contractViolation('an activation names the channel the handle belongs to', {
          intentId: input.intentId,
        });
      }
      const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        UPDATE "ConversationIssuanceIntent"
        SET "state" = 'active',
            "activatedAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "state" = 'contacting'
          AND "generation" = ${input.expectedGeneration}
          AND "issueKey" = ${input.issueKey}::uuid
          AND "activatedAt" IS NULL
          AND ${at}::timestamptz >= "contactingAt"
          AND ${at}::timestamptz < "expiresAt"
        RETURNING ${INTENT_COLUMNS}`);
      const activated = rows[0];
      // The handle is written in this same transaction and only for the intent this statement just
      // activated: a compare-and-set that matched nothing stores nothing, and the deferred constraint
      // in the migration refuses any path that activates without it.
      if (activated !== undefined) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO "ConversationIssuanceHandle"
            ("intentId", "channel", "connectorId", "protectedHandle", "boundAt")
          VALUES (
            ${input.intentId}::uuid,
            ${input.channel},
            ${activated.connectorId},
            ${input.protectedHandle},
            ${at}::timestamptz
          )`);
      }
      return answer(input.intentId, activated);
    },

    async readProtectedHandle(intentId) {
      assertCompany(context, companyId);
      assertCanonicalUuid(intentId, 'a protected handle read names the exact intent');
      // The one read path to the handle: its own statement against the restricted relation, joined to
      // an active intent of this company so a handle can never be presented for a stage that has not
      // bound it.
      const rows = await tx.$queryRaw<{ protectedHandle: string }[]>(Prisma.sql`
        SELECT h."protectedHandle"
        FROM "ConversationIssuanceHandle" h
        JOIN "ConversationIssuanceIntent" i ON i."intentId" = h."intentId"
        WHERE h."intentId" = ${intentId}::uuid
          AND i."companyId" = ${companyId}::uuid
          AND i."state" = 'active'`);
      const row = rows[0];
      return row === undefined ? null : row.protectedHandle;
    },

    async readHandleRetentionCandidates(input) {
      assertCompany(context, input.companyId);
      const endpoint = scanEndpoint(
        input.companyId,
        input.endpoint,
        'the handle retention scan needs the endpoint it serves',
      );
      const at = assertInstant(input.at);
      const limit = candidateScanLimit(input.limit);
      const after = input.after;

      // The page is one read of this company's activated payloads, driven from the relation that has
      // to be swept: one row per activated challenge whose payload has not been removed yet. The
      // conversation is joined for the tenant tuple a pass locks and for its private address, the
      // principal for the endpoint this composition serves, and the receipt for the disposition and
      // the spent instant that decide whether the payload is due.
      //
      // Due means both halves have already happened, in the order the application writes them: the
      // challenge ended terminally (`terminalAt`) and the admission was spent at or after it
      // (`disposedAt`). The spent instant is the receipt's own immutable record, so no pass has to
      // guess a recovery window that is no longer the one the receipt was admitted under, and no pass
      // can extend one. Nothing is filtered by proof work here: a payload the app still owes work for
      // stays a candidate a later pass reads again, exactly as the due pages of the two deadlines do.
      //
      // The seek is the row comparison over the same three columns the order names, so a page that
      // follows a cursor is the exact continuation of the page before it.
      const seek =
        after === undefined
          ? Prisma.empty
          : Prisma.sql`AND (r."disposedAt", i."conversationId", i."clientMessageId")
              > (${assertInstant(after.spentAt).toISOString()}::timestamptz,
                 ${after.conversationId}::uuid, ${after.clientMessageId}::uuid)`;
      const rows = await tx.$queryRaw<HandleRetentionRow[]>(Prisma.sql`
        SELECT i."intentId", i."companyId", i."principalId", c."ownerId", i."conversationId",
               i."clientMessageId", c."address", i."terminalAt", r."disposedAt"
        FROM "ConversationIssuanceHandle" h
        JOIN "ConversationIssuanceIntent" i
          ON i."intentId" = h."intentId"
        JOIN "Conversation" c
          ON c."companyId" = i."companyId"
         AND c."principalId" = i."principalId"
         AND c."conversationId" = i."conversationId"
        JOIN "ConversationPrincipal" p
          ON p."companyId" = c."companyId"
         AND p."principalId" = c."principalId"
        JOIN "ConversationReceipt" r
          ON r."companyId" = i."companyId"
         AND r."principalId" = i."principalId"
         AND r."conversationId" = i."conversationId"
         AND r."clientMessageId" = i."clientMessageId"
        WHERE i."companyId" = ${companyId}::uuid
          AND p."endpoint" = ${endpoint}
          AND i."state" IN ('expired', 'unavailable')
          AND i."terminalAt" IS NOT NULL
          AND i."activatedAt" IS NOT NULL
          AND r."state" = 'spent'
          AND r."disposedAt" IS NOT NULL
          AND r."disposedAt" <= ${at.toISOString()}::timestamptz
          AND i."terminalAt" <= r."disposedAt"
          ${seek}
        ORDER BY r."disposedAt", i."conversationId", i."clientMessageId"
        LIMIT ${limit}`);
      return rows.map(toHandleRetentionCandidate);
    },

    async disposeHandle(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.intentId, 'a handle disposal names the exact intent');
      const at = assertInstant(input.at);

      // One statement, one exact row, scoped to this company: the payload is removed only while every
      // fact the application judged it on is still the fact on disk. The intent is terminal and was
      // activated; its conversation is the same persisted tenant tuple and still carries the case the
      // intent was prepared for; that case still carries the proven origin this product writes; its own
      // original receipt of this exact `(C, M)` is `spent` no later than the instant passed in, that
      // spend is at or after the terminal instant, and it is at or after the earlier of the deadline the
      // receipt was admitted under and the conversation's retirement deadline — both read from the rows
      // themselves; and the challenge holds neither a counted slot the provider may still answer, nor an
      // outstanding completion the app still owes its history, nor a queued continuation of its own
      // `(C, M, H)`. The guarded DDL trigger repeats the same conditions, so a writer that bypasses this
      // statement cannot remove more than it could, and a row that does not qualify is left exactly as
      // it stands.
      const disposed = await tx.$executeRaw(Prisma.sql`
        DELETE FROM "ConversationIssuanceHandle" h
        USING "ConversationIssuanceIntent" i, "Conversation" c, "ConversationReceipt" r
        WHERE h."intentId" = i."intentId"
          AND i."companyId" = ${companyId}::uuid
          AND i."intentId" = ${input.intentId}::uuid
          AND i."conversationId" = ${input.conversationId}::uuid
          AND i."clientMessageId" = ${input.clientMessageId}::uuid
          AND i."state" IN ('expired', 'unavailable')
          AND i."activatedAt" IS NOT NULL
          AND i."terminalAt" IS NOT NULL
          AND c."companyId" = i."companyId"
          AND c."conversationId" = i."conversationId"
          AND c."principalId" = i."principalId"
          AND c."caseId" = i."caseId"
          AND EXISTS (
            SELECT 1
            FROM "CaseOriginRecord" o
            WHERE o."companyId" = i."companyId"
              AND o."caseId" = i."caseId"
              AND o."origin" = 'conversations_v1'
              AND o."classification" = 'proven'
              AND o."capability" = 'read_and_handoff'
          )
          AND r."companyId" = i."companyId"
          AND r."principalId" = i."principalId"
          AND r."conversationId" = i."conversationId"
          AND r."clientMessageId" = i."clientMessageId"
          AND r."messageId" IS NOT NULL
          AND r."acceptedAt" IS NOT NULL
          AND r."admissionOrdinal" IS NOT NULL
          AND r."decisionId" IS NOT NULL
          AND r."state" = 'spent'
          AND r."disposedAt" IS NOT NULL
          AND r."replayExpiresAt" IS NOT NULL
          AND r."disposedAt" <= ${at.toISOString()}::timestamptz
          AND i."terminalAt" <= r."disposedAt"
          AND r."disposedAt" >= LEAST(r."replayExpiresAt", c."retireAt")
          AND NOT EXISTS (
            SELECT 1
            FROM "VerificationAttemptReservation" v
            WHERE v."companyId" = i."companyId"
              AND v."verificationId" = i."verificationId"
              AND v."outcome" = 'pending'::"VerificationAttemptOutcome"
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "ConversationProofCompletion" pc
            WHERE pc."companyId" = i."companyId"
              AND pc."verificationId" = i."verificationId"
              AND pc."state" = 'outstanding'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "ConversationContinuation" n
            WHERE n."companyId" = i."companyId"
              AND n."conversationId" = i."conversationId"
              AND n."clientMessageId" = i."clientMessageId"
              AND n."challengeAlias" = i."challengeAlias"
              AND n."state" = 'queued'
          )`);
      if (disposed === 1) return { kind: 'disposed' };
      if (disposed > 1) {
        throw conflict('a handle disposal matched more than one protected payload', {
          intentId: input.intentId,
        });
      }

      // Nothing was removed: either the payload has already gone — this pass's own repeat, or another
      // pass — or it is still there because it is not this call's work. The presence of the row is the
      // whole distinction, and it is read inside the same transaction the caller already holds.
      const present = await tx.$queryRaw<{ present: boolean }[]>(Prisma.sql`
        SELECT EXISTS (
          SELECT 1
          FROM "ConversationIssuanceHandle" h
          WHERE h."intentId" = ${input.intentId}::uuid
        ) AS "present"`);
      return present[0]?.present === true ? { kind: 'retained' } : { kind: 'absent' };
    },

    async syncCaseVerification(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.verificationId, 'a case summary names the exact challenge');
      const at = assertInstant(input.at);
      const expiresAt = assertInstant(input.expiresAt);
      const predecessor = input.expectedPriorVerificationId;
      if (predecessor !== null) {
        assertCanonicalUuid(predecessor, 'a replaced case summary names its exact predecessor');
      }
      // The one summary this write may replace besides its own: exactly the predecessor the caller
      // locked, still pending, and with no verification record of this company behind it. A row that
      // names any other id — including a challenge that already succeeded — is left as it stands.
      const replaceablePredecessor =
        predecessor === null
          ? Prisma.sql`FALSE`
          : Prisma.sql`
              "verificationId" = ${predecessor}::uuid
              AND "verificationStatus" = 'pending'::"VerificationStatus"
              AND NOT EXISTS (
                SELECT 1
                FROM "VerificationRecord" r
                WHERE r."companyId" = ${companyId}::uuid
                  AND r."verificationId" = ${predecessor}::uuid
              )`;
      const changed = await tx.$executeRaw(Prisma.sql`
        UPDATE "ServiceCase"
        SET "verificationId" = ${input.verificationId}::uuid,
            "verificationStatus" = 'pending'::"VerificationStatus",
            "verificationExpiresAt" = ${expiresAt}::timestamptz,
            "updatedAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "caseId" = ${input.caseId}::uuid
          -- Only the case that already summarizes this challenge, or none yet, or the exact
          -- predecessor placeholder this pass locked: another challenge's summary — including one
          -- that already succeeded — is never rewritten.
          AND ("verificationId" IS NULL OR "verificationId" = ${input.verificationId}::uuid
               OR (${replaceablePredecessor}))`);
      return changed === 1;
    },

    async markPrompted(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at);
      assertGeneration(input.expectedGeneration);
      const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        UPDATE "ConversationIssuanceIntent"
        SET "promptedAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "state" = 'active'
          AND "generation" = ${input.expectedGeneration}
          AND "promptedAt" IS NULL
          AND ${at}::timestamptz >= "activatedAt"
        RETURNING ${INTENT_COLUMNS}`);
      return answer(input.intentId, rows[0]);
    },

    async terminate(input) {
      assertCompany(context, input.companyId);
      const at = assertInstant(input.at);
      assertGeneration(input.expectedGeneration);
      if (input.state !== 'expired' && input.state !== 'unavailable') {
        throw contractViolation('an issuance is only terminated as expired or unavailable', {
          intentId: input.intentId,
        });
      }
      // `expired` is only honest at or after the deadline: before it, the challenge is still
      // answerable and terminating it would retire a live one.
      const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        UPDATE "ConversationIssuanceIntent"
        SET "state" = ${input.state}::"ConversationIssuanceState",
            "terminalAt" = ${at}::timestamptz
        WHERE "companyId" = ${companyId}::uuid
          AND "intentId" = ${input.intentId}::uuid
          AND "state" = ${input.expectedState}::"ConversationIssuanceState"
          AND "generation" = ${input.expectedGeneration}
          AND "terminalAt" IS NULL
          AND ${at}::timestamptz >= "startedAt"
          AND (${input.state} <> 'expired' OR ${at}::timestamptz >= "expiresAt")
        RETURNING ${INTENT_COLUMNS}`);
      return answer(input.intentId, rows[0]);
    },

    async holdExact(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.verificationId, 'a held link names the exact challenge');
      const linked = await holdOrClear(input, input.verificationId, 'hold');
      return oneRow(linked, 'hold', input.verificationId);
    },

    async clearHeld(input) {
      assertCompany(context, input.companyId);
      assertCanonicalUuid(input.verificationId, 'a cleared link names the exact challenge');
      const cleared = await holdOrClear(input, input.verificationId, 'clear');
      return oneRow(cleared, 'clear', input.verificationId);
    },

    async findRetiredIntent(input) {
      assertCompany(context, input.companyId);
      // One row at most: a conversation cannot have two terminal challenges through this lifecycle
      // because the first one releases its turn and preparation then refuses a replacement.
      const rows = await tx.$queryRaw<{ intentId: string; conversationId: string; clientMessageId: string; state: TerminalIssuanceState }[]>`
        SELECT "intentId", "conversationId", "clientMessageId", "state"
        FROM "ConversationIssuanceIntent"
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "state" IN ('expired', 'unavailable')
        ORDER BY "terminalAt", "intentId"
        LIMIT 1`;
      const row = rows[0];
      return row === undefined
        ? null
        : {
            intentId: row.intentId,
            conversationId: row.conversationId,
            clientMessageId: row.clientMessageId,
            state: row.state,
          };
    },

    async readUnactivatedIssuance(input) {
      assertCompany(context, input.companyId);
      // Every join is an identity the caller already holds, not a value it could choose by presenting a
      // different id: the conversation is this tenant's, under this principal, at its own private
      // address and owned by this owner; its case is the one the caller is attached to, is the intent's
      // own case and carries the proven `conversations_v1` read-and-handoff origin; the receipt is the
      // admitted `(C, M)` that intent was prepared for, still `accepted` or already `spent` by
      // retention.
      //
      // The candidates are *all* of this exact conversation's intents for this exact case and
      // principal, not only the terminal ones. A terminal row is a fact about this conversation only
      // while it is the conversation's whole issuance history: a later live or activated intent means
      // the old terminal row has been superseded — it describes an attempt this conversation has
      // already moved past — and reporting it would describe a live or already-activated issuance as
      // ended.
      //
      // An activated row is answered by the record its activation requires, joined here with exactly
      // the keys the challenge read joins it with (`companyId`, `verificationId`, `caseId`): present
      // means the challenge read was merely taken before that activation committed, and absent means a
      // required relation this release cannot resolve. Neither is a stage this read invents, so an
      // activated issuance missing its history stays an integrity question rather than becoming a
      // fabricated terminal or pending one. The intent's own `clientMessageId` and `verificationId`
      // are selected beside it, so the caller's bounded re-read can require both instead of only the
      // case.
      //
      // The one row is then classified as the stage the issuance stage still owns (`prepared`,
      // `contacting`), as the never-activated terminal fact this statement's own condition binds to its
      // admitted receipt, or as `unresolved`. Nothing hard-codes a stage it cannot read: a terminal stage
      // whose receipt is not the admitted one, and a stage no enum of this schema spells, are answered as
      // the inconsistency they are instead of as a pending issuance.
      //
      // Two rows are read at most and exactly one is answered: two candidates — two terminal rows, or a
      // terminal row beside a live or activated one — are an ambiguity this read refuses to resolve
      // rather than a row it picks. The lookup is therefore bounded and fails closed in one statement,
      // and the row it does return is classified without a second read.
      const rows = await tx.$queryRaw<UnactivatedIssuanceRow[]>(Prisma.sql`
        SELECT i."intentId", i."clientMessageId", i."state"::text AS "state",
               i."terminalAt", i."expiresAt", i."verificationId",
               i."activatedAt" IS NOT NULL AS "activated",
               v."verificationId" IS NOT NULL AS "historyResolved",
               i."state" IN ('expired', 'unavailable')
                 AND i."activatedAt" IS NULL
                 AND i."promptedAt" IS NULL
                 AND i."terminalAt" IS NOT NULL
                 AND r."clientMessageId" IS NOT NULL AS "terminalUnactivated"
        FROM "ConversationIssuanceIntent" i
        JOIN "Conversation" c
          ON c."companyId" = i."companyId"
         AND c."conversationId" = i."conversationId"
         AND c."principalId" = i."principalId"
         AND c."caseId" = i."caseId"
         AND c."ownerId" = ${input.ownerId}::uuid
         AND c."address" = ${input.address}
        JOIN "CaseOriginRecord" o
          ON o."companyId" = i."companyId"
         AND o."caseId" = i."caseId"
         AND o."origin" = 'conversations_v1'
         AND o."classification" = 'proven'
         AND o."capability" = 'read_and_handoff'
        LEFT JOIN "ConversationReceipt" r
          ON r."conversationId" = i."conversationId"
         AND r."clientMessageId" = i."clientMessageId"
         AND r."companyId" = i."companyId"
         AND r."principalId" = i."principalId"
         AND r."state" IN ('accepted', 'spent')
        LEFT JOIN "VerificationRecord" v
          ON v."companyId" = i."companyId"
         AND v."verificationId" = i."verificationId"
         AND v."caseId" = i."caseId"
        WHERE i."companyId" = ${companyId}::uuid
          AND i."conversationId" = ${input.conversationId}::uuid
          AND i."caseId" = ${input.caseId}::uuid
          AND i."principalId" = ${input.principalId}::uuid
        ORDER BY i."terminalAt" DESC NULLS LAST, i."intentId" DESC
        LIMIT 2`);
      return unactivatedIssuanceOf(rows);
    },

    async releaseTurn(input) {
      assertCompany(context, input.companyId);
      // The existing conditional removal of the occupied turn: exactly this company's conversation,
      // occupied by exactly this message. A `prepared` or `contacting` intent that ended terminally has
      // no held link, so the release depends on the slot alone; an active challenge clears its own held
      // link with `clearHeld` in the same transaction. Anything but one row changed rolls the caller's
      // transaction back.
      const released = await tx.$executeRaw`
        DELETE FROM "ConversationTurn"
        WHERE "companyId" = ${companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "clientMessageId" = ${input.clientMessageId}::uuid`;
      return oneRow(released, 'release', input.clientMessageId);
    },
  };
}

/** A stored intent, with the shape this release can reason about. */
function toIntent(row: IntentRow): IssuanceIntent {
  if (!INTENT_STATES.has(row.state)) {
    throw contractViolation('a stored issuance intent is in a stage this release does not know', {
      intentId: row.intentId,
      state: row.state,
    });
  }
  const state = row.state as IssuanceIntentState;
  assertStageShape(row, state);
  return {
    intentId: row.intentId,
    companyId: row.companyId,
    principalId: row.principalId,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    caseId: row.caseId,
    verificationId: row.verificationId,
    challengeAlias: row.challengeAlias,
    issueKey: row.issueKey,
    settingsRevision: row.settingsRevision,
    attemptLimit: row.attemptLimit,
    resourceType: resourceTypeSchema.parse(row.resourceType),
    resourceId: row.resourceId,
    action: actionKindSchema.parse(row.action),
    subjectActorId: row.subjectActorId,
    contactRef: row.contactRef,
    contactKeyVersion: row.contactKeyVersion,
    connectorId: row.connectorId,
    state,
    generation: row.generation,
    contactingAt: row.contactingAt,
    activatedAt: row.activatedAt,
    terminalAt: row.terminalAt,
    promptedAt: row.promptedAt,
    startedAt: row.startedAt,
    expiresAt: row.expiresAt,
    preparedAt: row.preparedAt,
  };
}

/**
 * The explicit shape each stage carries.
 *
 * The migration is the authority and its checks are what a writer cannot skip; this restates the same
 * shape so a row read back into this process is either the stage it claims or a contract violation,
 * never a half-advanced row a caller would have to guess about.
 */
function assertStageShape(row: IntentRow, state: IssuanceIntentState): void {
  const fail = (reason: string): never => {
    throw contractViolation(`a stored issuance intent is not a valid ${state} stage: ${reason}`, {
      intentId: row.intentId,
      state,
      generation: row.generation,
    });
  };

  // The generation is monotone and unbounded above: the deadline bounds the work, never a count.
  if (row.generation < 0) fail('its generation is out of bounds');
  if (state === 'prepared') {
    if (row.generation !== 0) fail('a prepared intent has claimed nothing');
    if (row.contactingAt !== null || row.activatedAt !== null || row.terminalAt !== null || row.promptedAt !== null) {
      fail('a prepared intent has reached no later stage');
    }
    return;
  }
  if (state === 'contacting') {
    if (row.contactingAt === null) fail('a contacting intent records when it was claimed');
    if (row.generation < 1) fail('a contacting intent has been claimed at least once');
    if (row.activatedAt !== null) fail('a contacting intent is not activated');
    return;
  }
  if (state === 'active') {
    if (row.contactingAt === null) fail('an active intent records when it was claimed');
    if (row.activatedAt === null) fail('an active intent carries the provider acceptance');
    if (row.terminalAt !== null) fail('an active intent is not terminal');
    return;
  }
  // A terminal intent keeps the stage markers it reached while it was live, and the one claim is the
  // only move that sets a contacting instant or increments the generation.
  if (row.terminalAt === null) fail('a terminal intent records when it ended');
  if (row.contactingAt === null) {
    // The migration's own terminal rule ends a live stage and changes nothing else, so an intent that
    // ended before its first issue claim is exactly generation 0 with no contacting, activation or
    // prompt instant. A `prepared` intent that reached its deadline is that shape, and this decoder
    // has to answer it: it is the row the terminal transition returns, and a refusal here would leave
    // the admission's receipt, witness, checkpoint and occupied slot behind on every pass.
    if (row.generation !== 0) fail('a terminal intent that was never claimed has claimed nothing');
    if (row.activatedAt !== null) fail('a terminal intent that was never claimed was never activated');
    if (row.promptedAt !== null) fail('a terminal intent that was never claimed was never prompted');
  } else {
    if (row.generation < 1) fail('a terminal intent that was claimed carries its claim generation');
    if (row.activatedAt === null && row.promptedAt !== null) {
      fail('a terminal intent that was never activated was never prompted');
    }
  }
  if (state === 'expired' && row.terminalAt !== null && row.terminalAt.getTime() < row.expiresAt.getTime()) {
    fail('an expiry is at or after the deadline it expires');
  }
}

/**
 * One scanned payload, as the candidate this module's callers act on.
 *
 * The handle value never enters it: the page names the exact tuple and the two instants, and the
 * guarded delete re-reads the row itself.
 */
function toHandleRetentionCandidate(row: HandleRetentionRow): HandleRetentionCandidate {
  return {
    companyId: row.companyId,
    principalId: row.principalId,
    ownerId: row.ownerId,
    address: row.address,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    intentId: row.intentId,
    terminalAt: row.terminalAt,
    spentAt: row.disposedAt,
  };
}

function toCandidate(row: CandidateRow): IssuanceCandidate {
  if (!INTENT_STATES.has(row.state)) {
    throw contractViolation('a due issuance candidate is in a stage this release does not know', {
      intentId: row.intentId,
      state: row.state,
    });
  }
  if (row.due !== 'issuance_open' && row.due !== 'prompt_pending' && row.due !== 'deadline_passed') {
    throw contractViolation('a due issuance candidate has no reason this release knows', {
      intentId: row.intentId,
      due: row.due,
    });
  }
  return {
    intentId: row.intentId,
    companyId: row.companyId,
    principalId: row.principalId,
    ownerId: row.ownerId,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    address: row.address,
    eligibleKidId: row.eligibleKidId,
    admittingKidId: row.admittingKidId,
    caseId: row.caseId,
    verificationId: row.verificationId,
    issueKey: row.issueKey,
    state: row.state as IssuanceIntentState,
    generation: row.generation,
    expiresAt: row.expiresAt,
    due: row.due,
  };
}

/**
 * Exactly one changed row, or a refusal.
 *
 * A hold, a clear and a release each name one exact delivery or slot, so more than one changed row
 * means the predicate was ambiguous. Throwing rolls the caller's encompassing transaction back
 * instead of changing a row nobody named.
 */
function oneRow(changed: number, move: string, id: string): boolean {
  if (changed > 1) {
    throw conflict('an exact delivery move matched more than one row', { move, id });
  }
  return changed === 1;
}

function candidateScanLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_CANDIDATE_SCAN;
  if (!Number.isInteger(limit) || limit < 1) {
    throw contractViolation('a due scan needs a positive whole page size', { limit });
  }
  return Math.min(limit, MAX_CANDIDATE_SCAN);
}

function assertInstant(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw contractViolation('an issuance transition needs the instant it happened at', {});
  }
  return value;
}

/**
 * The configured endpoint a scan serves, refused rather than defaulted when it is not one.
 *
 * The same rule the intake namespace's two retention pages apply: a page is one composition's work, so
 * a caller that names no endpoint is refused before the predicate is built.
 */
function scanEndpoint(companyId: string, endpoint: string, message: string): string {
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw contractViolation(message, { companyId });
  }
  return endpoint;
}

function assertGeneration(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw contractViolation('an issuance transition needs the generation it read', { generation: value });
  }
  return value;
}

function assertCanonicalUuid(value: string, message: string): void {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw contractViolation(message, {});
  }
}
