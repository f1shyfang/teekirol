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
import {
  CONTRACT_VERSION,
  type InboundMessage,
  type OutboundMessage,
  type ServiceCase,
} from '@teekirol/shared-types';

import { scopedDeliveryRef } from '../guardrails/content-gate.js';
import { storedProducer } from '../guardrails/transcript-writer.js';
import {
  HandoffIntakeService,
  type ConversationHandoffOutcome,
} from '../handoffs/handoff-intake.service.js';
import {
  CaseBindRollback,
  type ConversationCaseBindService,
  type FirstCaseBindOutcome,
  type FirstCaseRefusal,
  type FirstCaseUnavailable,
  type LockedReceiptContext,
} from './case-bind-service.js';
import {
  caseReadHostOf,
  observeConversationChallenge,
  readConversationCaseAuthority,
} from './case-read-authority.js';
import type { BookingFactOutcome } from './booking-appointment.js';
import {
  followUpReplyMessageId,
  type ConversationFollowUpSeam,
  type ConversationFollowUpWithholding,
} from './follow-up-turn.js';
import { handoffReplyCopy } from './handoff-copy.js';
import {
  heldReplyFixedCopy,
  heldReplyMessage,
  heldTurnSummaryCandidate,
  HELD_REPLY_CHANNEL,
  type HeldReplyDraft,
  type HeldTurnView,
} from './held-reply.js';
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
 * A *subsequent* message of the same conversation is not another proof. The first transaction reads
 * the conversation's newest activated challenge and compares its own message id with the candidate's:
 * the challenge's own message, and a conversation with no challenge at all, continue through the
 * first-case preparation above exactly as they did, while a later message is an ordinary verified
 * follow-up turn and takes the second path. That path reuses the first step's materialization and then
 * attaches the exact inbound to the case the conversation already names — the same `linkCaseWithin`
 * ledger entry and the same `visibility.stamp` the first-case bind records, with the case and its
 * immutable origin untouched — so a restart replays the same rows instead of opening a second case.
 * It is answered between short transactions over that admission exactly as the held turn's final reply
 * is: one projection transaction that proves both halves of the current grant, the receipt window, the
 * case under the store's lock order with automation still owning it, the shared case read authority, the
 * stored inbound and the guard revision; the guard's own current-revision review of the inbound and of
 * the case summary, with no transaction open; the injected model, with no lock and no transaction; and
 * one publication transaction that proves all of it again — after the guard's slow decision as well as
 * before it — before it writes the reply, stamps it as this conversation's automation turn and releases
 * the exact occupied slot in one commit. With no follow-up seam composed nothing can answer such a turn
 * and every one of them pauses with a bounded reason. A genuinely withheld inbound or reply is the
 * guard's own durable decision, its slot is released, and neither the refused body nor a platform
 * substitution becomes customer copy; an unreachable projection, revision or model is an outage that
 * pauses the turn and writes nothing. A `request_handoff` draft writes the customer's own request
 * through the ordinary handoff intake in that same fenced transaction and is answered with the app's
 * fixed sentence about the queue item it left, and with nothing else.
 *
 * The turn and the checkpoint stay pending on the preparation path: no final reply, withholding or
 * retirement exists there, so nothing releases the slot or completes the intake, and nothing contacts
 * a provider. What that path commits is preparation, and nothing starts it by itself.
 */

/** The stored member this work needs, judged on the scopes the locked rows grant. */
const WORK_SCOPE = 'conversations_send' as const;

/**
 * The two halves a follow-up turn needs before it may reach a model or a publication.
 *
 * The reply is drafted from a case the caller may read and published into the same conversation, so
 * both are demanded on the current bound kid together, exactly as the held turn's final reply demands
 * them. Neither is borrowed from the proof path's credentials.
 */
const READ_SCOPE = 'conversations_read' as const;
const SEND_SCOPE = 'conversations_send' as const;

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
  /**
   * The attached read authority of this conversation's case is not proved on the locked rows: the
   * origin, the owner, the exact resource or the completed proof the reply would be written under, or
   * the effective deadline of that exact proof has passed. Nothing a proof no longer covers is drafted
   * from, read under or published.
   */
  | 'case_unproven'
  /**
   * The conversation's own issuance could not be resolved into a fact or a stage: an activation whose
   * required record does not resolve, an ambiguity of exact candidates, a stored row shape this release
   * cannot classify, or an activation whose own challenge was still not readable on the one bounded
   * retry. None of them is a stage, so this pass pauses on it — before the model, the read-only fact
   * reader, the materialization, the issuance intent and the handoff, whichever branch it reached it
   * from — and decides nothing from rows nobody classified.
   */
  | 'issuance_unresolved'
  /**
   * A current-revision re-check of the follow-up's stored text or of the case summary could not
   * decide, or the revision in force could not be read: nothing is dispatched from text nobody could
   * re-check, and the turn stays as it is rather than being withheld for an outage.
   */
  | 'transcript_unavailable'
  /** The revision moved while the view was decided: its projection no longer stands. */
  | 'revision_drift'
  /** The injected model did not answer: it decided nothing, so nothing is written. */
  | 'model_unavailable'
  /** The guard's own case attachment ledger could not record this inbound's link. */
  | 'guard_unavailable'
  /** The guard refused to link this inbound to the case it is the admitted turn of. */
  | 'attachment_refused'
  /** The admitted inbound could not be stamped into the conversation's transcript index. */
  | 'transcript_membership_refused'
  /**
   * A `request_handoff` draft could not be published, so the queue item this transaction wrote rolled
   * back with the copy it would have answered with: nothing is claimed and the turn is left as it was.
   */
  | 'reply_not_published'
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
 * leaves the committed case behind and a later pass resumes it. `replied` and `withheld` are the two
 * answers a subsequent message can commit — its guarded reply on the case it already belongs to, or
 * the guard's own durable decision to omit it — and both release the exact occupied slot.
 * `paused`, `stale` and `failed` wrote nothing in whichever stage they stopped.
 */
