import {
  outboundMessageSchema,
  type ChannelAddress,
  type Operation,
  type OutboundMessage,
  type ResolutionClaim,
} from '@teekirol/shared-types';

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
  | { readonly kind: 'failed'; readonly messageId: string; readonly detail: string; readonly retryable: boolean }
  | { readonly kind: 'unknown'; readonly messageId: string; readonly detail: string };

/**
 * Send a reply through the transport at most once.
 *
 * A reply that the ledger already records is not sent again, and an ambiguous transport
 * result is reported as `unknown` — never as sent, and never as failed.
 */
export async function sendChatReply(input: {
  readonly message: OutboundMessage;
  readonly transport: OutboundChatTransport;
  readonly ledger?: OutboundReplyLedger;
  readonly sentAt: string;
}): Promise<SendChatOutcome> {
  const { message, transport, ledger, sentAt } = input;
  if (ledger && (await ledger.hasSent(message.companyId, message.messageId))) {
    return { kind: 'duplicate_reply', messageId: message.messageId };
  }

  const result = await transport.send(message);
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
