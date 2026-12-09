import { z } from 'zod';

import type {
  CoordinationRunRepository,
  CoordinationTaskRepository,
} from './coordination.js';
import type { OutreachConsentRepository } from './outreach.js';
import {
  outreachAnswerSchema,
  outreachChannelSchema,
  outreachDirectoryVersionSchema,
  outreachRefSchema,
} from './outreach.js';
import {
  digestSchema,
  explanationSchema,
  operationKeySchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import type { TransactionScope } from './repository.js';
import { contractVersionSchema } from './version.js';

/**
 * The send boundary and everything that crosses it.
 *
 * A delivery intent is written before any provider call, keyed by one stable send key, and
 * the key is reused by every retry and by the lookup that resolves an unknown outcome. The
 * provider's acknowledgement and the merchant's answer are separate records: a receipt
 * proves a message left, never that it was answered. Inbound evidence is deduplicated in
 * the provider account's scope and stays pending against the prewritten intent until the
 * acknowledgement arrives.
 */

export const outreachDeliveryStateSchema = z.enum([
  'prepared',
  'in_flight',
  'accepted',
  'failed',
  'unknown',
  'review',
  'cancelled',
]);

export type OutreachDeliveryState = z.infer<typeof outreachDeliveryStateSchema>;

/** A send intent: the durable record that a message may leave the building. */
export const outreachDeliverySchema = z
  .object({
    contractVersion: contractVersionSchema,
    intentId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    runId: uuidSchema,
    taskId: uuidSchema,
    grantId: uuidSchema,
    proposalId: uuidSchema,
    /** Stable provider key. Unique per company, reused by every attempt and lookup. */
    sendKey: operationKeySchema,
    consentDigest: digestSchema,
    directoryId: outreachRefSchema,
    directoryVersion: outreachDirectoryVersionSchema,
    merchantRef: outreachRefSchema,
    destinationRef: outreachRefSchema,
    channel: outreachChannelSchema,
    questionId: outreachRefSchema,
    questionVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
    /**
     * The provider account the message leaves from and its expected conversation, both
     * written before the call. A reply that authenticates against another account or
     * thread cannot be matched to this intent.
     */
    providerAccountRef: outreachRefSchema,
    threadRef: outreachRefSchema,
    /** Digest of the opaque reply handle; the handle itself is not stored. */
    replyHandleDigest: digestSchema,
    attempt: z.number().int().min(1),
    maxAttempts: z.number().int().min(1).max(5),
    state: outreachDeliveryStateSchema,
    /** Every result write must carry this generation. */
    leaseGeneration: z.number().int().min(0),
    preparedAt: timestampSchema,
    expiresAt: timestampSchema,
    notBefore: timestampSchema.optional(),
    claimedBy: shortTextSchema.optional(),
    claimToken: uuidSchema.optional(),
    claimExpiresAt: timestampSchema.optional(),
    acknowledgedAt: timestampSchema.optional(),
    providerReceiptRef: outreachRefSchema.optional(),
    requiresReconciliation: z.boolean(),
    /**
     * When the send attempt itself last moved this row: the claim, or the result write.
     *
     * It is the send's own timeline, so a receipt sweep never writes it: a lookup that
     * settles nothing must not look like an attempt to send.
     */
    lastAttemptAt: timestampSchema.optional(),
    /**
     * When a receipt sweep last asked the provider about this key, whether or not it learned
     * anything. It exists so a bounded sweep can be fair: the queue reads the least recently
     * reconciled rows first, so a handful of sends nobody can settle cannot occupy the page
     * for ever and hide a newer send that does have an authoritative receipt.
     */
    reconciliationAttemptedAt: timestampSchema.optional(),
  })
  .strict();

export type OutreachDelivery = z.infer<typeof outreachDeliverySchema>;

/** The run, case and grant a delivery must belong to before its reply can be kept. */
export interface HeldDeliveryScope {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly grantId?: string;
}

/**
 * Whether a reply may be kept for this send while the inquiry is held in review.
 *
 * The exception intake takes is for one kind of send only: one that really left, whose outcome
 * nobody has settled yet. Anything else is not a message that can be answered, so it keeps the
 * conservative quarantine.
 *
 * - Did the send ever leave? `leaseGeneration` is the send's own claim count: `prepare` writes
 *   attempt 1 at generation 0, and only a claim moves it. A prepared intent no dispatcher ever
 *   claimed therefore carries no message, whatever its attempt field was prewritten with.
 * - Is its outcome still open? An acknowledgement is a receipt, and `in_flight`, `unknown` and
 *   `review` are the states of a send nobody can account for. A `failed` row is open only while
 *   it still asks for reconciliation and names no provider reference: a refusal the provider
 *   wrote down is an immutable fact, and so is a proved absence, so neither leaves anything for
 *   a reply to answer.
 * - Is it this inquiry's send? The delivery must belong to the run, case and grant the reply was
 *   matched to. A send of another run or another approval is somebody else's message.
 */
export function deliveryMayHoldReply(delivery: OutreachDelivery, scope: HeldDeliveryScope): boolean {
  if (delivery.companyId !== scope.companyId) return false;
  if (delivery.caseId !== scope.caseId) return false;
  if (delivery.runId !== scope.runId) return false;
  if (scope.grantId !== undefined && delivery.grantId !== scope.grantId) return false;
  if (delivery.leaseGeneration < 1) return false;
  if (delivery.state === 'accepted') return delivery.acknowledgedAt !== undefined;
  if (delivery.state === 'in_flight' || delivery.state === 'unknown' || delivery.state === 'review') {
    return true;
  }
  return (
    delivery.state === 'failed' &&
    delivery.requiresReconciliation &&
    delivery.providerReceiptRef === undefined
  );
}

export interface ClaimOutreachDeliveryInput {
  readonly companyId: string;
  readonly intentId: string;
  readonly claimedBy: string;
  readonly claimedAt: string;
  readonly leaseMs: number;
  /** The consent digest the gate approved; the claim only matches this value. */
  readonly consentDigest: string;
}

export type OutreachDeliveryClaim =
  | {
      readonly kind: 'claimed';
      readonly intent: OutreachDelivery;
      readonly claimToken: string;
      readonly claimExpiresAt: string;
    }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_sent'; readonly intent: OutreachDelivery }
  | { readonly kind: 'already_claimed'; readonly intent: OutreachDelivery }
  | { readonly kind: 'requires_reconciliation'; readonly intent: OutreachDelivery }
  | { readonly kind: 'blocked'; readonly reason: OutreachDeliveryBlockReason; readonly detail: string };

export type OutreachDeliveryBlockReason =
  | 'company_mismatch'
  | 'consent_not_active'
  | 'consent_expired'
  | 'consent_revoked'
  | 'digest_mismatch'
  | 'ownership_handoff'
  | 'case_closed'
  | 'deadline_passed'
  | 'attempts_exhausted'
  /**
   * Another delivery for the same case may still have left the building. A cancelled or
   * closed inquiry does not release its unresolved effect, so no new send may start while
   * one is outstanding.
   */
  | 'unresolved_effect'
  /**
   * The provider recorded an immutable refusal for this key: nothing left, nothing will, and
   * the same key may never be sent again. A retry would only replay the refusal.
   */
  | 'rejected_by_provider';

export interface RecordOutreachDeliveryResultInput {
  readonly companyId: string;
  readonly intentId: string;
  readonly claimToken: string;
  readonly leaseGeneration: number;
  readonly state: OutreachDeliveryState;
  readonly recordedAt: string;
  readonly providerReceiptRef?: string;
  readonly requiresReconciliation: boolean;
  /** Next attempt time for a bounded retry; absent when the delivery is finished. */
  readonly nextAttemptAt?: string;
}

export type OutreachDeliveryResultOutcome =
  | { readonly kind: 'recorded'; readonly intent: OutreachDelivery }
  /**
   * The stored row already carries this authoritative result, so this call wrote nothing.
   * It is the same fact as `recorded` — callers may advance the dependent state, because a
   * receipt is a fact about an effect that already happened — but they must not append a
   * second acknowledgement for it.
   */
  | { readonly kind: 'already_recorded'; readonly intent: OutreachDelivery }
  | { readonly kind: 'fenced'; readonly intent: OutreachDelivery | null };

/**
 * The compare-and-set the reconciliation path uses, independent of any send claim.
 *
 * The intent is named together with the case and the run it belongs to, so a settlement
 * cannot be written against a row that has since been bound elsewhere. `accepted` records a
 * receipt and must carry the provider receipt it is asserting — a receipt is an identity, and
 * a settlement that names none would claim a fact it cannot point at.
 *
 * `failed` has two meanings, told apart by whether a receipt is named, and both are settled
 * facts rather than open questions:
 *
 * - with `providerReceiptRef`, the provider recorded an immutable refusal for this key. The
 *   row keeps the refusal's identity, nothing is left for reconciliation, and the key is never
 *   sent again;
 * - without one, the provider proved it never received the send (a transport whose absence is
 *   final), and the bounded retry is due at `nextAttemptAt` when there is one left.
 */
export interface ReconcileOutreachDeliveryInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly intentId: string;
  /** The generation the lookup was performed against. */
  readonly expectedLeaseGeneration: number;
  /**
   * The settled state. `accepted` records a receipt; `failed` records a send that provably
   * did not leave — a refusal the provider wrote down, or an absence it proved — which
   * settles the case's effect instead of holding it open; `review` records an outcome that
   * still needs a person and keeps the effect outstanding.
   */
  readonly state: Extract<OutreachDeliveryState, 'accepted' | 'failed' | 'review'>;
  /**
   * When this reconciliation observed the fact, read after the lookup answered.
   *
   * It is the reconciliation's own time, and it is the only time a reconciliation writes: a
   * recovered receipt is recorded when it was learned, never when the send was attempted. The
   * send's `lastAttemptAt` is its own timeline — the claim and the result write move it — and a
   * lookup that settles a send days later must not look like an attempt to send it again. A
   * provider's own time (`acceptedAt`, `rejectedAt`) is a separate fact and is never read as
   * this one.
   */
  readonly recordedAt: string;
  /**
   * The receipt the provider named. Required, and non-empty, for an `accepted` result, and the
   * identity of a refusal for a `failed` one.
   */
  readonly providerReceiptRef?: string;
  /** The not-before time of a bounded retry, for a send proved not to have left. */
  readonly nextAttemptAt?: string;
  readonly reason?: string;
}

