import type {
  ConciergeStore,
  ConciergeTransactionScope,
  HandleRetentionCandidate,
  HandleRetentionCursor,
  IntakeConversation,
  IntakeReceipt,
  ReplayRetentionCandidate,
  ReplayRetentionCursor,
  RetirementCandidate,
  RetirementCursor,
  SpendExpiredAdmissionResult,
} from '@teekirol/db';
import { deterministicUuid } from '@teekirol/integrations';

import type { ConversationSessionLock } from './ports.js';
import { withholdTerminalIntent } from './terminal-withholding.js';

/**
 * The bounded maintenance pass that makes Conversations retention physical.
 *
 * The durable side of retention is two deadlines the admission already recorded: the 24-hour
 * recovery window of one accepted message id, and the 30-day retirement of the conversation it
 * belongs to. This service is the caller that walks them, and it owns exactly four things:
 *
 * 1. A tenant-scoped, indexed candidate page per deadline. Neither page is read under a row lock and
 *    neither is decided by reading it, so the pass never waits for a conversation while holding one.
 * 2. One session lock per candidate — `withChatSession(company, the conversation's own private
 *    address)`, the same existing advisory lock the admission, the retry, the drain and the proof
 *    paths take — acquired *outside* every row transaction. Two processes, two passes or a pass and
 *    an ordinary send therefore serialize on the conversation and never on each other's rows.
 * 3. One short transaction under that lock, in which the instant is sampled again, the conversation,
 *    its exact receipt and the challenge of that `(C, M)` are re-read, and the transition is decided
 *    on those rows. Everything the repository's disposal and retirement write is compare-and-set
 *    against the row the page carried, so a page that waited cannot dispose of a row another writer
 *    moved. No transaction is held open across the wait.
 * 4. A bounded, content-free summary: counts only, no identifier, no text, no address, no deadline.
 *
 * At the 24-hour cutoff one admission is disposed of: the challenge it may still hold is retired
 * through the shared terminal withholding — the intent terminated at its exact stage and generation,
 * one opaque withdrawal in the audit, the held link and a still-waiting record of an `active`
 * challenge retired, and the occupied turn of exactly that message released — and then the
 * repository spends the receipt, clears the witness material and the eligible kid, and deletes only
 * that admission's own checkpoint and the replay fingerprints its own decision originated. Immutable
 * facts survive: the receipt's identity and admission order, its decision, its disposition, the
 * case's origin, the proof scope and its verdicts, and the guard's required audit.
 *
 * Nothing here contacts a provider, records a verdict, renews a challenge, publishes a reply, grants
 * a continuation or reinstates access. Work the app still owes its own history is not touched:
 * a counted slot the provider may still answer and an outstanding matched completion are left to the
 * existing deadline and repair passes, and the disposal defers itself (writing nothing at all) until
 * they have settled — the repair and the pending-slot expiry keep progressing after a retirement
 * because neither is read through a live conversation. A row that cannot be progressed now is still
 * read by a later pass, and the keyset position the pass carries from tick to tick means neither the
 * page nor the tick it belongs to can starve the rows behind it.
 *
 * At the 30-day cutoff one conversation is retired: one column, once, on the row the page read. That
 * stamp is what makes every work scan, every completion scan and every continuation scan stop
 * treating the conversation as work, and every authorized read and retry answer by the ordinary
 * ownership rules, so no cursor, alias or routing row is rewritten to achieve it. Retirement never
 * deletes a conversation, a receipt, a decision, a negative tombstone, an alias or a case origin.
 *
 * The 30-day deadline is also the earlier of the two deadlines that close one admission. A
 * conversation can reach it less than 24 hours after a recent accepted message, and the receipt of
 * that message then has a recovery deadline of its own still ahead. The stamp is not allowed to be
 * the whole answer: the disposal half judges every admission due at whichever deadline came first,
 * so the exact turn and the recoverable payload of such an admission are closed in this same pass —
 * before the stamp, since the disposal half runs first — instead of being left for a 24-hour clock no
 * later page could read behind a retired conversation. The receipt's stored deadline is never
 * rewritten to achieve that, and a receipt an earlier stamp did leave behind is still read and
 * disposed of by a later pass.
 */
