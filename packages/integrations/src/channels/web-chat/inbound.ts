import {
  bodyTextSchema,
  consentSchema,
  deliveryIdSchema,
  inboundMessageSchema,
  timestampSchema,
  type Consent,
  type InboundDeliveryRepository,
  type InboundMessage,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { deterministicUuid } from './ids.js';
import type { ChatSession, ChatSessionStore } from './session.js';

/** Longest message the chat composer may submit; the contract caps body text here. */
export const MAX_CHAT_MESSAGE_LENGTH = 8000;

/**
 * One inbound message as the browser submitted it.
 *
 * `clientMessageId` is generated once when the composer renders and reused by every
 * retry of that submission, which is what makes a double submit a duplicate delivery
 * rather than a second case event.
 */
export interface RawChatEvent {
  readonly clientMessageId: string;
  readonly text: string;
  readonly contentType?: 'text' | 'attachment' | 'audio_transcript';
  readonly consent?: Consent;
  readonly provider?: string;
}

export type InboundRejectionCode =
  | 'unknown_session'
  | 'unauthenticated_session'
  | 'empty_message'
  | 'message_too_long'
  | 'invalid_delivery_id'
  | 'invalid_consent'
  | 'contract_violation';

/** Normalised inbound, or the reason nothing was accepted. */
export type NormalizedInbound =
  | { readonly kind: 'accepted'; readonly message: InboundMessage }
  | { readonly kind: 'rejected'; readonly code: InboundRejectionCode; readonly detail: string };

/**
 * The contract message id of one browser submission.
 *
 * It is derived from the server-resolved session, so replaying the same client message id in
 * the same conversation names the same message, and the id a content decision recorded can be
 * compared with the id intake is about to write. The browser never supplies it.
 */
export function webChatMessageId(input: {
  readonly companyId: string;
  readonly address: string;
  readonly clientMessageId: string;
}): string {
  return deterministicUuid(`${input.companyId}:web_chat:${input.address}:${input.clientMessageId}`);
}

/**
 * Normalise one authenticated web chat submission into a contract `inbound-message`.
 *
 * Only the server clock and the session record decide `receivedAt` and
 * `delivery.authenticated`; a browser cannot assert either. The result is parsed with
 * the shared `inboundMessageSchema`, so the adapter cannot drift from the published
 * contract: a contract change shows up as a rejection here.
 */
export function normalizeInboundChatEvent(input: {
  readonly event: RawChatEvent;
  readonly session: ChatSession;
  /** Server time, `new Date().toISOString()`. */
  readonly receivedAt: string;
}): NormalizedInbound {
  const { event, session, receivedAt } = input;

  if (!session.authenticatedAt) {
    return {
      kind: 'rejected',
      code: 'unauthenticated_session',
      detail: 'the browser session has not been established',
    };
  }
  if (!timestampSchema.safeParse(receivedAt).success) {
    return { kind: 'rejected', code: 'contract_violation', detail: 'receivedAt must be an RFC 3339 timestamp' };
  }

  const text = event.text.trim();
  if (text.length === 0) {
    return { kind: 'rejected', code: 'empty_message', detail: 'a chat message needs text' };
  }
  if (text.length > MAX_CHAT_MESSAGE_LENGTH) {
    return {
      kind: 'rejected',
      code: 'message_too_long',
      detail: `messages are limited to ${MAX_CHAT_MESSAGE_LENGTH} characters`,
    };
  }
  if (!deliveryIdSchema.safeParse(event.clientMessageId).success) {
    return {
      kind: 'rejected',
      code: 'invalid_delivery_id',
      detail: 'clientMessageId must be 6-200 characters of A-Z a-z 0-9 _ . : -',
    };
  }
  if (event.consent && !consentSchema.safeParse(event.consent).success) {
    return { kind: 'rejected', code: 'invalid_consent', detail: 'consent must be granted, withheld or not_requested' };
  }

  const parsed = inboundMessageSchema.safeParse({
    contractVersion: '1.0',
    messageId: webChatMessageId({
      companyId: session.companyId,
      address: session.address,
      clientMessageId: event.clientMessageId,
    }),
    companyId: session.companyId,
    delivery: {
      channel: 'web_chat',
      deliveryId: event.clientMessageId,
      receivedAt,
      provider: event.provider ?? 'web-chat',
      authenticated: true,
      attempts: 1,
    },
    from: { channel: 'web_chat', address: session.address },
    ...(session.caseId ? { caseId: session.caseId } : {}),
    contentType: event.contentType ?? 'text',
    text,
    consent: event.consent ?? { status: 'not_requested' },
  });

  if (!parsed.success) {
    return {
      kind: 'rejected',
      code: 'contract_violation',
      detail: parsed.error.issues.map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`).join('; '),
    };
  }
  return { kind: 'accepted', message: parsed.data };
}

/**
 * What the case and AI side does with an accepted message.
 *
 * J wires this to cases, identity and the AI proposal loop. `reply` is the customer
 * reply that side has already built and bound to an operation result with
 * `buildConciergeReply`; the adapter only sends it.
 *
 * The submission arrives with the server-resolved session id as well as the contract
 * message. The id is a lookup key, not an authority: intake resolves the full session record
 * from its own store and takes the admitted content from the durable checkpoint recorded for
 * that conversation and delivery. A caller-built message, an id naming another conversation
 * or text that no decision covers cannot therefore become accepted content.
 */
export interface ChatIntake {
  accept(input: ChatIntakeAcceptInput): Promise<ChatIntakeResult>;
}

export interface ChatIntakeAcceptInput {
  readonly message: InboundMessage;
  /** The conversation the submission was resolved to. Intake re-checks it. */
  readonly sessionId: string;
}

export type ChatIntakeResult =
  | { readonly kind?: 'accepted'; readonly messageId?: string; readonly reply?: OutboundMessage }
  | { readonly kind: 'duplicate'; readonly messageId: string; readonly firstReceivedAt: string };

/**
 * Intake could not decide or could not record, so nothing was accepted.
 *
 * The submission is answered as a retryable service failure: no message row, no case and no
 * reply was acknowledged, and the same delivery can be resumed.
 */
export class ChatIntakeUnavailableError extends Error {
  constructor() {
    super('web chat intake is unavailable');
    this.name = 'ChatIntakeUnavailableError';
  }
}

/**
 * No checked content exists for this conversation and delivery.
 *
 * Intake writes a message only from the checkpoint a content decision recorded. A delivery
 * with no such record, or one whose stored content belongs to another conversation or
 * message, is refused rather than admitted on the caller's word.
 */
export class ChatIntakeNotAdmittedError extends Error {
  constructor() {
    super('web chat intake has no admitted content for this delivery');
    this.name = 'ChatIntakeNotAdmittedError';
  }
}

export type InboundChatOutcome =
  | { readonly kind: 'accepted'; readonly messageId: string; readonly reply?: OutboundMessage }
  | { readonly kind: 'duplicate'; readonly messageId: string; readonly firstReceivedAt: string }
  | { readonly kind: 'rejected'; readonly code: InboundRejectionCode; readonly detail: string }
  | { readonly kind: 'unknown_session' };

export interface InboundChatDependencies {
  readonly sessions: ChatSessionStore;
  /** Omit when intake owns durable deduplication and recovery. */
  readonly deliveries?: InboundDeliveryRepository;
  readonly intake: ChatIntake;
}

/**
 * Normalize one browser submission and hand it to intake. Durable intake must see retries
 * so it can resume a delivery whose transcript entry was recorded before processing finished.
 */
export async function acceptChatMessage(
  dependencies: InboundChatDependencies,
  input: {
    readonly sessionId: string;
    readonly receivedAt: string;
    readonly event: RawChatEvent;
  },
): Promise<InboundChatOutcome> {
  const session = await dependencies.sessions.find(input.sessionId);
  if (!session) return { kind: 'unknown_session' };

  const normalized = normalizeInboundChatEvent({
    event: input.event,
    session,
    receivedAt: input.receivedAt,
  });
  if (normalized.kind === 'rejected') {
    return { kind: 'rejected', code: normalized.code, detail: normalized.detail };
  }

  const message = normalized.message;
  if (dependencies.deliveries !== undefined) {
    const delivery = await dependencies.deliveries.recordDelivery({
      companyId: message.companyId,
      messageId: message.messageId,
      subscription: {
        channel: 'web_chat',
        address: message.from.address,
        deliveryId: message.delivery.deliveryId,
        receivedAt: message.delivery.receivedAt,
      },
    });
    if (delivery.kind === 'duplicate') return delivery;
  }

  const intake = await dependencies.intake.accept({ message, sessionId: session.sessionId });
  if (intake.kind === 'duplicate') return intake;
  return { kind: 'accepted', messageId: intake.messageId ?? message.messageId, reply: intake.reply };
}

/** Validate text a customer typed before it reaches the channel, for form-level errors. */
export function validateChatText(text: string): { ok: true; text: string } | { ok: false; detail: string } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, detail: 'Enter a message' };
  const parsed = bodyTextSchema.safeParse(trimmed);
  if (!parsed.success) return { ok: false, detail: 'Your message is too long. Shorten it and try again' };
  return { ok: true, text: trimmed };
}