/**
 * Delivery storage.
 *
 * `prepare` is unique on (companyId, runId) and on (companyId, sendKey): one run has one
 * logical send and one key. `claim` is the only write that may turn an intent into a
 * message: it matches a prepared intent, or a failed intent whose bounded retry is due,
 * and never one that may already be in flight. It requires the grant to be active, the
 * case to be automated and unowned, the run to be live and the deadline to be ahead, and
 * it re-reads ownership and consent inside the same conditional statement. The caller
 * locks the case row first, so dispatch, cancellation and handoff serialize on one order.
 * `recordResult` is fenced by the claim token, the generation and a lease that has not
 * expired. `reconcile` is a separate fenced compare-and-set for a send whose outcome was
 * looked up by its original key: it needs no fresh consent and no active automation flag,
 * because the effect it describes has already happened, or provably did not. It settles an
 * eligible `unknown`, `review` or `in_flight` row that is not acknowledged yet, for the case,
 * run and generation the lookup was made against, and it treats a repeat of the *identical*
 * authoritative receipt as already recorded rather than as a second result. Receipt identity
 * is exact: a stored row with no receipt reference is not a wildcard that matches a new one,
 * so only the same reference settles twice and a different one for the same send is fenced.
 * A send the provider proves it never received settles as `failed`; that row no longer asks
 * for reconciliation, so it stops holding the case open. A refusal the provider wrote down is
 * the same kind of settled fact: `failed` with the refusal's own receipt reference, recorded
 * once, never rewritten and never retried.
 */