export interface ConversationRetentionSummary {
  /** Expired-replay candidates this pass read from the tenant-scoped page(s). */
  readonly scannedReplay: number;
  /** Admissions whose receipt was spent and whose own recoverable rows were deleted. */
  readonly spent: number;
  /** Of those, how many had the exact occupied turn of that message released. */
  readonly released: number;
  /** Of those, how many ended a challenge with its opaque withholding. */
  readonly withheld: number;
  /** Admissions left entirely as they stand because proof work is still owed. */
  readonly deferred: number;
  /** Candidates another pass had already disposed of, or that are no longer this pass's work. */
  readonly replayed: number;
  /** Candidates whose rows did not stand as the page read them: nothing was written. */
  readonly paused: number;
  /** Conversations this pass read from the retirement page(s). */
  readonly scannedRetirements: number;
  /** Conversations whose 30-day retirement this pass stamped. */
  readonly retired: number;
  /** Conversations another pass had already retired: nothing was written. */
  readonly retirementsReplayed: number;
  /** Retirement candidates whose rows did not stand as the page read them. */
  readonly retirementsPaused: number;
  /** Previous-version protected payloads this pass read from the tenant-scoped cleanup page. */
  readonly scannedHandles: number;
  /**
   * Activated, terminal, spent protected payloads this pass physically removed.
   *
   * Both halves of the pass are counted here: the disposal that ends a challenge and spends its receipt
   * removes that admission's own payload in the same commit, and the cleanup page removes the payloads
   * an earlier binary left behind.
   */
  readonly handlesDisposed: number;
  /** Candidate payloads left in place because proof work is still owed, or the rows do not qualify. */
  readonly handlesRetained: number;
  /** Candidate payloads another pass had already removed: nothing was written. */
  readonly handlesReplayed: number;
  /** Cleanup candidates whose rows did not stand as the page read them: nothing was written. */
  readonly handlesPaused: number;
}

export interface ConversationRetentionServiceOptions {
  /** The composition's own store: the pages and the exact transitions run in its transactions. */
  readonly store: ConciergeStore;
  /** The existing advisory lock of one conversation, keyed by company and private address. */
  readonly withChatSession: ConversationSessionLock;
  /** The company this composition serves; part of every candidate's tenant tuple. */
  readonly companyId: string;
  /** The configured endpoint this composition serves; part of every candidate's principal. */
  readonly endpoint: string;
  /** At most this many candidates per page, clamped to the repository's own bound. */
  readonly scanLimit?: number;
  /** At most this many pages per deadline in one pass, so a pass always ends. */
  readonly passes?: number;
  /** The composition's injected clock: no deadline is judged against a caller's instant. */
  readonly now?: () => Date;
}

const DEFAULT_SCAN_LIMIT = 32;
const MAX_SCAN_LIMIT = 128;
const DEFAULT_PASSES = 4;
const MAX_PASSES = 16;

/** What one replay candidate settled. Only `spent` changed a row. */
type ReplayDecision =
  | {
      readonly kind: 'spent';
      readonly released: boolean;
      readonly withheld: boolean;
      /** Whether that admission's own protected payload was removed in the same commit. */
      readonly handleDisposed: boolean;
    }
  /** Still owed proof work, or already disposed of: nothing was written. */
  | { readonly kind: 'deferred' }
  /** Another pass disposed of it, or the rows are no longer this pass's work. */
  | { readonly kind: 'replayed' }
  /** The rows did not stand as the page read them: the transaction wrote nothing. */
  | { readonly kind: 'paused' };

/** What one retirement candidate settled. Only `retired` changed a row. */
type RetirementDecision = 'retired' | 'replayed' | 'paused';

/** What one cleanup candidate settled. Only `disposed` changed a row. */
type HandleDecision = 'disposed' | 'retained' | 'replayed' | 'paused';

/**
 * The pass, its bounds and its own in-flight/stop fences.
 *
 * `tick()` is the maintenance cadence's own entry and a direct caller's: one pass at most per
 * process at a time, and none after `stop`. Cross-process exclusion is not this class's — it is the
 * session lock each candidate is acted on under.
 */
