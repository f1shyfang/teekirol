import {
  outboundMessageSchema,
  type ChannelAddress,
  type Operation,
  type OutboundMessage,
  type ResolutionClaim,
} from '@teekirol/shared-types';
import { authorizeOutboundProjection, type ChannelContentGuard, type ChannelGuardScope } from '@teekirol/guardrails';

import { defaultRandomUuid, type RandomUuid } from './ids.js';

/**
 * Where a web chat reply leaves the system.
 *
 * `send` must be idempotent on `message.messageId`: a retry after a timeout may repeat
 * the same id, and the transport must not post the reply twice. Where a provider cannot
 * deduplicate, the ledger check in `sendChatReply` is the fallback.
 */
export interface OutboundChatTransport {
  readonly transportId: string;
  send(message: OutboundMessage): Promise<SendChatResult>;
}

export type SendChatResult =
  | { readonly kind: 'sent'; readonly providerMessageId: string; readonly sentAt: string }
  | { readonly kind: 'failed'; readonly code: string; readonly detail: string; readonly retryable: boolean }
  /** The transport cannot say whether the reply was delivered; do not resend blindly. */
  | { readonly kind: 'unknown'; readonly detail: string };

/** Records replies already handed to the transport, so a retry does not post twice. */
export interface OutboundReplyLedger {
  hasSent(companyId: string, messageId: string): Promise<boolean>;
  recordSent(companyId: string, messageId: string, at: string): Promise<void>;
}

/**
 * The claim a reply may make about an operation.
 *
 * This is the only place a customer reply's claim is decided from an operation record,
 * so a reply cannot report a change the backend has not confirmed and cannot report a
 * rejection when the outcome is merely unknown.
 */
export function resolutionClaimForOperation(operation: Operation): ResolutionClaim {
  if (operation.status === 'confirmed' && operation.externalReference) {
    return {
      kind: 'action_confirmed',
      operationId: operation.operationId,
      externalReference: operation.externalReference,
    };
  }
  if (operation.status === 'confirmed') {
    // Confirmed without a reference cannot be reported as a resolution.
    return {
      kind: 'pending_update',
      operationId: operation.operationId,
      reason: 'outcome_unknown',
    };
  }
  if (operation.status === 'unknown' || operation.requiresReconciliation) {
    return { kind: 'pending_update', operationId: operation.operationId, reason: 'outcome_unknown' };
  }
  if (operation.statusDetail === 'awaiting_approval') {
    return { kind: 'pending_update', operationId: operation.operationId, reason: 'awaiting_approval' };
  }
  if (operation.status === 'pending' || operation.status === 'in_flight') {
    return { kind: 'pending_update', operationId: operation.operationId, reason: 'backend_pending' };
  }
  return {
    kind: 'next_step',
    summary: 'The change was not made. Choose another option or ask to speak with an adviser.',
  };
}

/** Throws when a reply claims more than its operation record supports. */
export function assertClaimMatchesOperation(claim: ResolutionClaim, operation: Operation): void {
  if (claim.kind === 'action_confirmed') {
    if (operation.operationId !== claim.operationId) {
      throw new TypeError('web chat: a confirmed reply must reference its own operation');
    }
    if (operation.status !== 'confirmed' || operation.externalReference !== claim.externalReference) {
      throw new TypeError('web chat: a confirmed reply needs a confirmed operation with the same reference');
    }
  }
  if (claim.kind === 'pending_update' && operation.operationId !== claim.operationId) {
    throw new TypeError('web chat: a pending reply must reference its own operation');
  }
  if (claim.kind === 'pending_update' && claim.reason === 'outcome_unknown' && operation.status === 'rejected') {
    throw new TypeError('web chat: a rejected write is not an unknown outcome');
  }
}

/**
 * Build the customer reply for a web chat case.
 *
 * The document is parsed with the shared `outboundMessageSchema` before it is sent, so
 * an empty readback, a missing reference or a wrong channel fails here rather than in
 * the browser.
 */