export interface OutreachDeliveryRepository {
  prepare(intent: OutreachDelivery): Promise<OutreachDelivery>;
  findById(companyId: string, intentId: string): Promise<OutreachDelivery | null>;
  findBySendKey(companyId: string, sendKey: string): Promise<OutreachDelivery | null>;
  findForRun(companyId: string, runId: string): Promise<OutreachDelivery | null>;
  /** Match an inbound reply handle to the intent waiting for it. */
  findByReplyHandleDigest(companyId: string, replyHandleDigest: string): Promise<OutreachDelivery | null>;
  claim(input: ClaimOutreachDeliveryInput): Promise<OutreachDeliveryClaim>;
  recordResult(input: RecordOutreachDeliveryResultInput): Promise<OutreachDeliveryResultOutcome>;
  /** Record a looked-up outcome for a send that already left; fenced by generation only. */
  reconcile(input: ReconcileOutreachDeliveryInput): Promise<OutreachDeliveryResultOutcome>;
  /**
   * Mark an unacknowledged send for manual review after the bounded attempts are spent.
   *
   * It is an unconditional write, so the caller decides eligibility: a sweep takes the case
   * lock and re-reads the row, and marks review only while the generation it read is still
   * current, still unacknowledged and still asking for reconciliation. A dispatch, a
   * cancellation or an incoming receipt that moved the row in the meantime answers for it.
   */
  markReview(input: {
    readonly companyId: string;
    readonly intentId: string;
    readonly recordedAt: string;
    readonly reason: string;
  }): Promise<OutreachDelivery>;
  /**
   * Intents a restart must look up: unknown, in review, in flight with an expired lease, and
   * a failed row that still asks for reconciliation.
   *
   * A known failure — a definitive provider refusal or a send the provider proved absent — asks
   * for no reconciliation and is excluded: looking it up again would turn a recorded fact into
   * an unknown review. Its bounded retry, when the provider proved the message did not leave and
   * policy allows one, is due work for the claim, not a lookup.
   *
   * The page is bounded and fair. Rows are read by when this sweep — or any sweep before it —
   * last asked about them, falling back to the send's own attempt time and then to when the
   * intent was prepared, with the intent id breaking every tie. A persistent unknown that no
   * lookup can settle therefore moves behind the rows that were asked about later instead of
   * holding the head of the queue, and a row whose stamp keeps losing its fence is ordered by
   * the age of the send it belongs to rather than in front of everything. The ordering is total
   * and deterministic, so two sweeps reading the same rows take them in the same order.
   */
  listUnresolved(companyId: string, now: string, limit?: number): Promise<readonly OutreachDelivery[]>;
  /**
   * Stamp the moment a sweep asked the provider about one key, before it asks.
   *
   * It is the sweep's own cursor, fenced by the page it was read under. The row must still be
   * this company's intent, still unacknowledged, still unresolved (so a settlement or a
   * cancellation that landed in the meantime answers for the send), still at the generation the
   * sweep read, and still holding the cursor that page saw. `expectedReconciliationAttemptedAt`
   * is that cursor, and leaving it out says the page read *no* cursor: the row must therefore
   * still hold none. Two pages of never-tried rows read before either stamped therefore take
   * each row once between them, however their clocks differ, and a page processed late cannot
   * drag a row another sweep already rotated back to the front of the queue.
   *
   * It writes nothing else — not the send's attempt time, not the state, not the not-before time
   * — so stamping can never turn a scheduling hint into a provider fact. A stamp that loses its
   * fence costs one sweep cycle and nothing else: the caller must honour the answer and leave
   * this key to whoever moved it, and a sweep that dies after stamping leaves a row that is still
   * outstanding and is looked at again after the rest of the page.
   */
  markReconciliationAttempt(input: {
    readonly companyId: string;
    readonly intentId: string;
    readonly expectedLeaseGeneration: number;
    /** The cursor the page was read with; absent only when that row held no cursor at all. */
    readonly expectedReconciliationAttemptedAt?: string;
    readonly attemptedAt: string;
  }): Promise<boolean>;
  /**
   * Every delivery of one case whose effect is not demonstrably accounted for, across all of
   * its runs — the live run, a closed run, and a superseded inquiry.
   *
   * A row is outstanding while it is `unknown`, `review` or `in_flight`, or while it still
   * asks for reconciliation, and it has no acknowledgement. Such a row may already have
   * delivered a message, so cancelling the run or closing the case does not release it, and a
   * fresh inquiry on the same case may not start beside it. Settled (`accepted`) receipts and
   * demonstrably absent sends (`failed` with nothing to reconcile) are excluded: the caller
   * can tell them apart from the returned rows' state, and this read never reports a
   * prepared-but-never-sent intent as an effect.
   *
   * The read is company- and case-scoped, and the caller runs it while holding the case lock
   * so it serialises with a dispatch or a cancellation of the same case.
   */
  listOutstandingForCase(companyId: string, caseId: string): Promise<readonly OutreachDelivery[]>;
  /**
   * Accepted receipts whose contact step was never closed, for the split-lease repair.
   *
   * A receipt and a step completion are two fenced writes with two separate leases, so a
   * receipt can commit while the step completion is fenced. The step is then stranded over a
   * send that demonstrably left — and a step whose attempts are spent is not due work at all,
   * so no dispatch would ever notice it. This read names those rows so a sweep can close the
   * step from the receipt, before it claims another task or calls the transport.
   *
   * Only a receipt that is acknowledged and accepted, on a live or non-final run that has
   * published nothing, whose declared contact step is not completed, is returned. The
   * eligibility is applied before the page is cut, so a backlog of stranded rows cannot hide
   * newer work behind it.
   */
  listStrandedContacts(companyId: string, limit?: number): Promise<readonly OutreachDelivery[]>;
}