export class ConversationRetentionService {
  private readonly store: ConciergeStore;
  private readonly sessionLock: ConversationSessionLock;
  private readonly companyId: string;
  private readonly endpoint: string;
  private readonly scanLimit: number;
  private readonly passes: number;
  private readonly now: () => Date;
  private inFlight: Promise<ConversationRetentionSummary> | null = null;
  private stopped = false;
  /**
   * Where the last tick's bounded walk of each deadline stopped, or null to start at its head again.
   *
   * A page is bounded and a tick is bounded, so a candidate the pass cannot progress — one still
   * waiting on proof work, one whose rows moved under it — would otherwise be re-read as the head of
   * every tick and the rows behind it would never be reached at all. Carrying the keyset position
   * across ticks turns a per-tick cap into a rotating window over the whole backlog: a tick resumes
   * after the last row the previous tick read, and once a walk reaches the end of its backlog the
   * position is dropped, so the next tick begins at the head again and nothing is starved for good.
   * The position is a row, never a count: a restart re-reads, it never skips.
   */
  private replayCursor: ReplayRetentionCursor | null = null;
  private retirementCursor: RetirementCursor | null = null;
  /**
   * The same cross-tick keyset position for the payload cleanup, keyed by the instant the receipt was
   * spent — the only order a previous-version payload can be walked in, because the recovery window a
   * spent receipt was admitted under is not the window the pass is due on any more.
   */
  private handleCursor: HandleRetentionCursor | null = null;

  constructor(options: ConversationRetentionServiceOptions) {
    if (typeof options.companyId !== 'string' || options.companyId.length === 0) {
      throw new TypeError('the retention pass needs the company it serves');
    }
    if (typeof options.endpoint !== 'string' || options.endpoint.length === 0) {
      throw new TypeError('the retention pass needs the endpoint it serves');
    }
    this.store = options.store;
    this.sessionLock = options.withChatSession;
    this.companyId = options.companyId;
    this.endpoint = options.endpoint;
    this.scanLimit = bounded(options.scanLimit, DEFAULT_SCAN_LIMIT, MAX_SCAN_LIMIT, 'scan limit');
    this.passes = bounded(options.passes, DEFAULT_PASSES, MAX_PASSES, 'passes');
    this.now = options.now ?? (() => new Date());
  }

