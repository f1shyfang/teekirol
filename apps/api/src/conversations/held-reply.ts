/**
 * The held-turn reply seam: one safe model view, one explicitly injected typed port.
 *
 * A held turn is the admitted inbound of a completed verification. The app owes it one final reply, and
 * that reply is drafted by a model. This module is the whole surface between the two: the exact fields a
 * model may see and the typed port a composition injects. It ships **no model**: there is no default, no
 * placeholder and no canned copy here, so a composition that has not been given a real model drafts
 * nothing and its continuations stay queued.
 *
 * Four deliberate choices:
 *
 *  * **The view is the allowlist.** `HeldTurnView` is a closed record of primitives: the channel this
 *    composition serves, the fact identities the envelope of a turn needs (conversation, case and the
 *    held message), the instant the view was projected, the *admitted* text of the held message as it
 *    was re-checked under the revision in force, and the case's public request summary as its own,
 *    separately re-checked projection. There is no place to put a raw case, a proposal, an operation, a
 *    handoff, a checkpoint, a credential, a claim or an internal action identity, so none can be passed
 *    by accident.
 *  * **Every field in the view is already decided.** Neither the held text nor the request summary is a
 *    stored string copied across: each is materialized by its own current-revision guard review, under
 *    its own stable field key, and an omitted or withheld field is `null` rather than carried raw. One
 *    field being allowed says nothing about its sibling, so neither may be passed unchecked.
 *  * **The draft is a body, not a decision.** A model returns text and one of four kinds: a `reply` to
 *    the request, a `clarification` of it, a `declined_change` when the request is a booking change this
 *    channel cannot make, or the discrete `request_handoff` outcome when the customer asked for a person.
 *    None of them names a claim, a proposal, a confirmation, an operation or an action outcome: the
 *    message built from a publishable draft always carries one fixed `next_step` claim, so no model
 *    output can assert that a booking changed or that an adviser was asked for. The guard still decides
 *    the text at publication, and a refusal is the caller's omission, never a rewritten claim.
 *  * **Nothing here decides authority.** The port is handed a view the caller has already proved, and
 *    returns a draft. The caller re-proves authority and the revision before publication, so a slow model
 *    cannot publish under an authority that lapsed while it ran.
 *
 * A model served by a real provider, or by the existing local assistant, can be injected through this
 * same port once its allowlisted request contract can be satisfied from exactly these fields; nothing in
 * this module would change, because the port takes the view and returns a draft and holds no transport,
 * no gateway and no credential of its own. `assistant-held-reply-model.ts` is that adapter for the
 * local assistant: it names the private company scope it signs as its own argument, so the view stays
 * exactly these fields and never carries a tenant.
 */
import { CONTRACT_VERSION, type OutboundMessage } from '@teekirol/shared-types';
import { deterministicUuid } from '@teekirol/integrations';

/** The one channel this composition serves: the channel the held turn was admitted on. */
export const HELD_REPLY_CHANNEL = 'web_chat' as const;

/** The largest request summary a view may carry, in UTF-16 units: the shared explanation bound. */
export const HELD_TURN_MAX_SUMMARY_UNITS = 500;

/**
 * The largest reply body this seam will publish, in UTF-16 units.
 *
 * It is the shared explanation bound because the body *is* the reply's next-step summary: a longer body
 * could not be described by the one claim this module is allowed to make, so it is refused as a draft
 * instead of being stored with a claim that does not match it.
 */
export const HELD_REPLY_MAX_UNITS = HELD_TURN_MAX_SUMMARY_UNITS;

/**
 * The exact facts one held turn may be projected as.
 *
 * Every field is projected by the caller from rows it has already proved, and every field is required or
 * explicitly null. `requestSummary` is the case's public request summary *as its own guard review kept
 * it*, under its own stable field key, and it is null when the case carries none or that review withheld
 * it: an absent or withheld optional field is omitted rather than substituted or truncated.
 */
export interface HeldTurnView {
  readonly channel: typeof HELD_REPLY_CHANNEL;
  readonly caseId: string;
  readonly conversationId: string;
  /** The held inbound this reply answers: the admitted message of this `(C, M)`. */
  readonly messageId: string;
  /** When this view was projected, from the reading transaction's own clock. */
  readonly requestedAt: string;
  /**
   * The admitted text of the held message, as the revision in force re-checked it.
   *
   * It is bounded by the admitted body bound on the way in: the projection that produced it decided it
   * under the shared content limits, so this seam neither re-bounds nor truncates it.
   */
  readonly text: string;
  /**
   * The case's public request summary as its own guard review decided it, or null when there is none.
   *
   * It is never the stored string: the caller materializes it under a stable field key that names this
   * case, apart from the held text's own key, so a summary one review never saw cannot ride along behind
   * text another review allowed.
   */
  readonly requestSummary: string | null;
}