export const outreachInboxStateSchema = z.enum(['recorded', 'attached', 'quarantined']);

export type OutreachInboxState = z.infer<typeof outreachInboxStateSchema>;

/**
 * One provider event, deduplicated in the provider account's scope.
 *
 * The row is written before the evidence is joined, so a callback that arrives twice
 * cannot create a second answer, and a crash between intake and the join is recoverable
 * from the recorded event.
 */
export const outreachInboxEventSchema = z
  .object({
    contractVersion: contractVersionSchema,
    companyId: uuidSchema,
    /** The configured provider account/mailbox the callback authenticated against. */
    providerAccountRef: outreachRefSchema,
    eventId: outreachRefSchema,
    receivedAt: timestampSchema,
    /** Digest of the provider payload bytes; the payload itself is never stored. */
    payloadDigest: digestSchema,
    replyHandleDigest: digestSchema,
    merchantPrincipalRef: outreachRefSchema,
    threadRef: outreachRefSchema,
    state: outreachInboxStateSchema,
    recordedAt: timestampSchema,
    intentId: uuidSchema.optional(),
    evidenceId: uuidSchema.optional(),
  })
  .strict();

export type OutreachInboxEvent = z.infer<typeof outreachInboxEventSchema>;

export type OutreachInboxOutcome =
  | { readonly kind: 'recorded'; readonly event: OutreachInboxEvent }
  | { readonly kind: 'duplicate'; readonly event: OutreachInboxEvent };