export function buildConciergeReply(input: {
  readonly companyId: string;
  readonly caseId: string;
  readonly to: ChannelAddress;
  readonly text: string;
  readonly claim: ResolutionClaim;
  readonly createdAt: string;
  readonly kind?: 'text' | 'template' | 'readback';
  readonly templateId?: string;
  readonly inReplyToMessageId?: string;
  readonly messageId?: string;
  readonly randomUuid?: RandomUuid;
}): OutboundMessage {
  if (input.to.channel !== 'web_chat') {
    throw new TypeError('web chat: replies from this adapter must go to a web_chat address');
  }
  return outboundMessageSchema.parse({
    contractVersion: '1.0',
    messageId: input.messageId ?? (input.randomUuid ?? defaultRandomUuid)(),
    companyId: input.companyId,
    caseId: input.caseId,
    ...(input.inReplyToMessageId ? { inReplyToMessageId: input.inReplyToMessageId } : {}),
    to: input.to,
    createdAt: input.createdAt,
    status: 'queued',
    content: {
      kind: input.kind ?? 'text',
      text: input.text,
      ...(input.templateId ? { templateId: input.templateId } : {}),
    },
    resolutionClaim: input.claim,
  });
}

export type SendChatOutcome =
  | { readonly kind: 'sent'; readonly messageId: string; readonly providerMessageId: string }
  | { readonly kind: 'duplicate_reply'; readonly messageId: string }
  /**
   * The platform already recorded this exact reply as sent, before this process held a receipt
   * for it. Nothing was re-sent and nothing was refused.
   */
  | { readonly kind: 'already_sent'; readonly messageId: string }
  /** The platform refused this reply's content or destination: nothing left the process. */
  | { readonly kind: 'refused'; readonly messageId: string; readonly code: string; readonly detail: string }
  /** Another attempt already holds the exact claim: do not send the reply a second time. */
  | { readonly kind: 'already_dispatched'; readonly messageId: string }
  /** The guard could not decide: a retryable failure, never an acknowledgement. */
  | { readonly kind: 'guard_unavailable'; readonly messageId: string; readonly detail: string }
  | { readonly kind: 'failed'; readonly messageId: string; readonly detail: string; readonly retryable: boolean }
  | { readonly kind: 'unknown'; readonly messageId: string; readonly detail: string };

const UNGUARDED = 'this channel is not configured to bind the exact recipient and content of a reply';
const UNAVAILABLE = 'the platform could not decide this send; retry it';

/**
 * Send a reply through the transport at most once, under a durable content claim.
 *
 * The saved transcript is published separately; this helper is the transport boundary, and
 * for web chat it is also the point a caller outside the controller can reach. It therefore
 * carries its own authority: the scoped guard decides the exact text, the exact recipient and
 * every other value the reply delivers — its next-step summary, record label, external
 * reference and template id — in one preparation evaluation that binds the whole projection
 * and claims one dispatch attempt before any transport call. So a reply cannot be posted on
 * the strength of a decision taken for another message, another destination or an earlier
 * revision, and a raw claim field cannot ride along behind a safe body. The projection is the
 * one shared with the transactional transcript writer, so both boundaries check the same
 * fields; a reference or template the guard would have to mask is refused rather than sent in
 * an altered form.
 *
 * The transport receives the projection the claim admitted, addressed to the stored recipient.
 *
 * Fail-closed behaviour, in order:
 * - no guard or no scope means the reply is refused and the transport is not called;
 * - a refused body or field is `refused`, answered before the sent ledger so a changed
 *   parameter is a refusal even though this reply id is already recorded;
 * - an unavailable ledger, or a decision that could not be taken, is `guard_unavailable`, a
 *   retryable failure rather than an acknowledgement — it is answered before any duplicate
 *   shortcut, because storage we cannot read tells us nothing about what was delivered;
 * - a live claim on the same exact reply is `already_dispatched`, an equal ledger record is
 *   `duplicate_reply`, and a reply the platform already recorded as sent is `already_sent`;
 *   none of the three calls the transport again.
 *
 * A definitive provider answer is settled against the claim token that dispatched the reply,
 * so a sent or failed attempt stops being an unknown outcome and leaves the operator's parked
 * list. An `unknown` answer is never settled: it stays parked for reconciliation.
 */
