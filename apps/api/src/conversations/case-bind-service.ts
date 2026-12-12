/**
 * The first-case bind of one admitted Conversations message.
 *
 * A partner conversation has no case until its first admitted message is bound to one. This
 * operation performs that bind and nothing else: it opens a `conversations_v1` case, records the
 * immutable origin evidence, attaches the message and the guard's attachment decision, and points
 * the conversation at the case — all in one regular transaction, in the order
 * C → case → message → decision → link.
 *
 * What it is handed is a locked receipt context, not a request: an authenticated and already
 * locked `(company, principal, owner, conversation, M)` with the durable message, checkpoint and
 * decision the checked intake committed. Nothing here reads a submission, a session cookie or a
 * body, and nothing it decides is derived from one. Every field it does not get from that context
 * it reads from the rows it holds — the conversation's own private address, the admitted text and
 * the origin — so a caller cannot choose an address, a case, a checkpoint or a booking reference.
 *
 * The context alone is not the evidence. The live receipt it names, the guard's own checkpoint for
 * that tenant, channel and scoped delivery, and the durable inbound message are all read under the
 * conversation lock and have to agree exactly — same message, checkpoint, decision and delivery,
 * same web-chat address, authenticated, and the message's text exactly the sanitized text the
 * checkpoint admitted. A crossed delivery is refused before anything is created, and the case
 * summary is built from the proven checked text rather than from whatever the message row carries.
 *
 * `bind` runs the bind under the conversation's existing session advisory lock, taken outside the
 * transaction through the collection's own port, so a bind never nests an advisory lock and never
 * waits for one while holding a row lock. `bindInTransaction` is the same bind for a caller that
 * already holds that lock and an open transaction.
 */
import {
  isConciergePersistenceError,
  Prisma,
  type ConciergeStore,
  type ConciergeTransactionScope,
  type IntakeConversation,
  type IntakeReceipt,
} from '@teekirol/db';
import { webChatMessageId } from '@teekirol/integrations';
import { CASE_ORIGIN_WRITER_GENERATION, type NewCaseOrigin } from '@teekirol/shared-types';

import { openCaseDocument } from '../concierge/open-case.js';
import { scopedDeliveryRef, type WebContentGate } from '../guardrails/content-gate.js';
import { utcIso } from './outcomes.js';
import type { ConversationSessionLock } from './ports.js';

/** The one workflow a Conversations case opens under, matching the booking it is about. */
export const FIRST_CASE_WORKFLOW = 'update_booking' as const;

/**
 * The receipt context an authenticated worker already holds under its locks.
 *
 * It names the tenant tuple and the delivery, the private address the outer session lock is held
 * on, and the message, checkpoint and decision the checked intake committed for that delivery. It
 * is internal evidence, never a public value: the address and the message id never leave the
 * transaction, and no field here is read from a partner request.
 */
export interface LockedReceiptContext {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The conversation's private address: what the session advisory lock was taken on. */
  readonly address: string;
  /** The durable message id the intake recorded for exactly this delivery. */
  readonly messageId: string;
  /** The sanitized checkpoint committed with that admission. */
  readonly checkpointId: string;
  /** The intake decision that admitted it. */
  readonly decisionId: string;
}

/** Why a context names nothing this operation may bind. Nothing was written. */
export type FirstCaseRefusal =
  | 'conversation_not_found'
  /** The conversation names a case that does not prove this address and a `conversations_v1` origin. */
  | 'existing_case_unproven'
  | 'receipt_not_live'
  /** The receipt and the context disagree about the message, the checkpoint or the decision. */
  | 'receipt_mismatch'
  | 'turn_released'
  | 'message_not_durable'
  /** The durable message is not the exact delivery the checkpoint admitted, or not its exact text. */
  | 'message_mismatch'
  | 'message_conflict';

/** Why a crossed or raced state left this attempt unwritten and retryable. */
export type FirstCaseUnavailable =
  | 'guard_unavailable'
  | 'attachment_refused'
  | 'case_link_conflict'
  /**
   * The admitted inbound could not be stamped into the conversation's transcript index, so the case
   * that would hold it was rolled back with it: an attached case whose first customer turn no page
   * could show is worse than an attempt a later pass retries whole.
   */
  | 'transcript_membership_refused'
  | 'serialization_conflict'
  | 'persistence_unavailable';