  /** One bounded pass over both deadlines. A tick after `stop` claims nothing and answers null. */
  async tick(): Promise<ConversationRetentionSummary | null> {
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
   * Walk both deadlines to their bounds, then report the whole pass as counts.
   *
   * The two halves are independent: a failure in one leaves the other's committed work standing, and
   * every candidate is retried by a later pass because the rows it acts on are the rows it reads.
   */
  private async drain(): Promise<ConversationRetentionSummary> {
    const replay = await this.drainReplay();
    const handles = await this.drainHandles();
    const retirement = await this.drainRetirement();
    return {
      scannedReplay: replay.scanned,
      spent: replay.spent,
      released: replay.released,
      withheld: replay.withheld,
      deferred: replay.deferred,
      replayed: replay.replayed,
      paused: replay.paused,
      scannedRetirements: retirement.scanned,
      retired: retirement.retired,
      retirementsReplayed: retirement.replayed,
      retirementsPaused: retirement.paused,
      scannedHandles: handles.scanned,
      handlesDisposed: replay.handlesDisposed + handles.disposed,
      handlesRetained: handles.retained,
      handlesReplayed: handles.replayed,
      handlesPaused: handles.paused,
    };
  }

  /** The 24-hour half: bounded pages of due admissions, each disposed of under its own lock. */
  private async drainReplay(): Promise<{
    scanned: number;
    spent: number;
    released: number;
    withheld: number;
    deferred: number;
    replayed: number;
    paused: number;
    handlesDisposed: number;
  }> {
    let scanned = 0;
    let spent = 0;
    let released = 0;
    let withheld = 0;
    let deferred = 0;
    let replayed = 0;
    let paused = 0;
    let handlesDisposed = 0;
    // The tick resumes where the previous one stopped, so a page of candidates that cannot be
    // progressed now is not read as the same head forever.
    let cursor = this.replayCursor ?? undefined;

    for (let pass = 0; pass < this.passes; pass += 1) {
      // The page is read in its own short transaction, under no lock at all, and released before
      // the first session lock is asked for: a pass that is only looking holds nothing.
      const at = this.now();
      const page = await this.store.transaction(this.companyId, (tx) =>
        tx.intake.readReplayRetentionCandidates({
          companyId: this.companyId,
          endpoint: this.endpoint,
          at,
          limit: this.scanLimit,
          ...(cursor === undefined ? {} : { after: cursor }),
        }),
      );
      scanned += page.length;
      if (page.length === 0) {
        // The walk reached the end of this deadline's backlog: the next tick starts at the head.
        this.replayCursor = null;
        break;
      }

      for (const candidate of page) {
        // A pass never dies on one candidate: a race, a seam failure or an error is one more paused
        // row, which the next pass reads as it then stands.
        const decided = await this.dispose(candidate).catch((): ReplayDecision => ({ kind: 'paused' }));
        switch (decided.kind) {
          case 'spent':
            spent += 1;
            if (decided.released) released += 1;
            if (decided.withheld) withheld += 1;
            if (decided.handleDisposed) handlesDisposed += 1;
            break;
          case 'deferred':
            deferred += 1;
            break;
          case 'replayed':
            replayed += 1;
            break;
          case 'paused':
            paused += 1;
            break;
        }
      }

      const last = page[page.length - 1] as ReplayRetentionCandidate;
      cursor = {
        replayExpiresAt: last.replayExpiresAt,
        conversationId: last.conversationId,
        clientMessageId: last.clientMessageId,
      };
      // The position is kept as soon as the page has been walked, so a tick that ends at its own cap —
      // or a later page that throws — does not send the next tick back to the rows already read.
      this.replayCursor = cursor;
      if (page.length < this.scanLimit) {
        // A short page is the end of the backlog: the next tick wraps to the head.
        this.replayCursor = null;
        break;
      }
    }

    return { scanned, spent, released, withheld, deferred, replayed, paused, handlesDisposed };
  }

  /** The 30-day half: bounded pages of due conversations, each retired under its own lock. */
  private async drainRetirement(): Promise<{
    scanned: number;
    retired: number;
    replayed: number;
    paused: number;
  }> {
    let scanned = 0;
    let retired = 0;
    let replayed = 0;
    let paused = 0;
    // The same cross-tick keyset position the replay walk keeps, for the same reason.
    let cursor = this.retirementCursor ?? undefined;

    for (let pass = 0; pass < this.passes; pass += 1) {
      const at = this.now();
      const page = await this.store.transaction(this.companyId, (tx) =>
        tx.intake.readRetirementCandidates({
          companyId: this.companyId,
          endpoint: this.endpoint,
          at,
          limit: this.scanLimit,
          ...(cursor === undefined ? {} : { after: cursor }),
        }),
      );
      scanned += page.length;
      if (page.length === 0) {
        this.retirementCursor = null;
        break;
      }

      for (const candidate of page) {
        const decided = await this.retire(candidate).catch((): RetirementDecision => 'paused');
        if (decided === 'retired') retired += 1;
        else if (decided === 'replayed') replayed += 1;
        else paused += 1;
      }

      const last = page[page.length - 1] as RetirementCandidate;
      cursor = { retireAt: last.retireAt, conversationId: last.conversationId };
      this.retirementCursor = cursor;
      if (page.length < this.scanLimit) {
        this.retirementCursor = null;
        break;
      }
    }

    return { scanned, retired, replayed, paused };
  }

  /**
   * Dispose of one expired admission under its conversation's own session lock.
   *
   * The lock is taken through the collection's existing session port, outside any protected
   * transaction and once: nothing is nested, and no row lock is held while waiting for it.
   */
  private dispose(candidate: ReplayRetentionCandidate): Promise<ReplayDecision> {
    return this.sessionLock(candidate.companyId, candidate.address, () =>
      this.store.transaction(candidate.companyId, (tx) => this.disposeInTransaction(tx, candidate)),
    );
  }

  /**
   * The one short transaction of a disposal, decided on the rows as they now stand.
   *
   * The order is deliberate and is the reason this is not one repository call:
   *
   * 1. The conversation is locked through its whole tenant tuple, address included, and the instant
   *    is sampled only after that lock, so no deadline here is judged against a clock this
   *    transaction read before it waited.
   * 2. The receipt is read as it now stands. A message id that never committed, one already spent by
   *    another pass and one whose stored deadline is not the page's are all answered without writing
   *    anything.
   * 3. Work the app still owes its history is read through the proof store's own probe. A counted
   *    slot the provider may answer or an outstanding matched completion defers the whole disposal:
   *    the challenge, its link, its record, the slot, the receipt, the checkpoint and the
   *    fingerprints are all left exactly as they stand for the deadline and repair passes that own
   *    them.
   * 4. The challenge of exactly this `(C, M)` is ended first, through the shared terminal
   *    withholding, and the held continuation of that exact `(C, M, H)` is retired in the same
   *    commit. They have to be: the held link of an `active` challenge is only clearable while the
   *    receipt is still accepted, the slot foreign key pins the occupying admission until it is
   *    spent, and a continuation left `queued` here would be work the continuation scan can never
   *    read again once the receipt is spent — the scan only offers a queued continuation of an
   *    accepted admission in a live conversation. The completion it belongs to keeps its verified
   *    verdict and its own terminal state; only the effect that could not run is retired. A pre-case
   *    admission owns no challenge and no continuation, so nothing is ended for it.
   * 5. The repository disposes of the admission itself — slot, receipt, checkpoint, fingerprints —
   *    and its own compare-and-set re-checks the row this transaction already holds. A crossed state
   *    is thrown rather than committed, so a retirement can never stand without its disposal.
   * 6. Last, and only after the spent state is written, the challenge's own protected payload is
   *    removed by the store's guarded statement. It is judged at the instant the receipt recorded, so
   *    the removal can never precede the disposal it belongs to, and the rows that make the challenge
   *    the history it is — the intent, its identities, the receipt's decision and the audit — are not
   *    touched at all.
   */
  private async disposeInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ReplayRetentionCandidate,
  ): Promise<ReplayDecision> {
    const scope = {
      companyId: candidate.companyId,
      principalId: candidate.principalId,
      ownerId: candidate.ownerId,
      conversationId: candidate.conversationId,
      address: candidate.address,
    };
    const conversation = await tx.intake.lockCaseConversation(scope);
    if (conversation === null) return { kind: 'replayed' };

    const at = this.now();
    const delivery = {
      companyId: candidate.companyId,
      principalId: candidate.principalId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
    };
    const receipt = await tx.intake.readReceipt(delivery);
    if (receipt === null) return { kind: 'replayed' };
    if (receipt.state === 'negative') return { kind: 'replayed' };
    if (receipt.state === 'spent') return { kind: 'replayed' };
    if (
      receipt.replayExpiresAt === null ||
      receipt.replayExpiresAt.getTime() !== candidate.replayExpiresAt.getTime()
    ) {
      return { kind: 'replayed' };
    }
    // Two deadlines close this admission and the earlier one decides, exactly as the repository's own
    // spend judges it: the recovery window the receipt was admitted under, and the retirement deadline
    // of the conversation locked above. A conversation retired within 24 hours of a recent admission is
    // closed at its retirement, and one retired by an earlier pass leaves the admission it abandoned
    // here — the receipt's stored deadline is never rewritten to achieve either.
    if (receipt.replayExpiresAt.getTime() > at.getTime() && !closedByRetirement(conversation, at)) {
      return { kind: 'replayed' };
    }

    // Still owed proof work is discontinued by the pass that owns it, never cut off here.
    if (
      await tx.proof.hasOutstandingWork({
        companyId: candidate.companyId,
        conversationId: candidate.conversationId,
        clientMessageId: candidate.clientMessageId,
      })
    ) {
      return { kind: 'deferred' };
    }

    const withheld = await this.endChallengeInTransaction(tx, conversation, candidate, at);
    const spent = await tx.intake.spendExpiredAdmission({
      ...scope,
      clientMessageId: candidate.clientMessageId,
      expectedReplayExpiresAt: candidate.replayExpiresAt,
    });
    if (spent.kind !== 'spent') {
      // The receipt was read and judged above under this same lock, so a refusal here is a row that
      // moved underneath it: the challenge retirement must not commit without the disposal.
      throw crossedDisposal(spent.kind, candidate);
    }
    // The protected routing payload goes last, in this same commit and after the spent state: the
    // challenge has ended, the receipt has lost its payload, witness and retry binding, and the row the
    // payload hangs off is the one this transaction already holds.
    const handleDisposed = await this.disposeHandleInTransaction(
      tx,
      candidate,
      spent.receipt,
      withheld.intentId,
      at,
    );
    return {
      kind: 'spent',
      released: spent.releasedTurn || withheld.releasedTurn,
      withheld: withheld.withheld,
      handleDisposed,
    };
  }