export async function sendChatReply(input: {
  readonly message: OutboundMessage;
  readonly transport: OutboundChatTransport;
  readonly ledger?: OutboundReplyLedger;
  readonly sentAt: string;
  /** The scoped platform guard. Without one no reply is sent. */
  readonly guard?: ChannelContentGuard;
  /** The authenticated scope the claim belongs to: company, channel and endpoint. */
  readonly scope?: ChannelGuardScope;
}): Promise<SendChatOutcome> {
  const { message, transport, ledger, sentAt } = input;
  const { guard, scope } = input;
  if (guard === undefined || scope === undefined) {
    return { kind: 'refused', messageId: message.messageId, code: 'guard_scope_missing', detail: UNGUARDED };
  }
  if (scope.companyId !== message.companyId || scope.channel !== 'web_chat' || message.to.channel !== 'web_chat') {
    // A claim may only ever name the company, channel and destination of the message it covers.
    return { kind: 'refused', messageId: message.messageId, code: 'guard_scope_missing', detail: UNGUARDED };
  }
  // The exact candidate, its claim fields, its template and its destination, decided and
  // claimed as one projection before any provider I/O.
  const projection = await authorizeOutboundProjection(guard, { message, scope, at: sentAt });
  if (projection.kind === 'refused') {
    // The fixed, content-free sentence for the reason; the refused text is never echoed.
    return {
      kind: 'refused',
      messageId: message.messageId,
      code: projection.code,
      detail: projection.detail,
    };
  }
  if (projection.kind === 'unavailable') {
    // A guard fault outranks any duplicate shortcut: an unreadable decision is not evidence
    // that this reply was already delivered.
    return { kind: 'guard_unavailable', messageId: message.messageId, detail: UNAVAILABLE };
  }
  if (projection.kind === 'in_flight') {
    return { kind: 'already_dispatched', messageId: message.messageId };
  }
  if (projection.kind === 'known_sent') {
    // The recorded claim is a definitive send of this exact reply. A known duplicate is
    // reported as one, never as a refusal or an unavailable decision.
    return ledger && (await ledger.hasSent(message.companyId, message.messageId))
      ? { kind: 'duplicate_reply', messageId: message.messageId }
      : { kind: 'already_sent', messageId: message.messageId };
  }
  if (ledger && (await ledger.hasSent(message.companyId, message.messageId))) {
    return { kind: 'duplicate_reply', messageId: message.messageId };
  }

  // The claimed record decides the address, the body, the template and the claim fields the
  // transport gets; the caller's own copy of any of them is not used.
  const result = await transport.send(projection.message);
  switch (result.kind) {
    case 'sent':
      if (ledger) await ledger.recordSent(message.companyId, message.messageId, sentAt);
      // A definitive provider answer is written against the claim that dispatched this reply,
      // so it is no longer an attempt with an unknown outcome.
      await guard.settleOutbound({
        companyId: scope.companyId,
        channel: scope.channel,
        endpointRef: scope.endpointRef,
        effectId: message.messageId,
        claimToken: projection.claimToken,
        outcome: 'sent',
      });
      return { kind: 'sent', messageId: message.messageId, providerMessageId: result.providerMessageId };
    case 'failed':
      // `failed` is the transport stating it did not deliver the reply; an ambiguous result is
      // `unknown` below and stays parked for reconciliation.
      await guard.settleOutbound({
        companyId: scope.companyId,
        channel: scope.channel,
        endpointRef: scope.endpointRef,
        effectId: message.messageId,
        claimToken: projection.claimToken,
        outcome: 'failed',
      });
      return { kind: 'failed', messageId: message.messageId, detail: result.detail, retryable: result.retryable };
    case 'unknown':
      return { kind: 'unknown', messageId: message.messageId, detail: result.detail };
  }
}
