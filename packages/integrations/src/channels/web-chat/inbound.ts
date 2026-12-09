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

/**
 * The checked admission the platform recorded for one browser delivery.
 *
 * It is the read side of the checkpoint a content decision wrote in the same transaction as
 * that decision, so the admitted text and the contract message id belong to the decision and
 * never to the caller. The shape is the guard's own commit verdict, which lets a content gate
 * be handed over as it is.
 */
export type ChatInboundAdmission =
  | {
      readonly kind: 'committed';
      /** The content the decision admitted for this delivery. */
      readonly text: string;
      /** The contract message id the decision recorded, when it recorded one. */
      readonly messageId?: string;
    }
  /** Nothing was admitted for this tenant, conversation and delivery. */
  | { readonly kind: 'not_committed' }
  /** The admission ledger could not be read: a retryable fault, never an acceptance. */
  | { readonly kind: 'unavailable' };

/**
 * The authenticated, checked admission a delivery is received under.
 *
 * The scope is the session-resolved tenant and conversation plus the client delivery id. A
 * reader resolves the record for exactly that scope: a caller-built message, its company, its
 * address and its text confer no authority of their own.
 */
export interface ChatInboundAdmissionReader {
  resumeInbound(input: {
    readonly companyId: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
  }): Promise<ChatInboundAdmission>;
}

export interface InboundChatDependencies {
  readonly sessions: ChatSessionStore;
  /**
   * The checked admission for this conversation and delivery.
   *
   * It is required: a delivery may be receipted and handed to intake only when a content
   * decision already admitted exactly that content for this tenant, conversation and delivery
   * id. Without the read, an optional receipt would be the first durable write of a delivery
   * nothing admitted, and its dedupe answer would replace the checked admission.
   */
  readonly admissions: ChatInboundAdmissionReader;
  /**
   * Optional per-delivery receipt. It is written only after the checked admission and never
   * decides authority on its own: intake stays the durable writer of the message. Omit when
   * intake owns delivery deduplication and recovery.
   */
  readonly deliveries?: InboundDeliveryRepository;
  readonly intake: ChatIntake;
}

/**
 * Refuse a delivery the platform has not already admitted for exactly this scope.
 *
 * The read names the session-resolved company and conversation, never a value the submission
 * carried, so a message for another tenant or another conversation finds nothing. What comes
 * back must then agree with the message the adapter normalised: the contract message id of
 * this delivery, and admitted content equal to the whole submitted text rather than a prefix
 * of it. The comparison is against the submitted text the decision admitted, not the trimmed
 * body the contract message carries. An unreadable ledger is a retryable service failure; a
 * missing or disagreeing admission is a delivery nothing accepted, and neither writes a
 * receipt.
 */
async function requireCheckedAdmission(
  admissions: ChatInboundAdmissionReader,
  session: ChatSession,
  message: InboundMessage,
  submittedText: string,
): Promise<void> {
  let admitted: ChatInboundAdmission;
  try {
    admitted = await admissions.resumeInbound({
      companyId: session.companyId,
      sessionId: session.sessionId,
      clientMessageId: message.delivery.deliveryId,
    });
  } catch {
    throw new ChatIntakeUnavailableError();
  }
  if (admitted.kind === 'unavailable') throw new ChatIntakeUnavailableError();
  if (admitted.kind === 'not_committed') throw new ChatIntakeNotAdmittedError();

  // The message id is derived from the trusted conversation and delivery, so a record written
  // for another delivery cannot be spent here, and a historical checkpoint that carries no
  // message id is proved through the same derived id.
  if (admitted.messageId !== undefined && admitted.messageId !== message.messageId) {
    throw new ChatIntakeNotAdmittedError();
  }
  if (admitted.text !== submittedText) throw new ChatIntakeNotAdmittedError();
}

/**
 * Normalize one browser submission, prove the platform already admitted it, and hand it to
 * intake. Durable intake must see retries so it can resume a delivery whose transcript entry
 * was recorded before processing finished.
 *
 * The optional receipt is written after the checked admission read, so it can neither admit a
 * delivery on the caller's word nor short-circuit ahead of the scoped admission: a duplicate
 * receipt reports the message this delivery was admitted as, and a receipt naming any other
 * message is refused. A delivery whose receipt exists but whose intake work did not finish is
 * resumed through the retry path, which does not consult the receipt.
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

  // Only the delivery id and the admitted text make up the event: the raw provider, consent
  // and content type are not covered by the website checkpoint, so they get no say here.
  const normalized = normalizeInboundChatEvent({
    event: { clientMessageId: input.event.clientMessageId, text: input.event.text },
    session,
    receivedAt: input.receivedAt,
  });
  if (normalized.kind === 'rejected') {
    return { kind: 'rejected', code: normalized.code, detail: normalized.detail };
  }

  const message = normalized.message;
  await requireCheckedAdmission(dependencies.admissions, session, message, input.event.text);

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
    // The receipt is this delivery's own record, so it must name the message the admission
    // resolved. A receipt for another message is not an outcome for this one, whether it
    // reports an acceptance or a duplicate, so neither can continue.
    if (delivery.messageId !== message.messageId) throw new ChatIntakeNotAdmittedError();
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
