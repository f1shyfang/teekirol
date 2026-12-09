import {
  outboundMessageSchema,
  type ChannelAddress,
  type Operation,
  type OutboundMessage,
  type ResolutionClaim,
} from '@teekirol/shared-types';
import { guardRefusalDetail, type ChannelContentGuard, type ChannelGuardScope } from '@teekirol/guardrails';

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
 * carries its own authority: before any transport call the scoped guard decides the exact
 * text and the exact recipient and claims one dispatch attempt, so a reply cannot be posted
 * on the strength of a decision taken for another message, another destination or an earlier
 * revision. The transport receives the projection that claim admitted.
 *
 * Fail-closed behaviour:
 * - no guard or no scope means the reply is refused and the transport is not called;
 * - a guard fault is `guard_unavailable`, which the HTTP layer answers as a retryable
 *   failure rather than acknowledging delivery;
 * - an equal ledger record is still `duplicate_reply`, and a live claim on the same exact
 *   reply is `already_dispatched`; neither calls the transport again.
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
  if (ledger && (await ledger.hasSent(message.companyId, message.messageId))) {
    return { kind: 'duplicate_reply', messageId: message.messageId };
  }

  // The exact candidate and the exact destination, decided and claimed before any provider
  // I/O. The admitted projection is what the transport is allowed to send.
  const verdict = await guard.authorizeOutbound({
    companyId: scope.companyId,
    channel: scope.channel,
    endpointRef: scope.endpointRef,
    effectId: message.messageId,
    recipient: { channel: message.to.channel, address: message.to.address },
    text: message.content.text,
    caseId: message.caseId,
    at: sentAt,
  });
  if (verdict.kind === 'unavailable') {
    return { kind: 'guard_unavailable', messageId: message.messageId, detail: UNAVAILABLE };
  }
  if (verdict.kind === 'in_flight') {
    return { kind: 'already_dispatched', messageId: message.messageId };
  }
  if (verdict.kind === 'withhold') {
    // The fixed, content-free sentence for the reason; the refused text is never echoed.
    return {
      kind: 'refused',
      messageId: message.messageId,
      code: verdict.code,
      detail: guardRefusalDetail(verdict.code),
    };
  }

  const admitted: OutboundMessage = {
    ...message,
    content: { ...message.content, text: verdict.text },
  };
  const result = await transport.send(admitted);
  switch (result.kind) {
    case 'sent':
      if (ledger) await ledger.recordSent(message.companyId, message.messageId, sentAt);
      return { kind: 'sent', messageId: message.messageId, providerMessageId: result.providerMessageId };
    case 'failed':
      return { kind: 'failed', messageId: message.messageId, detail: result.detail, retryable: result.retryable };
    case 'unknown':
      return { kind: 'unknown', messageId: message.messageId, detail: result.detail };
  }
}