export const outreachEvidenceStateSchema = z.enum([
  'pending_acknowledgement',
  'accepted',
  'conflicting',
  'unsupported',
  'quarantined',
  'expired',
]);

export type OutreachEvidenceState = z.infer<typeof outreachEvidenceStateSchema>;

/** Provenance for an answer. Every field is an opaque reference or a version. */
export const outreachEvidenceSourceSchema = z
  .object({
    kind: z.literal('merchant_email'),
    providerAccountRef: outreachRefSchema,
    providerEventId: outreachRefSchema,
    directoryId: outreachRefSchema,
    directoryVersion: outreachDirectoryVersionSchema,
    merchantRef: outreachRefSchema,
    merchantDisplayName: shortTextSchema,
    /** The sandbox-authenticated merchant identity bound to the directory entry. */
    merchantPrincipalRef: outreachRefSchema,
    replyHandleDigest: digestSchema,
    threadRef: outreachRefSchema,
  })
  .strict();

export type OutreachEvidenceSource = z.infer<typeof outreachEvidenceSourceSchema>;

/**
 * Normalized evidence: one of the three allowed answers, attributed to one directory
 * merchant, with the provenance needed to report it. The message text is never kept.
 *
 * `state` is `pending_acknowledgement` when the reply beat the send receipt; it becomes
 * `accepted` only when the delivery acknowledgement is reconciled.
 */
export const outreachEvidenceSchema = z
  .object({
    contractVersion: contractVersionSchema,
    evidenceId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    runId: uuidSchema,
    taskId: uuidSchema,
    intentId: uuidSchema,
    answer: outreachAnswerSchema,
    source: outreachEvidenceSourceSchema,
    /** Dedupe key within the company and provider account. */
    dedupeKey: outreachRefSchema,
    receivedAt: timestampSchema,
    recordedAt: timestampSchema,
    expiresAt: timestampSchema,
    state: outreachEvidenceStateSchema,
  })
  .strict();

export type OutreachEvidence = z.infer<typeof outreachEvidenceSchema>;

export interface RecordOutreachEvidenceInput {
  readonly companyId: string;
  readonly evidence: Omit<OutreachEvidence, 'contractVersion'>;
  /**
   * Internal opt-in for one intake, decided by the caller under the case lock.
   *
   * A run held in review has stopped work, so a reply for it is quarantined by default. The one
   * exception is a review whose durable cause is a send outcome nobody has settled yet: that
   * answer is the reply the inquiry is waiting for, and quarantining it would leave an operator's
   * receipt-then-resume with no answer at all. The caller sets this only after reading the run's
   * own review cause from the audit trail and finding it strictly send-only.
   *
   * It asserts nothing else. The store decides the disposition itself, from the rows it re-reads
   * under the run's own lock: the row is kept only while the run is still in review, the answer
   * names that run's own case and nothing has been published for it, and the send is the one this
   * run was dispatched for — its own run, case and grant, at a generation the claim moved, and
   * in a state `deliveryMayHoldReply` reads as a message nobody has settled. A refusal the
   * provider wrote down, a proved absence and a prepared intent that never left the building all
   * keep the quarantine. Leaving the flag out preserves the conservative default.
   */
  readonly allowRunInReview?: boolean;
}

export type RecordOutreachEvidenceOutcome =
  | { readonly kind: 'recorded'; readonly evidence: OutreachEvidence }
  | { readonly kind: 'duplicate'; readonly evidence: OutreachEvidence }
  | { readonly kind: 'conflict'; readonly evidence: OutreachEvidence };

