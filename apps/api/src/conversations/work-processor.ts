import {
  isConciergePersistenceError,
  Prisma,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type ConversationWorkCandidate,
  type IntakeConversation,
  type IntakeKid,
  type IntakePrincipal,
  type IntakeReceipt,
  type OccupiedTurnSlot,
} from '@teekirol/db';
import { webChatMessageId } from '@teekirol/integrations';
import { CONTRACT_VERSION, type InboundMessage, type OutboundMessage } from '@teekirol/shared-types';

import { scopedDeliveryRef } from '../guardrails/content-gate.js';
import {
  CaseBindRollback,
  type ConversationCaseBindService,
  type FirstCaseBindOutcome,
  type FirstCaseRefusal,
  type FirstCaseUnavailable,
  type LockedReceiptContext,
} from './case-bind-service.js';
import type { ConversationIssuanceService, IssuanceRefusal } from './issuance-service.js';
import { lockedConversationRefusal, lockedGrantRefusal } from './locked-access.js';
import { utcIso } from './outcomes.js';
import type { ConversationSessionLock } from './ports.js';

/**
 * The ordinary local processor of admitted Conversations work.
 *
 * The durable queue is what the intake already commits: the conversation's persisted private
 * session, the accepted receipt of one message id and the sole turn that receipt occupies. One
 * candidate is worked whole, in this order:
 *
 * 1. A bounded, non-locking scan of this company and endpoint's candidates. It is a transaction of
 *    its own and it is released before the advisory lock is asked for, so a worker that is only
 *    looking never holds a row lock and never waits for the session lock while holding one. The scan
 *    passes the work that is plainly not this pass's — a turn whose issuance is already prepared, and
 *    an attached case that is not this checkpoint's own automation case — so a bounded page cannot be
 *    filled by rows no pass can progress.
 * 2. `withChatSession(company, actual private address)` on the composition's dedicated connection,
 *    outside any row transaction. It is the one existing advisory lock of this conversation, so the
 *    drain serializes with the admission and the retry that write the same conversation.
 * 3. Two short regular transactions under that one lock, so no transaction is held open across two
 *    stages of the work:
 *    - The first re-resolves the binding in the fixed order — principal/kid, the owner's
 *      conversation, the admission's receipt and turn — judges the current grant, retention, receipt
 *      deadline, exact occupied message id and pending checkpoint on the rows it locked, materializes
 *      the admitted inbound from the guard's own sanitized checkpoint, and opens the first case with
 *      its immutable origin, its message attachment and the conversation's link. That is the whole
 *      of the checked admission, and it commits even when the trusted issuance configuration is not
 *      available. Its own grant, retention and receipt deadline are judged again at a fresh instant
 *      after the bind and before it commits: the second transaction cannot compensate for an
 *      admission that already committed past the authority it read.
 *    - The second re-resolves the same binding and the conversation's case against fresh locked
 *      authority, proves the already-bound case through the checked bind seam, and prepares the one
 *      issuance intent of this `(C, M)` under the effective guard revision, the locked receipt replay
 *      deadline and the locked conversation retirement.
 *
 * A candidate is only ever an optimistic reference, and the kid it hints at is only a hint: the
 * receipt's current credential — the kid an authorized retry bound, else the kid that admitted the
 * text — is re-checked under the lock, and a bound kid that has since expired or been revoked pauses
 * the turn instead of borrowing the admitting kid. A candidate the locked rows no longer prove is
 * abandoned to a later pass. A refusal or an unavailable seam throws, so the first transaction either
 * commits the materialized message, the case, its origin and the link together or writes nothing, and
 * the second either commits the intent or writes nothing. `awaiting_verification` is only ever
 * answered from a durable intent: a preparation that paused leaves the committed case in place, and
 * the next pass resumes it from there.
 *
 * The turn and the checkpoint stay pending: no final reply, withholding or retirement exists in this
 * phase, so nothing releases the slot or completes the intake, and nothing contacts a provider. What
 * this processor commits is preparation, and nothing starts it by itself.
 */

/** The stored member this work needs, judged on the scopes the locked rows grant. */
const WORK_SCOPE = 'conversations_send' as const;