/**
 * The typed outcome of one bind.
 *
 * `bound` is the case the conversation now names; `replayed` says the link already existed and
 * this call wrote nothing. The two failures are kept apart because they are different answers to
 * the worker: `refused` is final for this context, `unavailable` may be retried whole.
 */
export type FirstCaseBindOutcome =
  | { readonly kind: 'bound'; readonly caseId: string; readonly replayed: boolean }
  | { readonly kind: 'refused'; readonly reason: FirstCaseRefusal }
  | { readonly kind: 'unavailable'; readonly reason: FirstCaseUnavailable };

export interface ConversationCaseBindOptions {
  readonly store: ConciergeStore;
  /** The guard whose own records prove the message was admitted before the case existed. */
  readonly contentGate: WebContentGate;
  /** The conversation's existing session advisory lock, taken outside the transaction. */
  readonly withChatSession: ConversationSessionLock;
  /** The configured fixture booking this composition serves; never a request field. */
  readonly booking: { readonly bookingId: string };
  /** The placeholder verification window the case record carries before any verification runs. */
  readonly verificationTtlSeconds: number;
  /** The injected server clock: callers never supply an instant. */
  readonly now?: () => Date;
}

export class ConversationCaseBindService {
  private readonly store: ConciergeStore;
  private readonly gate: WebContentGate;
  private readonly sessionLock: ConversationSessionLock;
  private readonly bookingId: string;
  private readonly verificationTtlSeconds: number;
  private readonly now: () => Date;