/**
 * Evidence storage, including the inbox event that carries it.
 *
 * `recordInboxEvent` deduplicates on (companyId, providerAccountRef, eventId) and returns
 * the stored row on a repeat. A repeat that carries different parameters — another raw
 * payload digest, reply handle, principal, thread, received instant, or an explicitly
 * different send intent — is a conflict rather than a duplicate, so an altered event cannot
 * ride on an earlier event's dedupe record. A repeat that names no send intent asserts no
 * binding: the row may have been linked to its intent after the event was recorded, so an
 * unchanged redelivery of the original callback is still a duplicate. `recordEvidence`
 * deduplicates on (companyId, dedupeKey), where the key is a digest of the provider
 * account and event id, and decides `pending_acknowledgement` from the delivery's current
 * state inside the same transaction, so the reply cannot be lost between the two writes.
 * A reply for a run that is not live is quarantined, because such a run has stopped work; the
 * narrow exception is `allowRunInReview`, and the store decides the rest of that disposition
 * itself. `purgeExpired` is the retention boundary: evidence past its expiry is deleted in a
 * bounded batch, while the publication keeps the attributed answer and its provenance.
 */
export interface OutreachEvidenceRepository {
  recordInboxEvent(input: {
    readonly companyId: string;
    readonly event: Omit<OutreachInboxEvent, 'contractVersion'>;
  }): Promise<OutreachInboxOutcome>;
  /** Attach the recorded event to the intent and evidence it resolved to. */
  linkInboxEvent(input: {
    readonly companyId: string;
    readonly providerAccountRef: string;
    readonly eventId: string;
    readonly intentId: string;
    /** Absent when the event was quarantined before any evidence was recorded. */
    readonly evidenceId?: string;
    readonly state: OutreachInboxState;
  }): Promise<void>;
  recordEvidence(input: RecordOutreachEvidenceInput): Promise<RecordOutreachEvidenceOutcome>;
  findById(companyId: string, evidenceId: string): Promise<OutreachEvidence | null>;
  listForRun(companyId: string, runId: string): Promise<readonly OutreachEvidence[]>;
  /** Accept evidence held pending a delivery acknowledgement; exactly once. */
  acceptPending(input: {
    readonly companyId: string;
    readonly evidenceId: string;
    readonly acceptedAt: string;
  }): Promise<OutreachEvidence | null>;
  /** Record a review outcome for evidence that conflicts or cannot be interpreted. */
  markState(input: {
    readonly companyId: string;
    readonly evidenceId: string;
    readonly state: Extract<OutreachEvidenceState, 'conflicting' | 'unsupported' | 'quarantined' | 'expired'>;
    readonly recordedAt: string;
  }): Promise<OutreachEvidence | null>;
  /** Evidence held pending an acknowledgement, for the reconciliation sweep. */
  listPending(companyId: string, limit?: number): Promise<readonly OutreachEvidence[]>;
  /**
   * The evidence held pending an acknowledgement for one send intent.
   *
   * The receipt that releases it names one intent, so the read is scoped to that intent
   * rather than to a page of the tenant's pending rows: another case's backlog cannot delay
   * this answer's acceptance.
   */
  listPendingForIntent(companyId: string, intentId: string, limit?: number): Promise<readonly OutreachEvidence[]>;
  /**
   * True when an `attached` inbox event exists for one send intent.
   *
   * The inbox row outlives the evidence it produced: purging the evidence clears the
   * reference and keeps the event, so this read still answers that an authenticated,
   * correlated, timely reply arrived after the evidence behind it is gone. An `attached`
   * event is a supported answer that passed every correlation and window check at intake; a
   * `quarantined` or only `recorded` event is not an answer. It is an existence read on
   * (company, intent, state), so it never pages a tenant's quarantined events to decide.
   */
  hasAttachedEvent(companyId: string, intentId: string): Promise<boolean>;
  /** Evidence whose retention window passed, for the purge sweep. */
  listExpired(companyId: string, now: string, limit?: number): Promise<readonly OutreachEvidence[]>;
  /** Delete the evidence past its retention window, in one bounded batch. */
  purgeExpired(input: { readonly companyId: string; readonly now: string; readonly limit?: number }): Promise<number>;
}

export const outreachPublicationOutcomeSchema = z.enum(['answered', 'inconclusive', 'needs_review', 'cancelled']);

export type OutreachPublicationOutcome = z.infer<typeof outreachPublicationOutcomeSchema>;

/**
 * The single customer-facing result of a run.
 *
 * Written once, keyed by (companyId, runId) and by a stable result id, so a retried join
 * projects the same update instead of publishing a second one. `attribution` names the
 * merchant and the directory release the answer came from.
 *
 * `answeredAt` is when the merchant's answer was received. It is written with the
 * publication so the answer keeps its time after the evidence that produced it is purged,
 * and it is absent for every outcome that carries no answer — and for a publication recorded
 * before this field existed, which is why it is optional rather than required on an answered
 * result.
 */