/** How many candidates one scan names, and how many passes one drain may take. */
const DEFAULT_SCAN_LIMIT = 16;
const MAX_SCAN_LIMIT = 64;
const DEFAULT_DRAIN_PASSES = 2;
const MAX_DRAIN_PASSES = 5;

/**
 * Why a candidate is paused: nothing was written, and no later pass of this processor changes that
 * without the underlying rows changing. These are the states the locked re-read finds and the seams'
 * own refusals, never a caller-visible answer.
 */
export type ConversationWorkPause =
  | 'credential_not_found'
  | 'grant_not_live'
  | 'conversation_not_live'
  | 'receipt_not_live'
  | 'turn_released'
  | 'checkpoint_unavailable'
  | 'checkpoint_mismatch'
  /** The checkpoint was already completed: its work is decided and no intent prepares it again. */
  | 'checkpoint_not_pending'
  | 'message_missing'
  | 'message_mismatch'
  | 'existing_case_unproven'
  /** The prepared intent of this `(C, M)` has already passed its own deadline. */
  | 'preparation_expired'
  | IssuanceRefusal;

/** Why this attempt wrote nothing but a later pass may: the binding moved under the lock. */
export type ConversationWorkStale = 'binding_changed' | 'serialization_conflict';

/** Why this attempt could not settle, having written nothing. */
export type ConversationWorkFailure = Exclude<
  FirstCaseUnavailable,
  'case_link_conflict' | 'serialization_conflict'
>;

/**
 * What one candidate settled.
 *
 * `awaiting_verification` is answered only from a durable prepared intent: a preparation that paused
 * leaves the committed case behind and a later pass resumes it. `paused`, `stale` and `failed` wrote
 * nothing in whichever stage they stopped.
 */
export type ConversationWorkOutcome =
  | {
      readonly kind: 'awaiting_verification';
      readonly conversationId: string;
      readonly caseId: string;
      /** True when the turn was already prepared and this call wrote nothing. */
      readonly replayed: boolean;
    }
  | {
      readonly kind: 'paused';
      readonly conversationId: string;
      readonly reason: ConversationWorkPause;
    }
  | {
      readonly kind: 'stale';
      readonly conversationId: string;
      readonly reason: ConversationWorkStale;
    }
  | {
      readonly kind: 'failed';
      readonly conversationId: string;
      readonly reason: ConversationWorkFailure;
    };

/** An attempt that did not settle: everything one candidate can reach other than prepared work. */
type ConversationWorkSettlement = Exclude<
  ConversationWorkOutcome,
  { readonly kind: 'awaiting_verification' }
>;

/** A short stage that stopped having written nothing, with the outcome the attempt stands for. */
interface ConversationSettled {
  readonly kind: 'settled';
  readonly outcome: ConversationWorkSettlement;
}

/** The bounded result of one drain: what was seen and what committed. */
export interface ConversationWorkSummary {
  readonly scanned: number;
  /** Turns whose first case and prepared issuance intent committed in this pass. */
  readonly prepared: number;
  /** Turns an earlier run had already prepared: nothing was written for them. */
  readonly replayed: number;
  readonly paused: number;
  readonly stale: number;
  readonly failed: number;
  readonly outcomes: readonly ConversationWorkOutcome[];
}

export interface ConversationWorkProcessorOptions {
  /** The composition's store: the scan, and the locked transaction of each candidate. */
  readonly store: ConciergeStore;
  /** The first-case bind this phase drains into: it opens the case, origin and attachment. */
  readonly caseBind: ConversationCaseBindService;
  /** The prepared issuance stage the same transaction commits after the bind. */
  readonly issuance: ConversationIssuanceService;
  /** The conversation's existing session lock, taken outside every row transaction. */
  readonly withChatSession: ConversationSessionLock;
  /** The configured company this processor serves; it is the scope of both the scan and the lock. */
  readonly companyId: string;
  /** The configured endpoint part of every candidate's principal. */
  readonly endpoint: string;
  /** At most this many candidates per scan, 1–64. */
  readonly scanLimit?: number;
  /** At most this many passes per drain, 1–5; a pass stops early when nothing moved. */
  readonly drainPasses?: number;
  /** The injected server clock: no instant is read from a candidate. */
  readonly now?: () => Date;
}