/**
 * The kinds of draft a held turn may carry, as the one closed list this seam, the wire schema and the
 * local adapter all read.
 *
 * `reply` is the answer to the request the held turn made, `clarification` is the real answer when the
 * view carries no usable request, `declined_change` declines a booking change this channel cannot make,
 * and `request_handoff` records that the customer asked for a person. None of them names a claim, a
 * proposal, a confirmation or an operation, so a draft cannot assert that anything was changed, looked
 * up or transferred.
 *
 * `request_handoff` is a *typed outcome*, not a publication: its text is refused by `heldReplyText`, so a
 * draft of that kind never becomes a message. The caller writes the request itself, in the transaction that
 * publishes its own fixed sentence about the queue item, and the model's words are no part of that copy.
 */
export const HELD_REPLY_DRAFT_KINDS = [
  'reply',
  'clarification',
  'declined_change',
  'request_handoff',
] as const;

/** One kind of draft: a member of the closed list above and nothing else. */
export type HeldReplyDraftKind = (typeof HELD_REPLY_DRAFT_KINDS)[number];

/** What a model may answer with: one closed kind and the bounded body it carries. */
export interface HeldReplyDraft {
  readonly kind: HeldReplyDraftKind;
  readonly text: string;
}

/**
 * The programmatic model port: one proved view in, one bounded draft out.
 *
 * It is deliberately a function of one view: it is handed no store, no scope, no gateway, no route and no
 * credential, so it cannot read, write or call anything on its own. Nothing in this module supplies one:
 * a composition injects an explicit port, and a composition without one drafts nothing and leaves every
 * continuation queued rather than answering with canned copy. A rejection is the caller's own failure —
 * the continuation stays queued — while a bad *draft* is the caller's omission.
 */
export interface HeldReplyModelPort {
  draft(view: HeldTurnView): Promise<HeldReplyDraft>;
}

/**
 * One case's stored public request summary as a *candidate* for review: trimmed and bounded, or null.
 *
 * The case document is never handed to a model, so this is the one field ever taken from it — and even
 * this is not shown to anyone yet. It is only the text the caller then hands to the guard's materialized
 * review under the case summary's own stable field key; nothing here decides that it may be projected,
 * and the caller must never put the returned value into a view without that review. A summary that is
 * absent, not text, blank or longer than the shared explanation bound is *omitted* rather than
 * truncated, because a truncated summary would be a different sentence.
 */
export function heldTurnSummaryCandidate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > HELD_TURN_MAX_SUMMARY_UNITS) return null;
  return trimmed;
}

/**
 * The bounded text of one draft, or null when the draft cannot be published as it stands.
 *
 * A blank, non-textual or over-long body is not silently trimmed: the caller treats it as a definite
 * omission, so a model that answers with nothing usable cannot have its answer padded into the
 * transcript by this module. A `request_handoff` draft is not a body at all — the caller's own fixed copy
 * answers the queue item it writes — so it never becomes a message, whatever text it carries.
 */
export function heldReplyText(draft: HeldReplyDraft): string | null {
  if (draft.kind === 'request_handoff') return null;
  const text = draft.text;
  if (typeof text !== 'string') return null;
  if (text.trim().length === 0) return null;
  if (text.length > HELD_REPLY_MAX_UNITS) return null;
  return draft.kind === 'reply' || draft.kind === 'clarification' || draft.kind === 'declined_change'
    ? text
    : null;
}

/** The one stable message id of one held turn's reply, so a replay names the same row. */
export function heldReplyMessageId(input: {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly challengeAlias: string;
}): string {
  return deterministicUuid(
    `teekirol.conversations.held-reply:${input.companyId}:${input.conversationId}:${input.clientMessageId}:${input.challengeAlias}`,
  );
}

/**
 * The reply message one draft becomes, or null when the draft is not publishable.
 *
 * The claim is this module's own constant, not the model's: `next_step` states that an adviser will
 * confirm what happens next and asserts no booking, operation or outcome. The held inbound is the
 * reply's `inReplyToMessageId`, the conversation's own stored private address is the recipient, and the
 * text is the draft's body exactly as the guard will decide it.
 */
export function heldReplyMessage(input: {
  readonly companyId: string;
  readonly caseId: string;
  readonly address: string;
  readonly inReplyToMessageId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly draft: HeldReplyDraft;
}): OutboundMessage | null {
  const text = heldReplyText(input.draft);
  if (text === null) return null;
  return {
    contractVersion: CONTRACT_VERSION,
    messageId: input.messageId,
    companyId: input.companyId,
    caseId: input.caseId,
    inReplyToMessageId: input.inReplyToMessageId,
    to: { channel: HELD_REPLY_CHANNEL, address: input.address },
    createdAt: input.createdAt,
    status: 'queued',
    content: { kind: 'text', text },
    resolutionClaim: { kind: 'next_step', summary: text },
  };
}