export const outreachPublicationSchema = z
  .object({
    contractVersion: contractVersionSchema,
    publicationId: uuidSchema,
    resultId: outreachRefSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    runId: uuidSchema,
    outcome: outreachPublicationOutcomeSchema,
    answer: outreachAnswerSchema.optional(),
    attribution: z
      .object({
        merchantRef: outreachRefSchema,
        directoryVersion: outreachDirectoryVersionSchema,
        displayName: shortTextSchema,
      })
      .strict()
      .optional(),
    evidenceId: uuidSchema.optional(),
    /** When the merchant's answer was received; only an answered result can carry it. */
    answeredAt: timestampSchema.optional(),
    reason: explanationSchema.optional(),
    publishedAt: timestampSchema,
  })
  .strict();

export type OutreachPublication = z.infer<typeof outreachPublicationSchema>;

export type PublicationOutcome =
  | { readonly kind: 'published'; readonly publication: OutreachPublication }
  | { readonly kind: 'already_published'; readonly publication: OutreachPublication };

/**
 * Publication storage. `publish` is the once-only write: a repeat for the same run and
 * result returns the stored publication, and a different payload under the same id is a
 * conflict, so the customer never receives two answers.
 */
export interface OutreachPublicationRepository {
  publish(publication: OutreachPublication): Promise<PublicationOutcome>;
  findForRun(companyId: string, runId: string): Promise<OutreachPublication | null>;
}

/** The append-only coordination audit trail. */
export const coordinationAuditKindSchema = z.enum([
  'run_proposed',
  'consent_granted',
  'consent_declined',
  'consent_revoked',
  'run_created',
  'task_claimed',
  'send_intent_prepared',
  'send_dispatched',
  'send_acknowledged',
  'send_failed',
  'send_unknown',
  'evidence_recorded',
  'evidence_pending_acknowledgement',
  'evidence_conflicting',
  'evidence_unsupported',
  'publication_recorded',
  'run_inconclusive',
  'operator_review_opened',
  'operator_review_released',
  'run_expired',
]);

export type CoordinationAuditKind = z.infer<typeof coordinationAuditKindSchema>;

/**
 * Why the coordinator put a run into operator review, as a fixed code.
 *
 * The code is written into the `operator_review_opened` audit row's detail. The audit trail is
 * append-only and is never purged, so the cause stays readable after retention deletes the
 * evidence and after the send row that caused it has been settled. That is what makes it a
 * durable basis for a later decision: an explicit operator resume reads it instead of guessing
 * from whatever happens to be left in the case.
 */
export const coordinationReviewCauses = {
  /** A send whose outcome nobody knows yet: a receipt may still settle it. */
  sendUnsettled: 'send_unsettled',
  /** A send that was never acknowledged before the deadline: the same question as above. */
  sendUnacknowledged: 'send_unacknowledged',
  /** The provider refused the send, so nothing left and nothing may be retried under the key. */
  sendRefused: 'send_refused',
  /** The provider proved the message never left and the bounded attempts are spent. */
  sendAbsent: 'send_absent',
  /** Two authenticated answers contradicted each other. Only a person can choose. */
  evidenceConflict: 'evidence_conflict',
  /** An authenticated reply was outside the allowed vocabulary. Nobody has read it yet. */
  unsupportedReply: 'unsupported_reply',
  /** A reply that failed correlation, ownership or window checks. It is not an answer. */
  replyQuarantined: 'reply_quarantined',
} as const;

export type CoordinationReviewCause =
  (typeof coordinationReviewCauses)[keyof typeof coordinationReviewCauses];

/**
 * The review causes an operator may clear by resuming, once their facts are settled.
 *
 * They are the causes whose only open question is a send's effect *that happened*:
 * `send_unsettled` and `send_unacknowledged` become resumable when the receipt sweep or a scoped
 * reconciliation accounted for the send, because the inquiry then has a delivery to wait on.
 *
 * `send_refused` and `send_absent` are deliberately absent. The provider settled those sends the
 * other way — nothing left the building — so re-opening the inquiry would wait for a reply to a
 * message that was never sent, or present a key the provider already refused. The record is
 * settled; what such a case needs is a person's decision, and it can be handed back without
 * resuming the inquiry. An evidence conflict, an unread reply and a quarantined reply are not on
 * this list either: a receipt cannot answer them, so a delivery alone must not release them.
 */
export const RESUME_REVIEW_CAUSES: readonly CoordinationReviewCause[] = [
  coordinationReviewCauses.sendUnsettled,
  coordinationReviewCauses.sendUnacknowledged,
];

/**
 * The review sentences the coordinator wrote before causes were recorded, and what they prove.
 *
 * The audit trail written before `coordinationReviewCauses` existed carries only its sentence.
 * The send-only sentences are mapped here, because each of them names a send's effect and
 * nothing else; every other sentence stays unmapped, so a legacy review whose record does not say
 * why it opened keeps holding the case. Nothing is inferred from case state: an unknown or
 * unreadable reason is a null, and a null refuses.
 */