export class ConversationWorkProcessor {
  private readonly store: ConciergeStore;
  private readonly caseBind: ConversationCaseBindService;
  private readonly issuance: ConversationIssuanceService;
  private readonly sessionLock: ConversationSessionLock;
  private readonly companyId: string;
  private readonly endpoint: string;
  private readonly scanLimit: number;
  private readonly drainPasses: number;
  private readonly now: () => Date;
  /** The pass running in this process, so two ticks of one process never overlap. */
  private inFlight: Promise<ConversationWorkSummary> | null = null;
  /** Set by `stop`: no pass starts after it, and the one in flight is awaited. */
  private stopped = false;

  constructor(options: ConversationWorkProcessorOptions) {
    if (typeof options.companyId !== 'string' || options.companyId.length === 0) {
      throw new TypeError('the work processor needs the company it serves');
    }
    if (typeof options.endpoint !== 'string' || options.endpoint.length === 0) {
      throw new TypeError('the work processor needs the endpoint it serves');
    }
    this.store = options.store;
    this.caseBind = options.caseBind;
    this.issuance = options.issuance;
    this.sessionLock = options.withChatSession;
    this.companyId = options.companyId;
    this.endpoint = options.endpoint;
    this.scanLimit = bounded(options.scanLimit, DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT, 'scan limit');
    this.drainPasses = bounded(
      options.drainPasses,
      DEFAULT_DRAIN_PASSES,
      1,
      MAX_DRAIN_PASSES,
      'drain passes',
    );
    this.now = options.now ?? (() => new Date());
  }