  constructor(options: ConversationCaseBindOptions) {
    this.store = options.store;
    this.gate = options.contentGate;
    this.sessionLock = options.withChatSession;
    this.bookingId = options.booking.bookingId;
    this.verificationTtlSeconds = options.verificationTtlSeconds;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Bind the first case of this context under the conversation's session lock.
   *
   * The advisory lock is held for the whole transaction and keyed by the private address the
   * context names — the same lock the protected intake takes — so a bind cannot interleave with
   * another write to the same conversation. A caller that already holds that lock and an open
   * transaction calls `bindInTransaction` instead of nesting a second lock.
   */
  async bind(context: LockedReceiptContext): Promise<FirstCaseBindOutcome> {
    try {
      return await this.sessionLock(context.companyId, context.address, () =>
        this.store.transaction(context.companyId, (tx) => this.bindInTransaction(tx, context)),
      );
    } catch (error) {
      return this.settled(error);
    }
  }

  /**
   * The bind itself, inside a transaction and under a session lock the caller already holds.
   *
   * It takes no advisory lock and opens no transaction: the protected session, its current
   * principal and its current key are the caller's to check, and this operation adds only the
   * evidence reads and the first-case writes. A refusal it returns wrote nothing. An outcome that
   * has to roll the caller's transaction back — a refused attach, decision or case link — is
   * thrown as `CaseBindRollback`, which the caller must let escape.
   */
  async bindInTransaction(
    tx: ConciergeTransactionScope,
    context: LockedReceiptContext,
  ): Promise<FirstCaseBindOutcome> {
    // C before the case, and C through its whole tenant tuple: the conversation is the row this
    // bind is proven for, so it is locked before anything is created for it and the address the
    // session lock was taken on has to be the address it still has.
    const conversation = await tx.intake.lockCaseConversation({
      companyId: context.companyId,
      principalId: context.principalId,
      ownerId: context.ownerId,
      conversationId: context.conversationId,
      address: context.address,
    });
    if (conversation === null) return refused('conversation_not_found');

    // The clock is read under the conversation lock this row is held by, so every deadline below
    // is measured against an instant this bind actually holds C for.
    const at = this.now();
    if (conversation.retiredAt !== null || conversation.retireAt.getTime() <= at.getTime()) {
      return refused('conversation_not_found');
    }

    const delivery = {
      companyId: context.companyId,
      principalId: context.principalId,
      conversationId: context.conversationId,
      clientMessageId: context.clientMessageId,
    };

    // The receipt is read under the conversation lock and has to be the live admission the context
    // names: the same message, the same checkpoint and the same decision, for the same scoped
    // delivery, still inside its replay window. There are no model or provider effects here, so
    // this is the whole authority to bind.
    const receipt = await tx.intake.readReceipt(delivery);
    if (receipt === null || !isLive(receipt, at)) return refused('receipt_not_live');
    const messageId = receipt.messageId;
    const acceptedAt = receipt.acceptedAt;
    if (
      messageId === null ||
      acceptedAt === null ||
      receipt.checkpointId !== context.checkpointId ||
      receipt.decisionId !== context.decisionId ||
      messageId !== context.messageId ||
      // The admission names the delivery it was taken for, derived by the writer from the
      // conversation's own private session: a receipt for another session in this tenant is a
      // different delivery, whoever presents it.
      receipt.inboundRef !== scopedDeliveryRef(conversation.sessionId, context.clientMessageId)
    ) {
      return refused('receipt_mismatch');
    }
    // The message id is derived from the conversation's own address and this delivery, so a
    // receipt admitted for another address or another message cannot be attached here.
    if (
      messageId !==
      webChatMessageId({
        companyId: conversation.companyId,
        address: conversation.address,
        clientMessageId: context.clientMessageId,
      })
    ) {
      return refused('receipt_mismatch');
    }

    // The guard's checkpoint for exactly this tenant, channel and scoped delivery is the only
    // record of what was admitted, so it has to be the checkpoint and decision the receipt names
    // and it has to cover this message. Its sanitized text is the sole content this bind builds
    // from.
    const checkpoint = await tx.guard.inbox.find(
      conversation.companyId,
      'web_chat',
      scopedDeliveryRef(conversation.sessionId, context.clientMessageId),
    );
    if (
      checkpoint === null ||
      checkpoint.checkpointId !== context.checkpointId ||
      checkpoint.decisionId !== context.decisionId ||
      checkpoint.messageId !== messageId
    ) {
      return refused('receipt_mismatch');
    }
    const admittedText = checkpoint.fields.text;

    // The durable message has to be exactly the delivery the checkpoint admits: the conversation's
    // own web-chat address as sender, this delivery id, authenticated by the intake, and its text
    // exactly the admitted sanitized text. A message that differs in any of them is another
    // writing of the same id, and it never becomes this case's first message.
    const message = await tx.messages.findById(conversation.companyId, messageId);
    if (message === null || !('delivery' in message)) return refused('message_not_durable');
    if (
      message.delivery.channel !== 'web_chat' ||
      message.delivery.deliveryId !== context.clientMessageId ||
      message.delivery.authenticated !== true ||
      message.from.channel !== 'web_chat' ||
      message.from.address !== conversation.address ||
      message.text !== admittedText
    ) {
      return refused('message_mismatch');
    }

    // A conversation that already names a case is answered from that case, and only once that
    // case's own origin and original customer participant prove it is the case this conversation's
    // address was bound to. Anything else is a crossed state this operation will not adopt: it
    // returns the case it was actually bound to and writes nothing. The receipt, checkpoint and
    // message above are proved first, so a crossed receipt cannot answer with this case's link.
    if (conversation.caseId !== null) {
      const proven = await this.proveExistingCase(tx, conversation);
      return proven
        ? { kind: 'bound', caseId: conversation.caseId, replayed: true }
        : refused('existing_case_unproven');
    }

    // A message already on a case is that case's message, not this one's.
    if (message.caseId !== undefined) return refused('message_conflict');

    // The message still holds the conversation's sole unresolved turn: a released turn means the
    // work is finished, and the first case of this conversation was already decided then.
    const occupied = await tx.intake.readOccupiedTurn(delivery);
    if (occupied === null || occupied.clientMessageId !== context.clientMessageId) {
      return refused('turn_released');
    }

    // The clock is read once more immediately before the first case is written: a bind paused
    // while the guard, the turn and the message were read must not create a case for a
    // conversation that retired or under a receipt whose replay window closed meanwhile. Both are
    // checked before the case row exists, so a late attempt writes nothing.
    const writeAt = this.now();
    if (!isLive(receipt, writeAt)) return refused('receipt_not_live');
    if (conversation.retireAt.getTime() <= writeAt.getTime()) {
      return refused('conversation_not_found');
    }

    // The document is the shape both opening paths share; the origin and its evidence are this
    // path's own, and the participant it returns is the customer the evidence has to name. Its
    // summary is the admitted text, not the message row's, because the checkpoint is what proves
    // what the customer said.
    const opened = openCaseDocument({
      companyId: conversation.companyId,
      now: utcIso(writeAt),
      workflow: FIRST_CASE_WORKFLOW,
      summary: admittedText.slice(0, 200),
      details: { bookingId: this.bookingId },
      channelAddress: { channel: 'web_chat', address: conversation.address },
      verificationTtlSeconds: this.verificationTtlSeconds,
    });

    // The case and its trusted origin commit together, and `cases.insert` writes the origin: this
    // path never records a second one. The evidence is immutable and exact — the customer
    // participant the case was opened for, the delivery that opened it and the decision that
    // admitted that delivery — so the deferred origin check at commit has all three to read.
    const created = await tx.cases.insert(opened.serviceCase, firstCaseOrigin({
      participantId: opened.participantId,
      messageId,
      decisionId: receipt.decisionId,
      observedAt: acceptedAt,
    }));

    // The message joins the case and the guard records that it did, in this same transaction: a
    // refusal leaves the message unattached and the case uncommitted instead of half-linking it.
    if (!(await tx.messages.attachToCase(conversation.companyId, created.caseId, messageId))) {
      throw new CaseBindRollback(refused('message_conflict'));
    }
    const linked = await this.gate.linkCaseWithin(tx.guard, {
      companyId: conversation.companyId,
      caseId: created.caseId,
      messageId,
      intakeDecisionId: receipt.decisionId,
      at: utcIso(writeAt),
      // The delivery is named by the conversation this transaction locked, not by anything the
      // submission asserted: that is what proves an admission is this exact delivery's.
      delivery: {
        sessionId: conversation.sessionId,
        address: conversation.address,
        clientMessageId: context.clientMessageId,
      },
    });
    if (linked.kind === 'unavailable') {
      throw new CaseBindRollback({ kind: 'unavailable', reason: 'guard_unavailable' });
    }
    if (linked.kind !== 'linked') {
      throw new CaseBindRollback({ kind: 'unavailable', reason: 'attachment_refused' });
    }

    // The link is the compare-and-set: it is written once, only onto a conversation that still
    // names no case, still holds this address and is still open. Anything else rolls the case, its
    // origin and the attachments back rather than leaving a case no conversation points at.
    const bound = await tx.intake.bindCase({
      companyId: context.companyId,
      principalId: context.principalId,
      ownerId: context.ownerId,
      conversationId: context.conversationId,
      address: conversation.address,
      caseId: created.caseId,
    });
    if (bound.kind !== 'bound') {
      throw new CaseBindRollback({ kind: 'unavailable', reason: 'case_link_conflict' });
    }

    // The admitted inbound joins the conversation's transcript index in this same commit, as the
    // customer turn the receipt, the guard's checkpoint and the authenticated message above already
    // prove. A stamp that refused would commit a case whose first customer turn no page can ever
    // show, so the whole bind rolls back and this attempt can be retried whole.
    const stamped = await tx.visibility.stamp({
      companyId: conversation.companyId,
      conversationId: context.conversationId,
      caseId: created.caseId,
      messageId,
      role: 'customer',
      provenance: 'receipt_linked_inbound',
    });
    if (stamped.kind === 'refused') {
      throw new CaseBindRollback({ kind: 'unavailable', reason: 'transcript_membership_refused' });
    }
    return { kind: 'bound', caseId: created.caseId, replayed: false };
  }

  /**
   * The answer for a bind that threw.
   *
   * A refused attach or decision throws to roll the whole bind back, so the case, its origin and
   * the message never commit without the link that answers for them; the caller that owns the
   * transaction turns that into the outcome it stood for. Everything else is a race or a
   * persistence failure this attempt can be retried whole for.
   */
  private settled(error: unknown): FirstCaseBindOutcome {
    if (error instanceof CaseBindRollback) return error.outcome;
    if (isRetryableRace(error) || isSerializationConflict(error)) {
      return { kind: 'unavailable', reason: 'serialization_conflict' };
    }
    return { kind: 'unavailable', reason: 'persistence_unavailable' };
  }

  /**
   * Whether the case a conversation already names is provably this conversation's first case.
   *
   * It reads the case's own immutable origin and its original customer participant: the origin has
   * to be a proven `conversations_v1` case with the read-and-handoff ceiling, and the participant
   * the evidence names has to be the web-chat customer at this conversation's private address.
   * A case that fails any of them is not reported as this conversation's binding.
   */
  private async proveExistingCase(
    tx: ConciergeTransactionScope,
    conversation: IntakeConversation,
  ): Promise<boolean> {
    const caseId = conversation.caseId;
    if (caseId === null) return false;
    const origin = await tx.origin.lock(conversation.companyId, caseId);
    if (origin === null) return false;
    if (
      origin.origin !== 'conversations_v1' ||
      origin.classification !== 'proven' ||
      origin.capability !== 'read_and_handoff'
    ) {
      return false;
    }
    const stored = await tx.cases.findById(conversation.companyId, caseId);
    if (stored === null) return false;
    const customers = stored.participants.filter(
      (participant) =>
        participant.role === 'customer' &&
        participant.channelAddress.channel === 'web_chat' &&
        participant.channelAddress.address === conversation.address,
    );
    const customer = customers[0];
    if (customers.length !== 1 || customer === undefined) return false;
    return origin.evidence.some(
      (reference) =>
        reference.kind === 'customer_participant' &&
        reference.reference === customer.participantId,
    );
  }
}

/**
 * The immutable origin of a Conversations case.
 *
 * The evidence is three references to rows this transaction wrote or held: the original customer
 * participant, the admitted delivery and the guard decision that admitted it. The capability is
 * never chosen here — it is derived from `conversations_v1` — and the classification of a new case
 * is always proven.
 */
function firstCaseOrigin(input: {
  readonly participantId: string;
  readonly messageId: string;
  readonly decisionId: string;
  readonly observedAt: Date;
}): NewCaseOrigin {
  const observedAt = utcIso(input.observedAt);
  return {
    origin: 'conversations_v1',
    writerGeneration: CASE_ORIGIN_WRITER_GENERATION,
    evidence: [
      { kind: 'customer_participant', reference: input.participantId, observedAt },
      { kind: 'inbound_delivery', reference: input.messageId, observedAt },
      { kind: 'guard_decision', reference: input.decisionId, observedAt },
    ],
  };
}

/** Whether a receipt is an admitted, unspent admission inside its replay window. */
function isLive(receipt: IntakeReceipt, at: Date): boolean {
  return (
    receipt.state === 'accepted' &&
    receipt.messageId !== null &&
    receipt.acceptedAt !== null &&
    receipt.disposedAt === null &&
    receipt.replayExpiresAt !== null &&
    receipt.replayExpiresAt.getTime() > at.getTime()
  );
}

function refused(reason: FirstCaseRefusal): FirstCaseBindOutcome {
  return { kind: 'refused', reason };
}

/**
 * An outcome that has to roll the whole bind back to be true.
 *
 * It is thrown, not returned, because the rollback is the caller's transaction: a bind that
 * refuses after it has written — and every outcome below that can only be true if the case, its
 * origin, the attachment and the link all disappear together — escapes `bindInTransaction` so a
 * caller that owns the transaction aborts it. `outcome` is what that attempt stands for, and
 * `bind` answers with it directly.
 */
export class CaseBindRollback extends Error {
  readonly outcome: FirstCaseBindOutcome;

  constructor(outcome: FirstCaseBindOutcome) {
    super('the first case bind was rolled back');
    this.name = 'CaseBindRollback';
    this.outcome = outcome;
  }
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

/** A persisted conflict is a race between two writers of this conversation, not a refusal. */
function isSerializationConflict(error: unknown): boolean {
  return isConciergePersistenceError(error) && error.code === 'conflict';
}