export type ConversationWorkOutcome =
  | {
      readonly kind: 'awaiting_verification';
      readonly conversationId: string;
      readonly caseId: string;
      /** True when the turn was already prepared and this call wrote nothing. */
      readonly replayed: boolean;
    }
  /** A subsequent message was answered: the reply, its stamp and the released slot committed. */
  | {
      readonly kind: 'replied';
      readonly conversationId: string;
      readonly caseId: string;
      readonly messageId: string;
    }
  /** A subsequent message was closed without a reply, by the guard's own durable decision. */
  | {
      readonly kind: 'withheld';
      readonly conversationId: string;
      readonly reason: ConversationFollowUpWithholding;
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

/**
 * An attempt that did not settle: everything one candidate can reach other than committed work.
 *
 * A settlement is what a short stage stands for when it wrote nothing, so the committed answers — a
 * prepared intent, a published reply and a durable withholding — are not settlements.
 */
type ConversationWorkSettlement = Exclude<
  ConversationWorkOutcome,
  | { readonly kind: 'awaiting_verification' }
  | { readonly kind: 'replied' }
  | { readonly kind: 'withheld' }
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
  /** Subsequent messages whose guarded reply, stamp and released slot committed in this pass. */
  readonly replied: number;
  /** Subsequent messages closed without a reply by the guard's own durable decision. */
  readonly withheld: number;
  readonly paused: number;
  readonly stale: number;
  readonly failed: number;
  readonly outcomes: readonly ConversationWorkOutcome[];
}

/**
 * The facts one follow-up view is projected from, with the identities publication has to re-prove.
 *
 * `text` and `requestSummaryCandidate` are both *undecided*: they are the stored strings the
 * projection transaction read, not materialized fields. Each one is decided afterwards, outside every
 * transaction, by its own current-revision guard review under its own stable field key — the inbound
 * under its message key and the case summary under its case key. Everything else is what the
 * publication half compares against, so a draft is only ever published for the exact rows it was
 * written for.
 */
interface PreparedFollowUpTurn {
  readonly caseId: string;
  readonly messageId: string;
  readonly requestedAt: string;
  readonly text: string;
  /** The bounded stored summary text still to be reviewed, or null when the case carries none. */
  readonly requestSummaryCandidate: string | null;
  /** The guard revision the view is projected under; publication must still be at it. */
  readonly revision: number;
  /** The receipt's current bound kid, which publication demands again and never replaces. */
  readonly kidId: string;
  /** The subject the held case's verification established: publication re-proves exactly this one. */
  readonly subjectActorId: string;
  /** The verification the held case's proof completed: publication re-proves exactly this one. */
  readonly verificationId: string;
  /** The exact internal resource reference that proof was scoped to. Never projected. */
  readonly resourceId: string;
  /**
   * The effective deadline the exact proof was granted under, carried from the rows it was proved on.
   *
   * It is the canonical earliest window the issuance, its verification record and its proof scope were
   * committed with — the same `LEAST` the shared read authority's own challenge carries — so it is never
   * re-derived from a configuration here. The dispatch check judges it again after the policy fence, with
   * an inclusive cutoff, because the two live scopes say nothing about the window the proof was granted in;
   * it is judged as the earlier of this prepared deadline and the one the authority re-proved at that check
   * carries, so a window that shortened since the projection is never outlived. Never projected.
   */
  readonly proofExpiresAt: Date;
}

/** What the projection half produced: the view to draft from, or the answer that nothing may run. */
type PreparedFollowUp =
  | { readonly kind: 'prepared'; readonly held: PreparedFollowUpTurn }
  | ConversationSettled;

/**
 * The identities one ordinary follow-up turn is proved under.
 *
 * They are the whole of what a later stage re-proves: the case the turn belongs to, the verification
 * its proof completed and the subject that verification established. A stage that finds another case,
 * another verification or another subject is not finishing the turn this authority opened.
 */
interface ProvedFollowUpCase {
  readonly caseId: string;
  readonly verificationId: string;
  readonly subjectActorId: string;
  /**
   * The exact internal resource reference the proved record was scoped to.
   *
   * It is not projected anywhere: it scopes the read-only appointment port, and the publication half
   * demands it again so a sentence about an appointment is never disclosed under an authority that has
   * moved to another resource since the view was projected.
   */
  readonly resourceId: string;
  /**
   * The effective proof deadline, as the authority's own challenge committed it.
   *
   * `readConversationCaseAuthority` answers it from the activated rows, where it is the canonical
   * `LEAST` of the issuer's, the verification record's and the proof scope's windows. It travels with the
   * authority so a stage that judges the proof again at a later instant — the dispatch check, after the
   * policy fence — never has to guess, re-read or re-derive the deadline it was granted under.
   */
  readonly proofExpiresAt: Date;
}

/**
 * The authority of one follow-up turn, proved on the rows its stage already holds, or why it is gone.
 *
 * `serviceCase` is the case row read on this company's own scope in the same proof, so a caller that
 * needs the case's public summary never reads it a second time, under a weaker check.
 */