  /**
   * Remove the protected payload of the challenge this transaction just ended, after its receipt was
   * spent.
   *
   * Nothing else is deleted and nothing is invented: the store's own guarded statement names the exact
   * `(company, intent, conversation, message)` and matches only a payload whose intent is terminal after
   * activation, whose conversation and current case are the ones that intent names, whose case keeps the
   * proven origin this product binds, whose original receipt is `spent` no earlier than the earlier of
   * the receipt's own immutable deadline and the conversation's retirement deadline, whose terminal
   * instant precedes that spend and whose challenge owes neither proof work nor a queued continuation —
   * the conditions this transaction has already established, restated as the predicate the migration
   * enforces. It is judged at the receipt's own recorded spent instant, or at the instant this pass
   * sampled when that is later, so the statement can never claim an instant earlier than the disposal it
   * belongs to.
   *
   * A payload the statement does not remove is not an error: it is answered `retained` (the row is not
   * this call's, so no proof window is prolonged and no routing is restored) and the cleanup page reads
   * it again on a later pass. The intent, its identities, its terminal stage and the receipt's identity
   * and decision are the history that survives; only the secret-bearing payload is gone.
   */
  private async disposeHandleInTransaction(
    tx: ConciergeTransactionScope,
    candidate: ReplayRetentionCandidate,
    receipt: IntakeReceipt,
    intentId: string | null,
    at: Date,
  ): Promise<boolean> {
    if (intentId === null) return false;
    const spentAt = receipt.disposedAt;
    const judgedAt = spentAt !== null && spentAt.getTime() > at.getTime() ? spentAt : at;
    const disposed = await tx.issuance.disposeHandle({
      companyId: candidate.companyId,
      intentId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      at: judgedAt,
    });
    return disposed.kind === 'disposed';
  }