  /**
   * One bounded local pass: the maintenance cadence's tick and a direct caller's own.
   *
   * A tick that arrives while this process is already draining shares that pass instead of starting a
   * second one, and a tick after `stop` is fenced and answers `null` — nothing is claimed by a
   * process that is shutting down. Cross-process exclusion is not this method's: it is the existing
   * session lock each candidate is drained under.
   */
  async tick(): Promise<ConversationWorkSummary | null> {
    if (this.stopped) return null;
    if (this.inFlight !== null) return this.inFlight;
    const pass = this.drain().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  /** Fence every later pass and await the one in flight, before any pool is closed. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined);
  }

  /**
   * Drain this company and endpoint's admitted turns, within one drain's bounds.
   *
   * Each pass scans once and releases the scan before it locks anything. A pass that settled a turn
   * or found a binding moved can reveal further work in the bounded window, so a later pass reads the
   * queue again; a pass where nothing moved ends the drain. A paused or failed candidate is never
   * re-run, and nothing is retried beyond the configured passes.
   */
  private async drain(): Promise<ConversationWorkSummary> {
    const outcomes: ConversationWorkOutcome[] = [];
    // A candidate this drain settled is not attempted again: a later pass only retries work whose
    // binding moved, so a paused or failed turn cannot be turned into a lock loop.
    const settled = new Set<string>();
    let scanned = 0;

    for (let pass = 0; pass < this.drainPasses; pass += 1) {
      const candidates = await this.store.transaction(this.companyId, (tx) =>
        tx.intake.readWorkCandidates({
          companyId: this.companyId,
          endpoint: this.endpoint,
          limit: this.scanLimit,
        }),
      );
      scanned += candidates.length;
      if (candidates.length === 0) break;

      let moved = false;
      for (const candidate of candidates) {
        const key = `${candidate.conversationId}:${candidate.clientMessageId}`;
        if (settled.has(key)) continue;
        const outcome = await this.process(candidate);
        // A moved binding is retried by a later pass against the queue as it now stands; a pause or
        // a failure is left exactly as it was and is not attempted again by this drain.
        if (outcome.kind === 'paused' || outcome.kind === 'failed') settled.add(key);
        outcomes.push(outcome);
        if (outcome.kind === 'awaiting_verification' || outcome.kind === 'stale') moved = true;
      }
      if (!moved) break;
    }

    return {
      scanned,
      prepared: outcomes.filter((outcome) => outcome.kind === 'awaiting_verification' && !outcome.replayed)
        .length,
      replayed: outcomes.filter((outcome) => outcome.kind === 'awaiting_verification' && outcome.replayed)
        .length,
      paused: outcomes.filter((outcome) => outcome.kind === 'paused').length,
      stale: outcomes.filter((outcome) => outcome.kind === 'stale').length,
      failed: outcomes.filter((outcome) => outcome.kind === 'failed').length,
      outcomes,
    };
  }

  /**
   * One candidate, under the conversation's own advisory lock and two short row transactions.
   *
   * The lock is taken first, on the candidate's actual stored address and outside any transaction,
   * because it is the same lock an admission and a retry of this conversation take. Each stage then
   * opens its own transaction under it and commits before the next one starts, so the lock is the
   * only thing the two stages share: the checked admission is durable before the preparation that
   * needs the trusted issuance configuration is even attempted.
   */
  private async process(candidate: ConversationWorkCandidate): Promise<ConversationWorkOutcome> {
    try {
      return await this.sessionLock(candidate.companyId, candidate.address, () =>
        this.drainTurn(candidate),
      );
    } catch (error) {
      return this.settled(candidate, error);
    }
  }

  /** The two short stages under one lock: the checked admission, then the preparation. */
  private async drainTurn(candidate: ConversationWorkCandidate): Promise<ConversationWorkOutcome> {
    const admitted = await this.store.transaction(candidate.companyId, (tx) =>
      this.commitAdmission(tx, candidate),
    );
    if (admitted.kind !== 'committed') return admitted.outcome;
    return this.store.transaction(candidate.companyId, (tx) => this.prepareTurn(tx, candidate));
  }

  /**
   * The first short transaction: the checked admission, materialized and bound.
   *
   * Everything it writes commits together — the durable inbound, the first case, its immutable
   * origin, the message attachment and the conversation's link — and nothing it writes depends on
   * the trusted issuance configuration, so a preparation that cannot start yet leaves this
   * committed work for a later pass instead of unwinding it.
   */
  private async commitAdmission(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
  ): Promise<
    { readonly kind: 'committed'; readonly caseId: string } | ConversationSettled
  > {
    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked;
    const { principal, kid, conversation, receipt, turn } = locked;

    // A settled turn or a missing receipt is a changed binding, not a refusal: the rows this pass
    // read are no longer the rows it locked.
    if (turn === null || turn.clientMessageId !== receipt.clientMessageId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }
    const admitted = admittedIdentities(receipt);
    if (admitted === null) return settledAs(paused(candidate, 'receipt_not_live'));

    // The sanitized checkpoint of exactly this tenant, channel and scoped delivery is the only
    // content this work may materialize, and it has to be the one the receipt admits.
    const checkpoint = await tx.guard.inbox.find(
      conversation.companyId,
      'web_chat',
      scopedDeliveryRef(conversation.sessionId, candidate.clientMessageId),
    );
    if (checkpoint === null) return settledAs(paused(candidate, 'checkpoint_unavailable'));
    if (
      checkpoint.checkpointId !== admitted.checkpointId ||
      checkpoint.decisionId !== admitted.decisionId ||
      checkpoint.messageId !== admitted.messageId
    ) {
      return settledAs(paused(candidate, 'checkpoint_mismatch'));
    }
    // The intake the admission was taken for is still open. A completed checkpoint already recorded
    // its downstream outcome, so no preparation is started for it.
    if (checkpoint.status !== 'pending') return settledAs(paused(candidate, 'checkpoint_not_pending'));

    // Only a conversation that names no case can be the first writer of its admitted inbound. An
    // attached case means the message was durable before the case, so the bind below is what refuses
    // a missing one instead of an unattached message being inserted for it.
    if (conversation.caseId === null) {
      const refusal = await this.materialize(tx, candidate, conversation, {
        clientMessageId: candidate.clientMessageId,
        messageId: admitted.messageId,
        acceptedAt: admitted.acceptedAt,
        text: checkpoint.fields.text,
      });
      if (refusal !== null) return settledAs(paused(candidate, refusal));
    }

    // The bind opens the case, its immutable origin, the message attachment and the link inside this
    // transaction, so it never takes the advisory lock again: the caller already holds it. A
    // conversation that already names a case is proved by the same seam and written nothing.
    const bound = await this.caseBind.bindInTransaction(tx, this.receiptContext(candidate, conversation, receipt));
    if (bound.kind !== 'bound') throw new WorkRollback(settledBind(candidate.conversationId, bound));

    // The bind reads a case, its origin and a message under its own locks and writes the case, so by
    // the time it answers, the authority read when this binding was locked may already have ended.
    // The same three questions are therefore asked once more at a fresh instant, immediately before
    // this transaction is allowed to commit: the second stage re-reads all of it, but it runs in a
    // later transaction and cannot undo an admission that committed past its own grant, retention or
    // replay window. An expired authority rolls the whole admission back and pauses the turn.
    const late = this.authorityRefusal({ principal, kid, conversation }, receipt, this.now());
    if (late !== null) throw new WorkRollback(paused(candidate, late));
    return { kind: 'committed', caseId: bound.caseId };
  }

  /**
   * The second short transaction: the prepared issuance intent on fresh locked authority.
   *
   * The admission committed first, so this stage never has to hold the case open while it reads a
   * guard revision, a resource directory or a contact. It re-resolves the binding and the
   * conversation's case exactly as the first stage did, proves the already-bound case through the
   * checked bind seam, prepares the one immutable intent, and completes with one last read of the
   * clock and the prepared row's own deadline.
   */
  private async prepareTurn(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
  ): Promise<ConversationWorkOutcome> {
    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked.outcome;
    const { conversation, receipt } = locked;
    // This stage runs only after the case committed; a conversation that names no case again is a
    // binding a later pass must re-read.
    if (conversation.caseId === null) return stale(candidate, 'binding_changed');

    const bound = await this.caseBind.bindInTransaction(tx, this.receiptContext(candidate, conversation, receipt));
    if (bound.kind !== 'bound') throw new WorkRollback(settledBind(candidate.conversationId, bound));

    const admitted = admittedIdentities(receipt);
    if (admitted === null) throw new WorkRollback(paused(candidate, 'receipt_not_live'));
    // The intent's deadline can extend no further than the authority it is prepared under: the
    // locked receipt's replay window and the locked conversation's retirement both bound it.
    const issuance = await this.issuance.prepareInTransaction(tx, {
      companyId: conversation.companyId,
      principalId: candidate.principalId,
      conversationId: conversation.conversationId,
      clientMessageId: candidate.clientMessageId,
      caseId: bound.caseId,
      expiresBy: earliest(admitted.replayExpiresAt, conversation.retireAt),
    });
    if (issuance.kind === 'refused') throw new WorkRollback(paused(candidate, issuance.reason));

    // The clock is read once more immediately before this transaction completes: a grant, a receipt
    // or a conversation that ended while the case seam and the intent were read rolls the intent
    // back, and a prepared row that has already passed its own deadline is never projected as
    // awaiting verification. The committed case stays either way, so a later pass resumes it.
    const late = this.lateRefusal(locked, receipt, issuance.prepared.expiresAt);
    if (late !== null) throw new WorkRollback(paused(candidate, late));

    return {
      kind: 'awaiting_verification',
      conversationId: candidate.conversationId,
      caseId: bound.caseId,
      replayed: issuance.kind === 'already_prepared',
    };
  }

  /**
   * The one scoped binding and grant judgement both short transactions take.
   *
   * The hint names the receipt's current credential: the kid an authorized retry bound, else the kid
   * that admitted the text. It is re-read under the lock and never replaced by another, and the grant
   * and retention the locked rows hold are judged at one instant beside them. The answer is either
   * the whole locked binding or the outcome this attempt stands for, having written nothing.
   */
  private async lockedBinding(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
  ): Promise<
    | {
        readonly kind: 'locked';
        readonly principal: IntakePrincipal;
        readonly kid: IntakeKid;
        readonly conversation: IntakeConversation;
        readonly receipt: IntakeReceipt;
        readonly turn: OccupiedTurnSlot | null;
      }
    | ConversationSettled
  > {
    const kidId = candidate.eligibleKidId ?? candidate.admittingKidId;
    if (kidId === null) return settledAs(paused(candidate, 'credential_not_found'));

    const binding = await tx.intake.lockWorkBinding({
      companyId: candidate.companyId,
      endpoint: this.endpoint,
      principalId: candidate.principalId,
      kidId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      address: candidate.address,
    });
    if (binding.kind === 'credential_not_found') {
      return settledAs(paused(candidate, 'credential_not_found'));
    }
    if (binding.kind === 'conversation_not_found') {
      return settledAs(paused(candidate, 'conversation_not_live'));
    }

    const { principal, kid, conversation, receipt, turn } = binding;
    // A candidate with no live admission is not this pass's work, and the shared judgement below is
    // taken on the admission itself.
    if (receipt === null) return settledAs(paused(candidate, 'receipt_not_live'));
    const refusal = this.authorityRefusal({ principal, kid, conversation }, receipt, this.now());
    if (refusal !== null) return settledAs(paused(candidate, refusal));
    // Only the receipt's current credential is this work's, and only its own message may occupy the
    // conversation's sole turn. Either one having moved leaves a candidate a later pass must re-read.
    if ((receipt.eligibleKidId ?? receipt.admittingKidId) !== kid.kidId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }
    return { kind: 'locked', principal, kid, conversation, receipt, turn };
  }

  /** The receipt context the checked bind seam is handed, from this stage's locked rows. */
  private receiptContext(
    candidate: ConversationWorkCandidate,
    conversation: IntakeConversation,
    receipt: IntakeReceipt,
  ): LockedReceiptContext {
    return {
      companyId: conversation.companyId,
      principalId: candidate.principalId,
      ownerId: conversation.ownerId,
      conversationId: conversation.conversationId,
      clientMessageId: candidate.clientMessageId,
      address: conversation.address,
      // The bind re-reads and proves the message, the checkpoint and the decision under its own row
      // locks; these are the values this stage already saw, and never a caller's.
      messageId: receipt.messageId ?? '',
      checkpointId: receipt.checkpointId ?? '',
      decisionId: receipt.decisionId ?? '',
    };
  }

  /**
   * The durable inbound of this admission, materialized from its own sanitized checkpoint.
   *
   * Every field is taken from the checkpoint, the receipt and the conversation's private address; no
   * text arrives from a caller and no session file is read. A message that already exists is proved
   * to be exactly this delivery's checked text and left alone. `recordInbound` may answer from a
   * delivery receipt an earlier attempt wrote, keeping that receipt's own arrival time, so the row
   * that actually stands is read back and compared with the immutable admission: a mismatch rolls the
   * whole transaction back rather than committing a half-materialized turn.
   *
   * The answer is the reason nothing was written, or `null` when the inbound is durable.
   */
  private async materialize(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    conversation: IntakeConversation,
    admitted: {
      readonly clientMessageId: string;
      readonly messageId: string;
      readonly acceptedAt: Date;
      readonly text: string;
    },
  ): Promise<'message_mismatch' | null> {
    // The message id is derived from the conversation's own address and this delivery, so a receipt
    // admitted for another address or another message can never be materialized here.
    const derived = webChatMessageId({
      companyId: conversation.companyId,
      address: conversation.address,
      clientMessageId: admitted.clientMessageId,
    });
    if (derived !== admitted.messageId) return 'message_mismatch';

    const stored = await tx.messages.findById(conversation.companyId, admitted.messageId);
    if (stored !== null) return isExactAdmittedInbound(stored, conversation, admitted) ? null : 'message_mismatch';

    await tx.messages.recordInbound({
      contractVersion: CONTRACT_VERSION,
      messageId: admitted.messageId,
      companyId: conversation.companyId,
      delivery: {
        channel: 'web_chat',
        deliveryId: admitted.clientMessageId,
        receivedAt: utcIso(admitted.acceptedAt),
        provider: 'web-chat',
        authenticated: true,
        attempts: 1,
      },
      from: { channel: 'web_chat', address: conversation.address },
      contentType: 'text',
      text: admitted.text,
      consent: { status: 'not_requested' },
    } satisfies InboundMessage);

    const written = await tx.messages.findById(conversation.companyId, admitted.messageId);
    if (written === null || !isExactAdmittedInbound(written, conversation, admitted)) {
      throw new WorkRollback(paused(candidate, 'message_mismatch'));
    }
    return null;
  }

  /**
   * The shared grant, retention and receipt judgement, taken on the rows one lock read.
   *
   * Both short transactions take it immediately after their own locks have been acquired, and the
   * preparation takes it once more at a fresh instant before it lets its transaction complete. It is
   * the same three questions each time — the principal and kid still grant this work, the
   * conversation is still inside its retention, and the receipt is still the live admission of an
   * unspent message — so no stage can judge one of them by a looser rule than another.
   */
  private authorityRefusal(
    locked: {
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
    },
    receipt: IntakeReceipt,
    at: Date,
  ): ConversationWorkPause | null {
    if (lockedGrantRefusal(locked.principal, locked.kid, WORK_SCOPE, at) !== null) {
      return 'grant_not_live';
    }
    if (lockedConversationRefusal(locked.conversation, at) !== null) return 'conversation_not_live';
    return isLiveReceipt(receipt, at) ? null : 'receipt_not_live';
  }

  /**
   * Why the locked authority no longer allows the prepared intent to be projected, at a fresh instant.
   *
   * The prepared row's own deadline is checked here as well as the authority it was prepared under, so
   * an earlier run's intent that has already expired is never answered as awaiting verification.
   */
  private lateRefusal(
    locked: {
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
    },
    receipt: IntakeReceipt,
    preparedExpiresAt: Date,
  ): ConversationWorkPause | null {
    const at = this.now();
    const ended = this.authorityRefusal(locked, receipt, at);
    if (ended !== null) return ended;
    return preparedExpiresAt.getTime() <= at.getTime() ? 'preparation_expired' : null;
  }

  /**
   * The answer for an attempt that threw.
   *
   * A rollback this attempt asked for carries its own outcome; a seam rollback carries the outcome
   * the bind stood for; a race is abandoned and left to a later pass; and anything else wrote nothing
   * and is retryable, without a raw error, identifier or message leaving this method.
   */
  private settled(candidate: ConversationWorkCandidate, error: unknown): ConversationWorkOutcome {
    if (error instanceof WorkRollback) return error.outcome;
    if (error instanceof CaseBindRollback) {
      // The seam throws only to roll back, so an outcome that has to be re-read that way is the same
      // work for a later pass; the transaction is gone and nothing was written.
      return error.outcome.kind === 'bound'
        ? stale(candidate, 'binding_changed')
        : settledBind(candidate.conversationId, error.outcome);
    }
    if (isRetryableRace(error)) return stale(candidate, 'serialization_conflict');
    if (isConciergePersistenceError(error) && error.code === 'conflict') {
      return stale(candidate, 'binding_changed');
    }
    return {
      kind: 'failed',
      conversationId: candidate.conversationId,
      reason: 'persistence_unavailable',
    };
  }
}

/**
 * The immutable identities one receipt admitted, or nothing when it is not a live admission yet.
 *
 * Every field is the receipt's own: a message, a checkpoint, a decision and an arrival instant are
 * what a later stage proves its work against, so a receipt missing any of them names no work.
 */
function admittedIdentities(receipt: IntakeReceipt): {
  readonly messageId: string;
  readonly checkpointId: string;
  readonly decisionId: string;
  readonly acceptedAt: Date;
  readonly replayExpiresAt: Date;
} | null {
  const { messageId, checkpointId, decisionId, acceptedAt, replayExpiresAt } = receipt;
  if (
    messageId === null ||
    checkpointId === null ||
    decisionId === null ||
    acceptedAt === null ||
    replayExpiresAt === null
  ) {
    return null;
  }
  return { messageId, checkpointId, decisionId, acceptedAt, replayExpiresAt };
}

/** The earlier of two instants, so a deadline is never later than the authority behind it. */
function earliest(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right;
}

/**
 * Whether a receipt is the live, unspent admission of a message that can still be drained.
 *
 * It is exported so the issuance lifecycle answers the same question about the same row with the same
 * rule, instead of restating it.
 */
export function isLiveReceipt(receipt: IntakeReceipt, at: Date): boolean {
  return (
    receipt.state === 'accepted' &&
    receipt.messageId !== null &&
    receipt.acceptedAt !== null &&
    receipt.checkpointId !== null &&
    receipt.decisionId !== null &&
    receipt.disposedAt === null &&
    receipt.replayExpiresAt !== null &&
    receipt.replayExpiresAt.getTime() > at.getTime()
  );
}

/**
 * Whether one stored message is exactly the delivery and text the admission committed.
 *
 * The sender and address, the scoped delivery id, the authenticated flag, the arrival instant the
 * receipt recorded and the checked text all have to agree; a row that differs anywhere is another
 * writing of this id, never this case's first message.
 */
function isExactAdmittedInbound(
  message: InboundMessage | OutboundMessage,
  conversation: IntakeConversation,
  admitted: { readonly clientMessageId: string; readonly acceptedAt: Date; readonly text: string },
): boolean {
  return (
    'delivery' in message &&
    message.delivery.channel === 'web_chat' &&
    message.delivery.deliveryId === admitted.clientMessageId &&
    message.delivery.authenticated === true &&
    Date.parse(message.delivery.receivedAt) === admitted.acceptedAt.getTime() &&
    message.from.channel === 'web_chat' &&
    message.from.address === conversation.address &&
    message.text === admitted.text
  );
}

/** What a bind outcome that did not bind stands for: a pause, a moved binding or a retry. */
function settledBind(
  conversationId: string,
  outcome: Exclude<FirstCaseBindOutcome, { readonly kind: 'bound' }>,
): ConversationWorkSettlement {
  if (outcome.kind === 'refused') {
    return { kind: 'paused', conversationId, reason: pauseFor(outcome.reason) };
  }
  if (outcome.reason === 'case_link_conflict' || outcome.reason === 'serialization_conflict') {
    return { kind: 'stale', conversationId, reason: 'binding_changed' };
  }
  return { kind: 'failed', conversationId, reason: outcome.reason };
}

/** The seam's own refusal names, mapped onto this processor's pause reasons. */
function pauseFor(reason: FirstCaseRefusal): ConversationWorkPause {
  switch (reason) {
    case 'conversation_not_found':
      return 'conversation_not_live';
    case 'existing_case_unproven':
      return 'existing_case_unproven';
    case 'receipt_not_live':
      return 'receipt_not_live';
    case 'receipt_mismatch':
      return 'receipt_not_live';
    case 'turn_released':
      return 'turn_released';
    case 'message_not_durable':
      return 'message_missing';
    case 'message_mismatch':
    case 'message_conflict':
      return 'message_mismatch';
  }
}

function paused(
  candidate: ConversationWorkCandidate,
  reason: ConversationWorkPause,
): ConversationWorkSettlement {
  return { kind: 'paused', conversationId: candidate.conversationId, reason };
}

function stale(
  candidate: ConversationWorkCandidate,
  reason: ConversationWorkStale,
): ConversationWorkSettlement {
  return { kind: 'stale', conversationId: candidate.conversationId, reason };
}

/** A short stage's exit: the outcome it stands for, having written nothing. */
function settledAs(outcome: ConversationWorkSettlement): ConversationSettled {
  return { kind: 'settled', outcome };
}

/** One whole integer option, or its default; anything else is a construction fault. */
function bounded(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`the ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** A genuine race: two writers of one unique row, or a transaction PostgreSQL aborted. */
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
 * An outcome one short stage has to roll its own writes back to stand for.
 *
 * Within the first stage the materialized inbound, the first case, its origin and the link are one
 * unit, and within the second stage the intent is one unit: a refusal after any of them was written
 * leaves none of that stage's writes, so the turn, its checkpoint and its receipt are exactly as the
 * intake committed them and a later attempt starts from the same durable queue entry.
 */
class WorkRollback extends Error {
  readonly outcome: ConversationWorkSettlement;

  constructor(outcome: ConversationWorkSettlement) {
    super('the work attempt was rolled back');
    this.name = 'WorkRollback';
    this.outcome = outcome;
  }
}