type FollowUpAuthority =
  | {
      readonly ok: true;
      readonly authority: ProvedFollowUpCase;
      readonly serviceCase: ServiceCase;
    }
  | { readonly ok: false; readonly reason: 'grant_not_live' | 'case_unproven' };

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
  /**
   * The follow-up turn's seam, or nothing.
   *
   * Only this explicit, configured seam can answer a subsequent message of an already-proved case:
   * the injected model port, the composition's guarded publication, the current-revision projection
   * and the trusted directory the case authority is proved against, plus the content gate whose
   * ledger records the inbound's attachment. Absent (or null), a follow-up turn is authorized and
   * left exactly as it stands with a bounded reason: no model, fallback copy or placeholder outcome
   * is reached, and the first-case preparation path is untouched.
   */
  readonly followUp?: ConversationFollowUpSeam | null;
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
  /** The follow-up turn's seam, or null: with none, a subsequent message is left exactly as it is. */
  private readonly followUp: ConversationFollowUpSeam | null;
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
    this.followUp = options.followUp ?? null;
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
      replied: outcomes.filter((outcome) => outcome.kind === 'replied').length,
      withheld: outcomes.filter((outcome) => outcome.kind === 'withheld').length,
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

  /**
   * The stages under one lock: the checked admission, then the answer that admission belongs to.
   *
   * The admission is the same for both paths. A subsequent message of an already-proved case is then
   * answered as an ordinary verified turn, between its own short transactions; every other admitted
   * turn continues through the first-case preparation.
   */
  private async drainTurn(candidate: ConversationWorkCandidate): Promise<ConversationWorkOutcome> {
    const admitted = await this.store.transaction(candidate.companyId, (tx) =>
      this.commitAdmission(tx, candidate),
    );
    if (admitted.kind !== 'committed') return admitted.outcome;
    if (admitted.followUp) return this.answerFollowUp(candidate, admitted.caseId);
    return this.store.transaction(candidate.companyId, (tx) => this.prepareTurn(tx, candidate));
  }

  /**
   * The first short transaction: the checked admission, materialized and bound.
   *
   * Everything it writes commits together — the durable inbound, the first case, its immutable
   * origin, the message attachment and the conversation's link — and nothing it writes depends on
   * the trusted issuance configuration, so a preparation that cannot start yet leaves this
   * committed work for a later pass instead of unwinding it.
   *
   * A subsequent message of the same conversation takes the same admission and is attached to the
   * case that conversation already names: no second case and no second origin is ever written, and a
   * restart replays the same attachment, ledger entry and stamp instead of duplicating them.
   */
  private async commitAdmission(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
  ): Promise<
    | { readonly kind: 'committed'; readonly caseId: string; readonly followUp: boolean }
    | ConversationSettled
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

    // Which turn is this? The conversation's newest activated challenge names the message that opened
    // the proof path, read here on the rows this transaction holds. A later message of the same
    // conversation is an ordinary follow-up turn of the case that proof already established; the
    // challenge's own message, and a conversation that has activated nothing at all, continue through
    // the first-case preparation exactly as they did.
    //
    // The shared observation is what answers it, so this branch decides nothing by itself. An attached
    // conversation whose challenge read answers nothing therefore asks the conversation's own issuance
    // for the exact identities this lock holds before it is called first-case work: an issuance this
    // deployment could not resolve into a fact or a stage is an outage, not an unanswered challenge, and
    // this pass pauses on it below having written nothing — no materialization, no bind, no issuance
    // intent, no model, no fact read and no handoff.
    const observed = await observeConversationChallenge(tx, caseReadHostOf(conversation));
    if (observed.unresolved) return settledAs(paused(candidate, 'issuance_unresolved'));
    const challenge = observed.challenge;
    const followUp = challenge !== null && challenge.clientMessageId !== candidate.clientMessageId;

    if (followUp) {
      return this.commitFollowUp(tx, candidate, locked, admitted, checkpoint.fields.text);
    }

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
    return { kind: 'committed', caseId: bound.caseId, followUp: false };
  }

  /**
   * The follow-up half of the first transaction: this inbound, attached to the case that already
   * exists.
   *
   * The case and its immutable origin are the ones the proof path already wrote, so nothing here
   * creates, rewrites or re-proves them as new. The turn's whole authority is proved first — this
   * credential's read and send, the case under the store's lock order with automation still owning it,
   * and the shared attached read authority — and only then is the admitted inbound materialized, the
   * conversation's own case proved through the checked bind, and the same `linkCaseWithin` the
   * first-case bind records made to name this delivery in the guard's ledger, with the same stamp
   * admitting it into the conversation's transcript index. Every one of those is idempotent, so an
   * attempt that paused later and is retried writes the same rows again and never a second attachment.
   */
  private async commitFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    locked: {
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
      readonly receipt: IntakeReceipt;
    },
    admitted: {
      readonly messageId: string;
      readonly decisionId: string;
      readonly acceptedAt: Date;
    },
    text: string,
  ): Promise<
    { readonly kind: 'committed'; readonly caseId: string; readonly followUp: true } | ConversationSettled
  > {
    const { principal, kid, conversation, receipt } = locked;
    const caseId = conversation.caseId;
    if (caseId === null) return settledAs(paused(candidate, 'existing_case_unproven'));

    // The turn's whole authority is proved before the first write of the admission: this credential's
    // read and send, the case under the store's lock order, automation's ownership of it and the
    // shared read authority. A message nothing may be attached to is never materialized for it, and a
    // case that is no longer automation's is a pause rather than a draft nobody may answer. With no
    // follow-up seam composed there is no guard ledger to record this inbound's link, so nothing of
    // the admission is written: the turn pauses here and a later composition proves and attaches it.
    const seam = this.followUp;
    if (seam === null) return settledAs(paused(candidate, 'guard_unavailable'));

    const proved = await this.followUpAuthority(tx, seam, { principal, kid, conversation }, caseId, this.now());
    if (!proved.ok) throw new WorkRollback(paused(candidate, proved.reason));

    const refusal = await this.materialize(tx, candidate, conversation, {
      clientMessageId: candidate.clientMessageId,
      messageId: admitted.messageId,
      acceptedAt: admitted.acceptedAt,
      text,
    });
    if (refusal !== null) return settledAs(paused(candidate, refusal));

    // The bind proves the receipt, the checkpoint, the durable inbound and the conversation's own
    // case from the rows this transaction holds. A case it cannot prove is not one this message may
    // be attached to, so it rolls the admission back rather than attaching to a case nobody proved.
    const bound = await this.caseBind.bindInTransaction(tx, this.receiptContext(candidate, conversation, receipt));
    if (bound.kind !== 'bound') throw new WorkRollback(settledBind(candidate.conversationId, bound));
    if (bound.caseId !== caseId) throw new WorkRollback(paused(candidate, 'existing_case_unproven'));

    const attached = await this.attachFollowUp(
      tx,
      candidate,
      conversation,
      { messageId: admitted.messageId, decisionId: admitted.decisionId },
      caseId,
    );
    if (attached !== null) throw new WorkRollback(paused(candidate, attached));

    const late = this.authorityRefusal({ principal, kid, conversation }, receipt, this.now());
    if (late !== null) throw new WorkRollback(paused(candidate, late));
    return { kind: 'committed', caseId, followUp: true };
  }

  /**
   * Attach this admitted inbound to the case the conversation already names.
   *
   * The message is the one the receipt admitted, so it joins the case, the guard's ledger records the
   * delivery that admitted it, and the conversation's transcript index receives it as this
   * conversation's customer turn — the three writes the first-case bind makes for a first message,
   * made here for a later one. Nothing is created for the case itself and its origin is untouched.
   * Each write answers a replay with what already stands, so the whole attachment is idempotent.
   *
   * The answer is the reason nothing was attached, or `null` when all three are durable. With no
   * follow-up seam composed there is no guard whose ledger could record the link, so nothing is
   * attached here: the inbound stays exactly as the receipt admitted it and a later composition that
   * has the seam attaches it then.
   */
  private async attachFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    conversation: IntakeConversation,
    admitted: { readonly messageId: string; readonly decisionId: string },
    caseId: string,
  ): Promise<
    | 'message_missing'
    | 'message_mismatch'
    | 'guard_unavailable'
    | 'attachment_refused'
    | 'transcript_membership_refused'
    | null
  > {
    const seam = this.followUp;
    if (seam === null) return null;

    const stored = await tx.messages.findById(conversation.companyId, admitted.messageId);
    if (stored === null || !('delivery' in stored)) return 'message_missing';
    // A message on another case is another writing of this id, never this conversation's turn.
    if (stored.caseId !== undefined && stored.caseId !== caseId) return 'message_mismatch';
    if (stored.caseId === undefined) {
      const attached = await tx.messages.attachToCase(conversation.companyId, caseId, admitted.messageId);
      if (!attached) return 'message_mismatch';
    }

    const linked = await seam.gate.linkCaseWithin(tx.guard, {
      companyId: conversation.companyId,
      caseId,
      messageId: admitted.messageId,
      intakeDecisionId: admitted.decisionId,
      at: utcIso(this.now()),
      // The delivery is named by the conversation this transaction locked and the receipt this
      // admission holds, never by anything a caller asserted.
      delivery: {
        sessionId: conversation.sessionId,
        address: conversation.address,
        clientMessageId: candidate.clientMessageId,
      },
    });
    if (linked.kind === 'unavailable') return 'guard_unavailable';
    if (linked.kind !== 'linked') return 'attachment_refused';

    const stamped = await tx.visibility.stamp({
      companyId: conversation.companyId,
      conversationId: conversation.conversationId,
      caseId,
      messageId: admitted.messageId,
      role: 'customer',
      provenance: 'receipt_linked_inbound',
    });
    if (stamped.kind === 'refused') return 'transcript_membership_refused';
    return null;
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
   * One subsequent message, answered as an ordinary verified turn of the case it belongs to.
   *
   * Six steps, and no row transaction is crossed between them: a short projection that proves the
   * turn's whole authority on the rows it locks — both halves of the grant, the case under the store's
   * lock order with automation owning it, the shared read proof and the revision in force — and reads
   * the inbound's stored text and the case's summary as two undecided candidates; the guard's
   * current-revision review of *each* of those fields, with its own stable field key and with no
   * transaction open, because the gate reads the revision in force itself; a re-read of the revision in
   * force after that projection, so a view decided under one revision is never dispatched under
   * another; the model, with no transaction and no lock; a status answer's appointment fact, read
   * outside every transaction through the same reproof taken once more in a short transaction of its
   * own and only when the draft asked for it; and a last short transaction that proves all
   * of it again — after the guard's slow publication decision as well as before it — before it
   * publishes the reply, stamps it and releases the exact occupied slot.
   *
   * A genuinely withheld inbound, or a reply the guard refused, is the guard's own durable decision:
   * the turn is closed without a reply — under the same case, proof and revision that decision was
   * taken under — and its slot is released. An unreachable projection, revision or model is an outage:
   * nothing is written and the turn is left exactly as it stands. A model that returned no publishable
   * draft is that same outage in effect: no guard decision exists to be durable, so the turn pauses
   * with its slot instead of being closed as a refusal nobody made.
   */
  private async answerFollowUp(
    candidate: ConversationWorkCandidate,
    caseId: string,
  ): Promise<ConversationWorkOutcome> {
    const seam = this.followUp;
    if (seam === null) return pausedOutcome(candidate, 'transcript_unavailable');

    const projected = await this.store.transaction(candidate.companyId, (tx) =>
      this.projectFollowUp(tx, candidate, caseId),
    );
    if (projected.kind === 'settled') return projected.outcome;
    const held = projected.held;

    // The stored inbound's own field projection, with no row transaction open: a tightened revision
    // ends the turn here rather than handing a model text nobody projected.
    let verdict: Awaited<ReturnType<ConversationFollowUpSeam['projection']['reviewMessage']>>;
    try {
      verdict = await seam.projection.reviewMessage({
        companyId: candidate.companyId,
        caseId: held.caseId,
        conversationId: candidate.conversationId,
        messageId: held.messageId,
        role: 'customer',
        direction: 'inbound',
        text: held.text,
        at: this.now(),
      });
    } catch {
      return pausedOutcome(candidate, 'transcript_unavailable');
    }
    if (verdict.kind === 'unavailable') return pausedOutcome(candidate, 'transcript_unavailable');
    if (verdict.kind === 'withhold') {
      // A terminal omission: the review recorded it, and this transaction releases the slot under the
      // same authority. None of the stored text is carried anywhere.
      return this.store.transaction(candidate.companyId, (tx) =>
        this.omitFollowUp(tx, candidate, held, 'transcript_withheld'),
      );
    }

    // The case's request summary as its *own* field, decided independently under its own stable key. A
    // withheld optional field is omitted — the turn still runs on the text the customer wrote — while
    // an outage pauses it, because nothing may be dispatched from a view one field of which nobody
    // could decide.
    let requestSummary: string | null = null;
    if (held.requestSummaryCandidate !== null) {
      let summaryVerdict: Awaited<
        ReturnType<ConversationFollowUpSeam['projection']['reviewCaseRequestSummary']>
      >;
      try {
        summaryVerdict = await seam.projection.reviewCaseRequestSummary({
          companyId: candidate.companyId,
          caseId: held.caseId,
          conversationId: candidate.conversationId,
          text: held.requestSummaryCandidate,
          at: this.now(),
        });
      } catch {
        return pausedOutcome(candidate, 'transcript_unavailable');
      }
      if (summaryVerdict.kind === 'unavailable') return pausedOutcome(candidate, 'transcript_unavailable');
      requestSummary = summaryVerdict.kind === 'keep' ? summaryVerdict.text : null;
    }

    // The revision in force, read again after both fields were projected: a revision that moved while
    // they were decided means the view was decided under rules that no longer stand.
    let revisionAfterProjection: number | null;
    try {
      revisionAfterProjection = await seam.projection.readRevision(candidate.companyId);
    } catch {
      return pausedOutcome(candidate, 'transcript_unavailable');
    }
    if (revisionAfterProjection === null) return pausedOutcome(candidate, 'transcript_unavailable');
    if (revisionAfterProjection !== held.revision) return pausedOutcome(candidate, 'revision_drift');

    // Both fields have been projected and the revision has been read again, so the whole projected
    // authority is demanded once more on freshly locked rows, immediately before the draft: a kid, a
    // case, a verification, a subject or a revision that moved while the two fields were decided ends
    // the turn here, and no model is handed a view nobody projected.
    const reproved = await this.store.transaction(candidate.companyId, (tx) =>
      this.reproveProjectedFollowUp(tx, candidate, held),
    );
    if (reproved !== null) return reproved.outcome;

    // The model, with no lock and no transaction: it is handed the closed view and nothing else. The
    // reproof above is the last thing before it: nothing is awaited between that proof and this call, so
    // the view reaches the model under exactly the authority that was just proved for it.
    const view: HeldTurnView = {
      channel: HELD_REPLY_CHANNEL,
      caseId: held.caseId,
      conversationId: candidate.conversationId,
      messageId: held.messageId,
      requestedAt: held.requestedAt,
      text: verdict.text,
      requestSummary,
    };
    let draft: HeldReplyDraft | null = null;
    try {
      draft = await seam.model.draft(view);
    } catch {
      // A model that could not answer has decided nothing: no row is written and the turn stays as it
      // is for a later pass that reads the queue as it then stands.
      return pausedOutcome(candidate, 'model_unavailable');
    }

    // The appointment fact, read only for the one kind that asks for it and only after the model has
    // answered: a change this channel declines, a request for a person, an ordinary reply, a draft nobody
    // could build and a model that omitted its answer all read nothing at all. The read is scoped by the
    // authority, so the same reproof is taken again in a transaction of its own that ends before the port
    // is called; the sentence that repeats a schedule is then rendered by this app from this outcome after
    // the publication's own re-proof, never from the model's wording.
    let facts: BookingFactOutcome | null = null;
    if (draft?.kind === 'booking_status') {
      const appointment = await this.bookingStatusFacts(candidate, held);
      if (appointment.kind === 'paused') return appointment.outcome;
      facts = appointment.facts;
    }

    return this.store.transaction(candidate.companyId, (tx) =>
      this.publishFollowUp(tx, candidate, held, view, draft, facts),
    );
  }

  /**
   * The one appointment read of this turn, taken only for a `booking_status` draft and only after it.
   *
   * The read is scoped by the authority, so it is not taken from a proof that was taken before a model ran:
   * the same reproof the dispatch takes is taken again in a transaction of its own, which writes nothing and
   * ends before the port is called, and only an authority that still stands leaves this turn with a fact. The
   * read itself is of exactly the scope that proof names — this company, this case and the internal resource
   * reference the view was projected with — and it decides nothing else. A port this composition never
   * injected, or one that throws, is not a fact: both leave `null`, and the copy that answers a status
   * question then says truthfully that the details cannot be confirmed. Nothing from this read is added to
   * the view the model was handed.
   */
  private async bookingStatusFacts(
    candidate: ConversationWorkCandidate,
    held: PreparedFollowUpTurn,
  ): Promise<
    | { readonly kind: 'paused'; readonly outcome: ConversationWorkSettlement }
    | { readonly kind: 'read'; readonly facts: BookingFactOutcome | null }
  > {
    const refused = await this.store.transaction(candidate.companyId, (tx) =>
      this.reproveProjectedFollowUp(tx, candidate, held),
    );
    if (refused !== null) return { kind: 'paused', outcome: refused.outcome };

    const port = this.followUp?.bookingFacts ?? null;
    if (port === null) return { kind: 'read', facts: null };
    try {
      return {
        kind: 'read',
        facts: await port.read({
          companyId: candidate.companyId,
          caseId: held.caseId,
          resourceId: held.resourceId,
        }),
      };
    } catch {
      return { kind: 'read', facts: null };
    }
  }

  /**
   * The facts a follow-up view is built from, or the answer that nothing may be built.
   *
   * Everything is re-read here on the rows this transaction locks: the receipt's current bound kid,
   * the conversation's retention and retirement, the live admission, the exact occupied turn, this
   * credential's read and send together, the case under the store's lock order with automation still
   * owning it, the shared attached-case read authority — origin, owner, resource, completed proof,
   * link and audit — the inbound row the receipt itself admitted, and the case's summary as one
   * bounded field of the row that authority was proved on. The revision in force is fenced and read
   * here too, because it is the revision the view will be projected under. Nothing is decided about
   * the text itself: that is the gate's own review, which runs outside every transaction.
   */
  private async projectFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    caseId: string,
  ): Promise<PreparedFollowUp | ConversationSettled> {
    const seam = this.followUp;
    if (seam === null) return settledAs(paused(candidate, 'transcript_unavailable'));

    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked;
    const { principal, kid, conversation, receipt, turn } = locked;
    if (turn === null || turn.clientMessageId !== receipt.clientMessageId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }
    const admitted = admittedIdentities(receipt);
    if (admitted === null) return settledAs(paused(candidate, 'receipt_not_live'));
    if (conversation.caseId === null || conversation.caseId !== caseId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }

    // The turn's whole authority, at this transaction's own instant: this credential's read and send,
    // the case under the store's lock order, automation's current ownership of it and the shared
    // attached read authority — origin, owner, resource, completed proof, link and audit — on this
    // conversation's own challenge and this case. Nothing is projected for a case any of that no
    // longer proves, and the case summary below is taken from the row this same proof read.
    const at = this.now();
    const proved = await this.followUpAuthority(tx, seam, { principal, kid, conversation }, caseId, at);
    if (!proved.ok) return settledAs(paused(candidate, proved.reason));

    // The admitted text of this turn, read from the row the receipt's own checkpoint wrote: it has to
    // be this conversation's inbound on this case, at this conversation's own private address.
    const stored = await tx.messages.findById(conversation.companyId, admitted.messageId);
    if (
      stored === null ||
      !('delivery' in stored) ||
      stored.caseId !== conversation.caseId ||
      stored.from.address !== conversation.address
    ) {
      return settledAs(paused(candidate, 'message_missing'));
    }

    // The case's own public request summary, taken as its own *candidate* field: no other field of the
    // case is read, and a summary this read cannot carry safely is omitted rather than truncated.
    const requestSummaryCandidate = heldTurnSummaryCandidate(proved.serviceCase.request.summary);

    await tx.guard.settings.fence(conversation.companyId);
    const active = await tx.guard.settings.readActive(conversation.companyId);

    return {
      kind: 'prepared',
      held: {
        caseId: conversation.caseId,
        messageId: admitted.messageId,
        requestedAt: utcIso(at),
        text: stored.text,
        requestSummaryCandidate,
        revision: active?.revision ?? 0,
        kidId: kid.kidId,
        subjectActorId: proved.authority.subjectActorId,
        verificationId: proved.authority.verificationId,
        resourceId: proved.authority.resourceId,
        proofExpiresAt: proved.authority.proofExpiresAt,
      },
    };
  }

  /**
   * The omission transaction: the same authority, proved first, and then the release itself.
   *
   * It exists as a transaction of its own because the decision that ends the turn — the gate's review
   * of the stored text — is taken outside every transaction. Nothing is released when the authority it
   * needs is no longer there: the exact rows the view was projected from are demanded again (the bound
   * kid, the case the conversation names, the verification and the subject), the same read and send,
   * the same case under the store's lock order with automation still owning it and the same shared read
   * authority are proved at this transaction's own instant, and the revision the omission was decided
   * under is read once more under its own fence. A decision taken under rules that no longer stand
   * closes nothing here: the turn stays exactly as it is for a pass that reads the queue again.
   */
  private async omitFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    held: PreparedFollowUpTurn,
    reason: ConversationFollowUpWithholding,
  ): Promise<ConversationWorkOutcome> {
    const seam = this.followUp;
    if (seam === null) return pausedOutcome(candidate, 'case_unproven');
    // The same exact-projected check the draft is guarded by, on the rows this transaction locks:
    // the bound kid, the case the conversation names, the verification and the subject the view was
    // projected under, and the revision the decision was taken under. A fresh, unrelated proof of the
    // same case does not close this turn, because it was not the authority the omission was decided
    // on.
    const reproved = await this.reproveProjectedFollowUp(tx, candidate, held);
    if (reproved !== null) return reproved.outcome;
    return this.withholdFollowUp(tx, candidate, reason);
  }

  /**
   * Close this follow-up turn without a reply: the exact occupied slot is released and nothing is
   * published.
   *
   * The omission itself is already durable: it is the guard's own recorded decision, taken under the
   * revision in force, either about the stored inbound or about the drafted reply. Neither the refused
   * body nor the platform's own fixed substitution becomes customer copy, and no claim, handoff,
   * booking or proposal is written for it.
   */
  private async withholdFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    reason: ConversationFollowUpWithholding,
  ): Promise<ConversationWorkOutcome> {
    const released = await tx.issuance.releaseTurn({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    });
    if (!released) throw new WorkRollback(stale(candidate, 'binding_changed'));
    return { kind: 'withheld', conversationId: candidate.conversationId, reason };
  }

  /**
   * The publication half: the same authority, read proof and revision, proved again after the model
   * and again at a fresh instant after the guard's own slow decision.
   *
   * The transaction's own `at` re-locks the rows and re-proves the whole authority — this credential's
   * read and send, the case under the store's lock order with automation still owning it, and the
   * shared read authority's case, verification and subject, which have to be exactly the ones the view
   * was projected under — beside the revision it was projected at; `writtenAt` is sampled after the
   * guard has decided the reply and re-proves all of it once more, so a reply never commits under an
   * authority, a proof, an owner or a revision that lapsed while the draft was written or the decision
   * was taken. The reply, its transcript member and the released slot are one commit: a part of it that
   * does not take throws, so the caller's transaction rolls back and the next pass reads the queue as
   * it then stands.
   *
   * A `request_handoff` draft is the one outcome that writes before its copy exists, because the fixed
   * sentence depends on the queue row the intake left. Everything the same transaction wrote is
   * therefore part of the same unit: a refusal, an omission or a lapsed authority after that row rolls
   * the whole transaction back, so a committed request never outlives the answer that belongs to it.
   */
  private async publishFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    held: PreparedFollowUpTurn,
    view: HeldTurnView,
    draft: HeldReplyDraft | null,
    facts: BookingFactOutcome | null,
  ): Promise<ConversationWorkOutcome> {
    const seam = this.followUp;
    if (seam === null) return pausedOutcome(candidate, 'transcript_unavailable');

    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked.outcome;
    const { principal, kid, conversation, receipt, turn } = locked;
    const at = this.now();
    if (turn === null || turn.clientMessageId !== receipt.clientMessageId) {
      return stale(candidate, 'binding_changed');
    }
    // The exact rows the model was handed a view of: another kid, another message, another conversation
    // or another case means this draft is not this turn's answer, so it is discarded unread.
    if (
      kid.kidId !== held.kidId ||
      receipt.messageId !== view.messageId ||
      conversation.caseId !== held.caseId
    ) {
      return stale(candidate, 'binding_changed');
    }
    const ended = this.authorityRefusal({ principal, kid, conversation }, receipt, at);
    if (ended !== null) return pausedOutcome(candidate, ended);
    // The whole authority is demanded on the locked rows, and its identities have to be the ones this
    // view was written under: a kid that lost read or send, a case automation no longer owns, another
    // verification or another subject is a draft this turn may not publish, so it is discarded unread
    // and no other credential of the principal is borrowed for it.
    const proved = await this.followUpAuthority(
      tx,
      seam,
      { principal, kid, conversation },
      held.caseId,
      at,
    );
    if (!proved.ok) return pausedOutcome(candidate, proved.reason);
    if (
      proved.authority.subjectActorId !== held.subjectActorId ||
      proved.authority.verificationId !== held.verificationId ||
      // The appointment fact this turn read was scoped by the internal resource reference the view was
      // projected with, so an authority that now names another resource cannot disclose a sentence about
      // the old one.
      proved.authority.resourceId !== held.resourceId
    ) {
      return pausedOutcome(candidate, 'case_unproven');
    }

    // The revision in force, taken under its own fence: a publication that landed while the model was
    // drafting is a drift, and a drifted view is discarded rather than published under rules nobody
    // projected it with.
    await tx.guard.settings.fence(candidate.companyId);
    const active = await tx.guard.settings.readActive(candidate.companyId);
    if ((active?.revision ?? 0) !== held.revision) return pausedOutcome(candidate, 'revision_drift');

    let handoff: ConversationHandoffOutcome | null = null;
    if (draft !== null && draft.kind === 'request_handoff') {
      handoff = await HandoffIntakeService.requestConversationHandoff(tx, {
        companyId: candidate.companyId,
        caseId: held.caseId,
        actorId: proved.authority.subjectActorId,
        at,
      });
    }

    // Every check below runs with the request already written, so a returned pause would commit the
    // queue item, its audit event and the case status behind a copy nobody published. A written
    // request answers a refusal with the rollback instead, and the turn stays for a pass that can do
    // both.
    const stop = (reason: ConversationWorkPause): ConversationWorkOutcome => {
      if (handoff !== null) throw new WorkRollback(paused(candidate, reason));
      return pausedOutcome(candidate, reason);
    };

    const copy = handoff === null ? null : handoffReplyCopy(handoff);
    // The two outcomes whose copy is this app's, not the model's: the fixed guarded decline of a change
    // this channel cannot make (which offers an adviser and requests nothing) and the status sentence
    // rendered from the appointment fact read under this authority. A model's own wording never becomes a
    // schedule, a change or a referral claim.
    const fixed = handoff === null && draft !== null ? heldReplyFixedCopy(draft, facts) : null;
    // A draft that could not be built into a publishable message — none was returned at all, or its
    // body was blank, not text, or past the bound — decided nothing durable: the guard never saw it,
    // so there is no omission of its own to commit. The turn therefore pauses and keeps its slot,
    // rather than being closed as a refusal nobody made, and this path never types a dummy body, a
    // fixed substitute or a canned claim into a transcript to fill the gap.
    const text = copy ?? fixed;
    const answer: HeldReplyDraft | null =
      text !== null ? { kind: 'reply', text } : handoff === null ? draft : null;
    const message =
      answer === null
        ? null
        : heldReplyMessage({
            companyId: candidate.companyId,
            caseId: held.caseId,
            address: conversation.address,
            inReplyToMessageId: view.messageId,
            messageId: followUpReplyMessageId({
              companyId: candidate.companyId,
              conversationId: candidate.conversationId,
              clientMessageId: candidate.clientMessageId,
            }),
            createdAt: utcIso(at),
            draft: answer,
          });
    if (message === null) {
      if (handoff !== null) throw new WorkRollback(paused(candidate, 'reply_not_published'));
      return pausedOutcome(candidate, 'reply_not_published');
    }

    const published = await seam.publication.publishWithOrigin(tx.guard, message);

    // The guard decision is the last slow step before the row is written, so the instant and every
    // part of the authority are judged again after it — the same read and send, the same case under
    // the store's lock order with automation still owning it, and the same proof.
    const writtenAt = this.now();
    const endedLate = this.authorityRefusal({ principal, kid, conversation }, receipt, writtenAt);
    if (endedLate !== null) return stop(endedLate);
    const provedLate = await this.followUpAuthority(
      tx,
      seam,
      { principal, kid, conversation },
      held.caseId,
      writtenAt,
    );
    if (!provedLate.ok) return stop(provedLate.reason);
    // The reply is written under one case, one actor and one proof, and the authority that closes this
    // turn — after the guard's slow decision as well as before it — has to be the same three: anything
    // else is a case, a subject or a verification that moved, so nothing protected is left behind. The
    // resource the sentence about an appointment was scoped by is part of that identity.
    if (
      provedLate.authority.subjectActorId !== held.subjectActorId ||
      provedLate.authority.verificationId !== held.verificationId ||
      provedLate.authority.resourceId !== held.resourceId
    ) {
      return stop('case_unproven');
    }
    await tx.guard.settings.fence(candidate.companyId);
    const activeLate = await tx.guard.settings.readActive(candidate.companyId);
    if ((activeLate?.revision ?? 0) !== held.revision) return stop('revision_drift');

    if (published.kind === 'omitted' || published.origin === 'fallback') {
      // The guard refused the drafted reply. Its own fixed copy is the platform's receipt, not this
      // conversation's model copy, and `model_reply` provenance would mislabel it as a model turn — so
      // neither the refused body nor the substitution is stored or stamped. The turn is withheld
      // terminally in this same transaction instead, and a request written in this transaction rolls
      // back with the copy the guard declined to publish.
      if (handoff !== null) throw new WorkRollback(paused(candidate, 'reply_not_published'));
      return this.withholdFollowUp(tx, candidate, 'reply_omitted');
    }

    const reply = await tx.messages.recordOutbound(
      published.message,
      storedProducer(published, { authorKind: 'automation' }),
    );
    // The member is stamped from the row this transaction just published and from its recorded
    // automation producer, which is what makes the turn an assistant turn no reader has to guess at.
    const stamped = await tx.visibility.stamp({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      caseId: held.caseId,
      messageId: reply.messageId,
      role: 'assistant',
      provenance: 'model_reply',
    });
    if (stamped.kind === 'refused') {
      throw new WorkRollback(paused(candidate, 'transcript_membership_refused'));
    }
    // The turn this message occupied is released exactly once, in the same commit as the reply it was
    // answered with.
    const released = await tx.issuance.releaseTurn({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    });
    if (!released) throw new WorkRollback(stale(candidate, 'binding_changed'));
    return {
      kind: 'replied',
      conversationId: candidate.conversationId,
      caseId: held.caseId,
      messageId: reply.messageId,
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
   * The whole authority of one ordinary follow-up turn, proved on the rows its stage already locked.
   *
   * A follow-up turn drafts from a case and publishes into the same conversation, so it demands both
   * halves of this credential together and never borrows another one: a kid that lost read or send
   * pauses the turn. It then takes the store's lock order for a case — the tenant anchor first, then
   * the immutable origin that anchor carries — so nothing about the case is decided before both are
   * held, and reads the case on this company's own scope.
   *
   * The case has to be automation's: an `operator` owner, a claimed one (`ownerId`) or a paused one is
   * a human's case, and no ordinary turn is drafted from it or published into it. The shared attached
   * read authority is then asked for exactly this conversation and this case — origin, owner, resource,
   * completed proof, link and identity audit — so a case, a verification or a subject that moved is a
   * lost authority rather than a draft published under rules that no longer stand.
   *
   * Every caller takes it under its own locked binding and occupied turn, with the instant it judges
   * at, and compares what it gets back with what its view was written under.
   */
  private async followUpAuthority(
    tx: ConciergeTransactionScope,
    seam: ConversationFollowUpSeam,
    locked: {
      readonly principal: IntakePrincipal;
      readonly kid: IntakeKid;
      readonly conversation: IntakeConversation;
    },
    caseId: string,
    at: Date,
  ): Promise<FollowUpAuthority> {
    if (
      lockedGrantRefusal(locked.principal, locked.kid, READ_SCOPE, at) !== null ||
      lockedGrantRefusal(locked.principal, locked.kid, SEND_SCOPE, at) !== null
    ) {
      return { ok: false, reason: 'grant_not_live' };
    }

    const { conversation } = locked;
    const origin = await tx.origin.lock(conversation.companyId, caseId);
    if (origin === null) return { ok: false, reason: 'case_unproven' };

    // The anchor is held, so the instant the case is described at is sampled here: a verification
    // that lapsed while this call waited for the case lock is judged at the instant the locks
    // returned, not at the one the caller named before them.
    const provedAt = this.now();

    const serviceCase = await tx.cases.findById(conversation.companyId, caseId);
    if (serviceCase === null) return { ok: false, reason: 'case_unproven' };
    const owner = serviceCase.owner;
    if (owner.kind !== 'automation' || owner.ownerId !== undefined || owner.automationPaused) {
      return { ok: false, reason: 'case_unproven' };
    }

    const authority = await readConversationCaseAuthority(tx, seam.directory, {
      conversation,
      at: provedAt,
    });
    // Every refusal pauses this pass — an own issuance this deployment could not resolve into a fact or
    // a stage included — and returning here is what keeps the model, the fact read, the handoff and the
    // publication from running on rows nobody classified.
    if (!authority.ok) return { ok: false, reason: 'case_unproven' };
    if (authority.caseId !== caseId) return { ok: false, reason: 'case_unproven' };
    return {
      ok: true,
      authority: {
        caseId: authority.caseId,
        verificationId: authority.verificationId,
        subjectActorId: authority.subjectActorId,
        resourceId: authority.resourceId,
        // The deadline the exact proof was granted under, carried from the activated rows this authority
        // was just decided on: the earliest of the issuer's, the record's and the proof scope's windows.
        proofExpiresAt: authority.challenge.expiresAt,
      },
      serviceCase,
    };
  }

  /**
   * The exact projected authority, proved again on the rows a fresh short transaction locks.
   *
   * A follow-up view is projected in one transaction and answered outside it — the guard's reviews,
   * the model and the guard's publication all run between the projection and the publication — so
   * the rows the view was written for have to be demanded again immediately before anything is
   * decided on it. It is the *same* check every time, on the rows this transaction locks: the
   * receipt's current bound kid, the case the conversation names, this credential's read and send,
   * the case under the store's lock order with automation still owning it, the shared read
   * authority's verification and subject — and it has to be exactly the ones the view carries, not
   * merely a currently valid proof of the same case — and the revision the view was projected under,
   * read under its own fence.
   *
   * The fence is the one slow step of that check, so the clock is sampled once more after it: the
   * receipt's replay, the conversation's retirement, the send and the explicit read of this credential,
   * and the effective deadline the proof was granted under are all judged again at the instant the
   * transaction ends. That deadline is the earlier of the one the view was prepared under and the one
   * the authority re-proved above now carries, because a scope or record window can shorten while the
   * fence is waited for. Waiting for the fence is exactly how a window closes between the two
   * checks of a valid dispatch, and the steps this gates — the model and the appointment read — are
   * taken after this transaction has ended, so nothing they would disclose can run on a window that
   * closed while it was waited for.
   *
   * `null` is the answer that the projected view still stands; anything else is the outcome this
   * attempt stands for, having written nothing. The caller decides in which transaction it is asked,
   * because a stage with writes of its own has to let them roll back rather than answer them.
   */
  private async reproveProjectedFollowUp(
    tx: ConciergeTransactionScope,
    candidate: ConversationWorkCandidate,
    held: PreparedFollowUpTurn,
  ): Promise<ConversationSettled | null> {
    const seam = this.followUp;
    if (seam === null) return settledAs(paused(candidate, 'transcript_unavailable'));
    const locked = await this.lockedBinding(tx, candidate);
    if (locked.kind !== 'locked') return locked;
    const { principal, kid, conversation, receipt, turn } = locked;
    if (turn === null || turn.clientMessageId !== receipt.clientMessageId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }
    // The receipt's current credential and the case the conversation names: another kid or another
    // case is not the row this view was written for.
    if (kid.kidId !== held.kidId || conversation.caseId !== held.caseId) {
      return settledAs(stale(candidate, 'binding_changed'));
    }
    const at = this.now();
    const ended = this.authorityRefusal({ principal, kid, conversation }, receipt, at);
    if (ended !== null) return settledAs(paused(candidate, ended));
    const proved = await this.followUpAuthority(
      tx,
      seam,
      { principal, kid, conversation },
      held.caseId,
      at,
    );
    if (!proved.ok) return settledAs(paused(candidate, proved.reason));
    if (
      proved.authority.subjectActorId !== held.subjectActorId ||
      proved.authority.verificationId !== held.verificationId ||
      // The internal resource reference a status answer's read is scoped by is part of what the view was
      // projected with, so an authority that now names another resource is not this turn's.
      proved.authority.resourceId !== held.resourceId
    ) {
      return settledAs(paused(candidate, 'case_unproven'));
    }
    await tx.guard.settings.fence(candidate.companyId);
    const active = await tx.guard.settings.readActive(candidate.companyId);
    if ((active?.revision ?? 0) !== held.revision) {
      return settledAs(paused(candidate, 'revision_drift'));
    }

    // Acquiring the fence above and reading the revision took time of its own, so the clock is sampled
    // once more at the end of the transaction and every window is judged again at the instant this
    // transaction ends: the receipt's own replay and spend, the conversation's retirement, both halves of
    // this credential — the send through the shared judgement and the read explicitly beside it — and the
    // effective deadline of the exact proof, which the two live scopes say nothing about and which is
    // taken as the earlier of the one the view carries and the one just re-proved. The cutoff is
    // inclusive, and a deadline this process cannot read is not an open window: a proof at or past its
    // deadline is over, and nothing gated on this check may run afterwards.
    const finalAt = this.now();
    const endedFinal = this.authorityRefusal({ principal, kid, conversation }, receipt, finalAt);
    if (endedFinal !== null) return settledAs(paused(candidate, endedFinal));
    if (lockedGrantRefusal(principal, kid, READ_SCOPE, finalAt) !== null) {
      return settledAs(paused(candidate, 'grant_not_live'));
    }
    // Both deadlines are judged, not only the one the view was prepared under: the effective window is
    // the earlier of this view's own and the one the authority re-proved just above now carries, so a
    // scope or record window that shortened since the projection cannot be waited out at the fence while
    // the longer prepared view keeps the turn alive. The earlier of the two is never later than the
    // prepared grant, so a re-proof never expands it either. The exact subject, verification and resource
    // were demanded above already, so a window that moved is judged here as the window it is rather than
    // as another binding.
    const proofDeadline = Math.min(
      held.proofExpiresAt.getTime(),
      proved.authority.proofExpiresAt.getTime(),
    );
    if (!Number.isFinite(proofDeadline) || proofDeadline <= finalAt.getTime()) {
      return settledAs(paused(candidate, 'case_unproven'));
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

/** One candidate's whole answer for a turn that paused having written nothing. */
function pausedOutcome(
  candidate: ConversationWorkCandidate,
  reason: ConversationWorkPause,
): ConversationWorkOutcome {
  return paused(candidate, reason);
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
