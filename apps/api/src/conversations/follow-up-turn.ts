/**
 * The ordinary verified follow-up turn of one Conversations case.
 *
 * Once a conversation's first case has been opened and proved, every later admitted message of that
 * same conversation is an *ordinary* turn: it is not another challenge, another proof or another
 * case, and nothing about it is prepared, issued or verified. It is answered by the app with one
 * guarded reply on the case the conversation already names.
 *
 * This module is the whole declared surface of that turn — the seam a composition injects and the
 * one stable identity a reply is written under. It ships no model, no publication and no directory:
 *
 *  * **One seam, five facts.** `model` drafts from one proved view, `publication` is the
 *    composition's guarded transcript writer, `projection` is the same current-revision re-check the
 *    attached read uses, `directory` is the trusted directory the case authority is decided against,
 *    `gate` is the composition's content gate for the guard's own case attachment ledger, and
 *    `bookingFacts` is the read-only appointment port that authority scopes.
 *  * **Absent means nothing runs.** Without the seam a follow-up turn pauses with a bounded reason
 *    and writes nothing; no default model, no fallback copy and no placeholder outcome exists here.
 *  * **The model is handed a proved view and nothing else.** `HeldTurnView` is that view for an
 *    ordinary turn too: the channel, the case, the conversation, the admitted inbound, the instant it
 *    was projected and the two fields the guard's own review decided. The follow-up service re-proves
 *    the authority, the read proof and the revision before it publishes, so a slow model cannot
 *    publish under rules that moved while it ran.
 */
import { deterministicUuid } from '@teekirol/integrations';

import type { ResourceDirectoryPort } from '../cases/ports.js';
import type { WebContentGate } from '../guardrails/content-gate.js';
import type { TranscriptPublication } from '../guardrails/transcript-writer.js';
import type { BookingFactPort } from './booking-appointment.js';
import type { HeldReplyModelPort } from './held-reply.js';
import type { TranscriptProjectionPort } from './read-service.js';

/**
 * The injected seam of one ordinary verified follow-up turn, or nothing.
 *
 * Every member is the composition's own real dependency. Nothing here opens a transport, reads a
 * gateway, holds a store of its own or carries a credential.
 */
export interface ConversationFollowUpSeam {
  /** The local-only typed model port: one proved view in, one bounded draft out. */
  readonly model: HeldReplyModelPort;
  /**
   * The composition's guarded transcript publication.
   *
   * The reply's decision commits inside the same transaction as the row, the transcript stamp and the
   * released turn, exactly as the held turn's final reply and the challenge prompt do.
   */
  readonly publication: TranscriptPublication;
  /** The current-revision re-check of one stored message, the same port the attached read uses. */
  readonly projection: TranscriptProjectionPort;
  /** The real trusted directory the shared case read authority is decided against. */
  readonly directory: ResourceDirectoryPort;
  /**
   * The composition's content gate, for its own case attachment ledger.
   *
   * An ordinary turn attaches its inbound to the case that already exists through the same
   * `linkCaseWithin` the first-case bind records its attachment with, so the guard's ledger keeps the
   * admission and the attachment it became in one place.
   */
  readonly gate: WebContentGate;
  /**
   * The read-only appointment port, or null.
   *
   * It is the same port the held turn uses and it is handed only the scope this turn's own case authority
   * proved — this company, this case and the exact internal resource reference that record was scoped to.
   * It has no write, no quote and no second method, so an ordinary turn can read the configured
   * appointment but can never change, price or reserve anything. It is read only for a `booking_status`
   * draft, and only after it, under an authority proved again for that read; absent, no schedule can be
   * confirmed and a status answer says so. Nothing it returns is added to the model's view.
   */
  readonly bookingFacts?: BookingFactPort | null;
}

/**
 * Why a follow-up turn was closed without a reply. It is the definite omission of this path.
 *
 * Both are answers, not outages: the guard made a durable decision and recorded it, the turn's slot
 * is released, and nothing of the refused input or the refused draft becomes customer copy. A draft
 * that was never publishable is *not* one of them — no guard decided it, so that turn pauses and
 * keeps its slot instead of being closed as a refusal nobody made.
 */
export type ConversationFollowUpWithholding =
  /** The stored inbound is no longer allowed under the revision in force: an audited withholding. */
  | 'transcript_withheld'
  /** The guard refused the drafted reply: its own durable decision, recorded under that revision. */
  | 'reply_omitted';

/**
 * The one stable message id of one follow-up turn's reply, so a replay names the same row.
 *
 * It is scoped to exactly this `(C, M)`: another conversation, or another message of this
 * conversation, derives another id and can never overwrite this reply.
 */
export function followUpReplyMessageId(input: {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
}): string {
  return deterministicUuid(
    `teekirol.conversations.follow-up-reply:${input.companyId}:${input.conversationId}:${input.clientMessageId}`,
  );
}