  /**
   * End the challenge of exactly this admission, if it has one, and report what ended.
   *
   * A conversation that never bound its first case has no intent to retire — the work processor
   * prepares one only after the bind — so this is a no-op for a pre-case admission and for a turn
   * whose issuance was never prepared. An intent still in `prepared` or `contacting` is retired
   * without a link or record to clear, and one that is `active` is retired with its held link, a
   * still-waiting verification record and the exact occupied turn, all by the same shared rule the
   * typed proof settlement uses. An intent another pass already terminated writes nothing.
   */
  private async endChallengeInTransaction(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
    candidate: ReplayRetentionCandidate,
    at: Date,
  ): Promise<{ releasedTurn: boolean; withheld: boolean; intentId: string | null }> {
    const caseId = conversation.caseId;
    if (caseId === null) return { releasedTurn: false, withheld: false, intentId: null };

    // The case anchor, its immutable origin and the exact intent of this `(C, M)`, in the order
    // every case-scoped writer takes them. Nothing is re-pointed: an intent this transaction did not
    // read is an intent this transaction does not end.
    const target = await tx.issuance.lockTarget({
      companyId: candidate.companyId,
      conversationId: candidate.conversationId,
      clientMessageId: candidate.clientMessageId,
      caseId,
    });
    const intent = target.intent;
    if (intent === null) return { releasedTurn: false, withheld: false, intentId: null };
    if (intent.companyId !== candidate.companyId || intent.conversationId !== candidate.conversationId) {
      return { releasedTurn: false, withheld: false, intentId: null };
    }

    const ended = await withholdTerminalIntent(tx, {
      intent,
      eventId: retentionWithheldEventId({
        companyId: candidate.companyId,
        verificationId: intent.verificationId,
        conversationId: candidate.conversationId,
        clientMessageId: candidate.clientMessageId,
      }),
      at,
    });
    // The exact intent this transaction ended is carried back so the payload of that same row — and no
    // other — is the one the disposal removes after the spend.
    return { releasedTurn: ended.releasedTurn, withheld: !ended.alreadyTerminal, intentId: intent.intentId };
  }