const LEGACY_REVIEW_REASONS: Readonly<Record<string, CoordinationReviewCause>> = {
  'the send needs review': coordinationReviewCauses.sendUnsettled,
  'the send outcome is unknown': coordinationReviewCauses.sendUnsettled,
  'a previous send outcome is unknown': coordinationReviewCauses.sendUnsettled,
  'the send outcome could not be resolved': coordinationReviewCauses.sendUnsettled,
  'an unacknowledged send needs review': coordinationReviewCauses.sendUnacknowledged,
};

/**
 * The cause a legacy review record proves, or null when it proves nothing.
 *
 * It is the narrow reading a resume needs: the audit row outlives the evidence and the send, so
 * a review opened by the previous schema can still be released when its own sentence says a send
 * outcome was the only question — and stays held when the sentence says anything else.
 */
export function reviewCauseFromLegacyReason(reason: string): CoordinationReviewCause | null {
  return LEGACY_REVIEW_REASONS[reason] ?? null;
}

/**
 * One append-only audit event. It carries the identifiers an operator needs to
 * reconstruct who permitted a disclosure and whether it happened — never message text,
 * contact details or a reply handle.
 */
export const coordinationAuditEventSchema = z
  .object({
    contractVersion: contractVersionSchema,
    eventId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    runId: uuidSchema.optional(),
    taskId: uuidSchema.optional(),
    occurredAt: timestampSchema,
    kind: coordinationAuditKindSchema,
    actorId: uuidSchema.optional(),
    actorKind: z.enum(['customer', 'operator', 'service']),
    /** The grant or digest in force when the transition happened. */
    consentDigest: digestSchema.optional(),
    /** The provider key an attempt used, so an effect can be looked up later. */
    sendKey: operationKeySchema.optional(),
    reason: explanationSchema,
    detail: z.record(z.string().max(500)).optional(),
  })
  .strict();

export type CoordinationAuditEvent = z.infer<typeof coordinationAuditEventSchema>;

/** Append-only: there is no update and no delete. */
export interface CoordinationAuditRepository {
  append(event: CoordinationAuditEvent): Promise<void>;
  listForRun(companyId: string, runId: string): Promise<CoordinationAuditEvent[]>;
}

/**
 * The case facts the outreach gate re-reads at dispatch.
 *
 * This is a summary, not the case aggregate: the coordinator needs ownership, the
 * current verification and whether a handoff owns the case, and nothing else.
 */
export interface CoordinationCaseGateState {
  readonly companyId: string;
  readonly caseId: string;
  readonly status: string;
  readonly ownerKind: 'automation' | 'operator';
  /**
   * The operator who owns the case right now, when one is recorded.
   *
   * Read with the row so a resume can check that the operator asking is still the owner it was
   * decided for: ownership is a case fact that can change while the external releases are being
   * resolved, and it is re-read under the lock before anything moves.
   */
  readonly ownerId?: string;
  /** The case's optimistic ownership token, re-read with the owner for the same reason. */
  readonly claimVersion?: number;
  readonly automationPaused: boolean;
  readonly verificationId: string;
  readonly verificationStatus: string;
  readonly verificationExpiresAt: string;
  /** True when a handoff is accepted or in progress for this case. */
  readonly handoffOwnsCase: boolean;
}

export interface CoordinationCaseRepository {
  /** Read the gate summary, company-scoped. `null` when the case does not exist. */
  gateState(companyId: string, caseId: string): Promise<CoordinationCaseGateState | null>;
  /**
   * Take the case row's write lock and read the same summary.
   *
   * Every coordination write that races ownership, cancellation, dispatch or publication
   * takes this lock first and then touches the run, the intent and the task, in that order.
   * One order is what keeps a release, a callback and a send from deadlocking each other.
   */
  lock(companyId: string, caseId: string): Promise<CoordinationCaseGateState | null>;
}

/** Everything inside one coordination transaction, company-scoped. */
export interface CoordinationScope extends TransactionScope {
  readonly coordination: {
    readonly cases: CoordinationCaseRepository;
    readonly runs: CoordinationRunRepository;
    readonly tasks: CoordinationTaskRepository;
    readonly consents: OutreachConsentRepository;
    readonly deliveries: OutreachDeliveryRepository;
    readonly evidence: OutreachEvidenceRepository;
    readonly publications: OutreachPublicationRepository;
    readonly audit: CoordinationAuditRepository;
  };
}

/** The store the coordinator runs against. */
export interface CoordinationStore {
  transaction<T>(companyId: string, work: (scope: CoordinationScope) => Promise<T>): Promise<T>;
}
