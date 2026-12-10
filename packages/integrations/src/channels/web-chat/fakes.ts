import type {
  DeliveryOutcome,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
  RecordInboundDeliveryInput,
} from '@teekirol/shared-types';

import type { ChatIntake, ChatIntakeAcceptInput } from './inbound.js';
import type { OutboundChatTransport, OutboundReplyLedger, SendChatResult } from './outbound.js';
import { chatSessionSchema, type ChatSession, type ChatSessionStore } from './session.js';

/**
 * In-memory implementations of the web chat ports.
 *
 * These are for tests and for a local run before B, C, E and F land. They implement the
 * same interfaces as the real adapters, so swapping one in is a wiring change rather than
 * a code change. Nothing here is durable: restarting the process loses the sessions.
 */

export class InMemoryChatSessionStore implements ChatSessionStore {
  private readonly sessions = new Map<string, ChatSession>();
  private readonly addresses = new Set<string>();

  async create(session: ChatSession): Promise<ChatSession> {
    const parsed = chatSessionSchema.parse(session);
    if (this.sessions.has(parsed.sessionId) || this.addresses.has(parsed.address)) {
      throw new Error('Chat session id or address is already registered');
    }
    this.sessions.set(parsed.sessionId, parsed);
    this.addresses.add(parsed.address);
    return parsed;
  }

  async find(sessionId: string): Promise<ChatSession | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async attachCase(sessionId: string, caseId: string): Promise<ChatSession | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const updated = chatSessionSchema.parse({ ...session, caseId });
    this.sessions.set(sessionId, updated);
    return updated;
  }

  /** Test helper: how many sessions exist. */
  get size(): number {
    return this.sessions.size;
  }
}

interface DeliveryRecord {
  readonly messageId: string;
  readonly receivedAt: string;
}

/** Unique on company, channel, endpoint, address and delivery id, like the PostgreSQL constraint. */
export class InMemoryDeliveryRepository implements InboundDeliveryRepository {
  private readonly records = new Map<string, DeliveryRecord>();

  async recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome> {
    const key = [
      input.companyId,
      input.subscription.channel,
      input.endpointRef ?? '',
      input.subscription.address,
      input.subscription.deliveryId,
    ].join('|');
    const existing = this.records.get(key);
    if (existing) {
      return { kind: 'duplicate', messageId: existing.messageId, firstReceivedAt: existing.receivedAt };
    }
    this.records.set(key, { messageId: input.messageId, receivedAt: input.subscription.receivedAt });
    return { kind: 'accepted', messageId: input.messageId };
  }

  get size(): number {
    return this.records.size;
  }
}

export class InMemoryOutboundReplyLedger implements OutboundReplyLedger {
  private readonly sent = new Set<string>();

  async hasSent(companyId: string, messageId: string): Promise<boolean> {
    return this.sent.has(`${companyId}|${messageId}`);
  }

  async recordSent(companyId: string, messageId: string): Promise<void> {
    this.sent.add(`${companyId}|${messageId}`);
  }
}

/**
 * Records the replies this channel handed to the transport.
 *
 * `respondWith` scripts the next results, which is how the tests exercise a failed send
 * or an ambiguous one.
 */
export class RecordingChatTransport implements OutboundChatTransport {
  readonly transportId = 'web-chat-recording';
  readonly sent: OutboundMessage[] = [];
  private readonly scripted: SendChatResult[] = [];

  constructor(scripted: readonly SendChatResult[] = []) {
    this.scripted.push(...scripted);
  }

  async send(message: OutboundMessage): Promise<SendChatResult> {
    this.sent.push(message);
    const next = this.scripted.shift();
    return next ?? { kind: 'sent', providerMessageId: `wc-${message.messageId}`, sentAt: message.createdAt };
  }
}

/** An intake that records the messages it accepted and replies with nothing. */
export class RecordingChatIntake implements ChatIntake {
  readonly accepted: InboundMessage[] = [];

  constructor(private readonly replyFor?: (message: InboundMessage) => OutboundMessage | undefined) {}

  async accept(input: ChatIntakeAcceptInput): Promise<{ reply?: OutboundMessage }> {
    this.accepted.push(input.message);
    return { reply: this.replyFor?.(input.message) };
  }
}