  /**
   * The payload half: bounded pages of previous-version protected payloads, each removed under its own
   * session lock.
   *
   * A binary that ended a challenge and spent its admission without removing the payload left exactly
   * this row behind, and no scan of accepted receipts can ever read it again: the receipt is already
   * `spent`, so the disposal half of this pass will never offer the admission a second time. The
   * cleanup is therefore its own bounded walk over the relation that still holds the payload, ordered
   * by the immutable instant each receipt was spent — the due evidence the spend itself recorded.
   *
   * Every row is only a candidate. The transaction that acts on it takes the conversation's own session
   * lock, locks the conversation, its case anchor and its exact intent in the order every case-scoped
   * writer takes them, re-reads the receipt, compares the spent instant the page carried, and only then
   * asks the store's guarded statement to remove the payload. A row that moved, a conversation that
   * lost its case, an intent another writer replaced and a payload the statement refuses are each
   * answered without writing anything, and the keyset position moves past every row the page carried,
   * so a row that cannot be progressed now can never starve the rows behind it. A repeated or
   * restarted pass removes nothing twice: the second read finds no payload and counts it as replayed.
   */
  private async drainHandles(): Promise<{
    scanned: number;
    disposed: number;
    retained: number;
    replayed: number;
    paused: number;
  }> {
    let scanned = 0;
    let disposed = 0;
    let retained = 0;
    let replayed = 0;
    let paused = 0;
    let cursor = this.handleCursor ?? undefined;

    for (let pass = 0; pass < this.passes; pass += 1) {
      const at = this.now();
      const page = await this.store.transaction(this.companyId, (tx) =>
        tx.issuance.readHandleRetentionCandidates({
          companyId: this.companyId,
          endpoint: this.endpoint,
          at,
          limit: this.scanLimit,
          ...(cursor === undefined ? {} : { after: cursor }),
        }),
      );
      scanned += page.length;
      if (page.length === 0) {
        this.handleCursor = null;
        break;
      }

      for (const candidate of page) {
        // A cleanup never dies on one candidate: a race, a seam failure or an error is one more paused
        // row, which a later pass reads as it then stands.
        const decided = await this.cleanupHandle(candidate).catch((): HandleDecision => 'paused');
        switch (decided) {
          case 'disposed':
            disposed += 1;
            break;
          case 'retained':
            retained += 1;
            break;
          case 'replayed':
            replayed += 1;
            break;
          case 'paused':
            paused += 1;
            break;
        }
      }

      const last = page[page.length - 1] as HandleRetentionCandidate;
      cursor = {
        spentAt: last.spentAt,
        conversationId: last.conversationId,
        clientMessageId: last.clientMessageId,
      };
      this.handleCursor = cursor;
      if (page.length < this.scanLimit) {
        this.handleCursor = null;
        break;
      }
    }

    return { scanned, disposed, retained, replayed, paused };
  }

  /**
   * Remove one already-due payload under its conversation's own session lock.
   *
   * The lock is the same one the admission, the send and the disposal half take, and it is taken
   * outside every row transaction. Inside, the instant is sampled after the lock and the rows are
   * re-read: the conversation through its whole tenant tuple and private address, the case anchor and
   * origin in the case-scoped writer's order, the exact intent of this `(C, M)`, and the receipt the
   * page's spent instant came from. A payload is only ever removed for the intent this transaction
   * itself read, and only while that intent has already ended terminally — a live challenge of a spent
   * admission is left as it stands, because ending a challenge is the disposal half's decision and never
   * this cleanup's.
   */
  private cleanupHandle(candidate: HandleRetentionCandidate): Promise<HandleDecision> {
    return this.sessionLock(candidate.companyId, candidate.address, () =>
      this.store.transaction(candidate.companyId, async (tx) => {
        const conversation = await tx.intake.lockCaseConversation({
          companyId: candidate.companyId,
          principalId: candidate.principalId,
          ownerId: candidate.ownerId,
          conversationId: candidate.conversationId,
          address: candidate.address,
        });
        if (conversation === null) return 'replayed';
        const caseId = conversation.caseId;
        if (caseId === null) return 'replayed';

        const target = await tx.issuance.lockTarget({
          companyId: candidate.companyId,
          conversationId: candidate.conversationId,
          clientMessageId: candidate.clientMessageId,
          caseId,
        });
        const intent = target.intent;
        if (intent === null || intent.intentId !== candidate.intentId) return 'replayed';

        const at = this.now();
        const receipt = await tx.intake.readReceipt({
          companyId: candidate.companyId,
          principalId: candidate.principalId,
          conversationId: candidate.conversationId,
          clientMessageId: candidate.clientMessageId,
        });
        if (receipt === null || receipt.state !== 'spent') return 'replayed';
        if (receipt.disposedAt === null) return 'replayed';
        // The row this pass judged due is the row it read: a different spent instant is a row that
        // moved, and an instant still ahead of this transaction's own clock is not due yet.
        if (receipt.disposedAt.getTime() !== candidate.spentAt.getTime()) return 'replayed';
        if (receipt.disposedAt.getTime() > at.getTime()) return 'replayed';

        const disposed = await tx.issuance.disposeHandle({
          companyId: candidate.companyId,
          intentId: intent.intentId,
          conversationId: candidate.conversationId,
          clientMessageId: candidate.clientMessageId,
          at,
        });
        switch (disposed.kind) {
          case 'disposed':
            return 'disposed';
          case 'retained':
            return 'retained';
          case 'absent':
            return 'replayed';
        }
      }),
    );
  }

  /** Retire one due conversation under its own session lock, stamping one column once. */
  private retire(candidate: RetirementCandidate): Promise<RetirementDecision> {
    return this.sessionLock(candidate.companyId, candidate.address, () =>
      this.store.transaction(candidate.companyId, async (tx) => {
        const retired = await tx.intake.retireConversation({
          companyId: candidate.companyId,
          principalId: candidate.principalId,
          ownerId: candidate.ownerId,
          conversationId: candidate.conversationId,
          address: candidate.address,
          expectedRetireAt: candidate.retireAt,
        });
        switch (retired.kind) {
          case 'retired':
            return 'retired';
          case 'already_retired':
            return 'replayed';
          case 'conversation_not_found':
            return 'replayed';
          case 'not_due':
            return 'paused';
        }
      }),
    );
  }
}

/**
 * The one deterministic event id of retention's withdrawal of an unanswerable challenge.
 *
 * It is derived from the exact `(C, M, V)` the withdrawal ended, so every process derives the same
 * id and a repeated pass finds the event that stands instead of writing a second withdrawal. The
 * domain is retention's own, so it can never collide with the withdrawal a settled submission or a
 * held reply records.
 */
export function retentionWithheldEventId(input: {
  readonly companyId: string;
  readonly verificationId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}): string {
  return deterministicUuid(
    `teekirol.conversations.retention-withheld:${input.companyId}:${input.verificationId}:${input.conversationId}:${input.clientMessageId}`,
  );
}

/**
 * Whether the conversation's own 30-day retirement has closed this admission.
 *
 * It is the second of the two deadlines that end one admission, and the earlier of the two is what
 * decides: a conversation retired, or due to be retired, at this instant closes the recovery window
 * its receipt is still inside — and a conversation an earlier pass already retired closes the
 * admission that pass left behind. Neither read writes anything.
 */
function closedByRetirement(conversation: IntakeConversation, at: Date): boolean {
  return conversation.retiredAt !== null || conversation.retireAt.getTime() <= at.getTime();
}

/** A bounded whole number, refused rather than clamped when it is not one. */
function bounded(
  value: number | undefined,
  fallback: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`the retention ${label} must be an integer between 1 and ${max}`);
  }
  return value;
}

/**
 * A disposal the repository refused after this pass had judged it disposable.
 *
 * It is thrown, not returned, because the transaction has already ended a challenge for that
 * admission: committing that retirement without the disposal it belongs to would leave a receipt
 * holding recoverable material no pass would read again for the same deadline.
 */
function crossedDisposal(reason: SpendExpiredAdmissionResult['kind'], candidate: ReplayRetentionCandidate): Error {
  const error = new Error(`the retention disposal of one admission was refused: ${reason}`);
  error.name = 'RetentionDisposalCrossed';
  // The candidate's own identity travels with the error for a log, never for an answer: no text, no
  // address and no deadline is quoted by it.
  (error as Error & { conversationId?: string }).conversationId = candidate.conversationId;
  return error;
}
