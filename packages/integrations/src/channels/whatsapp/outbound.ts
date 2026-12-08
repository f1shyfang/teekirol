import {
  outboundMessageSchema,
  type ChannelAddress,
  type Consent,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { systemClock, type Clock } from './clock.js';
import { evaluateChannelConsent, type ConsentDecision } from './consent.js';
import type { WhatsAppBusinessNumber } from './numbers.js';
import {
  createUnconfiguredTransport,
  type WhatsAppSendResult,
  type WhatsAppTransport,
} from './transport.js';

/**
 * Outbound replies on WhatsApp, on the conversation the customer is already in.
 *
 * The reply port is the only place a customer-facing message leaves this channel, and it
 * refuses three things outright:
 *
 * - a reply that is not addressed to the WhatsApp conversation the customer just used,
 *   unless a granted consent covers the other address or channel;
 * - a free-form reply outside the provider's customer service window, where only an
 *   approved template may be sent;
 * - a second send for the same outbound message id: a retry replays the recorded provider
 *   message id instead of messaging the customer twice.
 *
 * A reply asserting `action_confirmed` carries the backend reference from the shared
 * contract, so this channel cannot report a resolution the backend has not confirmed.
 */

export interface SentReplyRecord {
  readonly messageId: string;
  readonly companyId: string;
  readonly providerMessageId: string;
  readonly sentAt: string;
  readonly to: ChannelAddress;
}

export interface SentLedger {
  find(messageId: string): SentReplyRecord | undefined;
  record(record: SentReplyRecord): void;
}

export function createInMemorySentLedger(): SentLedger {
  const byMessageId = new Map<string, SentReplyRecord>();
  return {
    find(messageId: string): SentReplyRecord | undefined {
      return byMessageId.get(messageId);
    },
    record(record: SentReplyRecord): void {
      byMessageId.set(record.messageId, record);
    },
  };
}

export interface ReplyConversation {
  /** The business number the customer messaged. */
  readonly business: WhatsAppBusinessNumber;
  /** The customer's WhatsApp address. */
  readonly customer: ChannelAddress;
  /** When the customer last wrote; anchors the provider's reply window. */
  readonly lastInboundAt?: string;
}

export interface SendReplyCommand {
  /** The reply to send; `status` must still be `queued`. */
  readonly outbound: OutboundMessage;
  readonly conversation: ReplyConversation;
  /** Required when the reply goes anywhere other than this conversation. */
  readonly consent?: Consent;
}

export type ReplyRejectReason =
  | 'invalid_document'
  | 'not_queued'
  | 'company_mismatch'
  | 'channel_not_owned'
  | 'consent_required'
  | 'template_required'
  | 'transport_unconfigured'
  | 'transport_failed';

export type ReplyOutcome =
  | {
      readonly kind: 'sent';
      readonly outbound: OutboundMessage;
      readonly providerMessageId: string;
      readonly sentAt: string;
      /** True when the ledger already held this message id and nothing was re-sent. */
      readonly replayed: boolean;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: ReplyRejectReason;
      readonly detail: string;
      /** The consent decision behind a consent or channel refusal. */
      readonly consent?: ConsentDecision;
    };

export type ReplyWindowDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'template_required' | 'template_id_missing';
      readonly detail: string;
    };

export const DEFAULT_REPLY_WINDOW_HOURS = 24;

/**
 * WhatsApp only allows a free-form message within 24 hours of the customer's last
 * message; after that an approved template is required. The policy is applied here rather
 * than discovered from a provider rejection, so the customer is not left without a reply.
 */
export function evaluateReplyWindow(input: {
  readonly now: string;
  readonly lastInboundAt?: string;
  readonly contentKind: OutboundMessage['content']['kind'];
  readonly templateId?: string;
  readonly windowHours?: number;
}): ReplyWindowDecision {
  if (input.contentKind === 'template') {
    if (input.templateId === undefined || input.templateId === '') {
      return {
        allowed: false,
        reason: 'template_id_missing',
        detail: 'a template reply must name the approved template it uses',
      };
    }
    return { allowed: true };
  }
  const windowHours = input.windowHours ?? DEFAULT_REPLY_WINDOW_HOURS;
  if (input.lastInboundAt === undefined) {
    return {
      allowed: false,
      reason: 'template_required',
      detail: 'there is no inbound message to open a reply window, so only an approved template may be sent',
    };
  }
  const elapsed = Date.parse(input.now) - Date.parse(input.lastInboundAt);
  if (Number.isNaN(elapsed)) {
    return {
      allowed: false,
      reason: 'template_required',
      detail: 'the reply window could not be computed from the supplied timestamps',
    };
  }
  if (elapsed > windowHours * 60 * 60 * 1000) {
    return {
      allowed: false,
      reason: 'template_required',
      detail: `more than ${windowHours} hours have passed since the customer's last message`,
    };
  }
  return { allowed: true };
}

export interface WhatsAppReplyServiceOptions {
  readonly transport?: WhatsAppTransport;
  readonly ledger?: SentLedger;
  readonly clock?: Clock;
  readonly windowHours?: number;
}

export class WhatsAppReplyService {
  private readonly transport: WhatsAppTransport;
  private readonly ledger: SentLedger;
  private readonly clock: Clock;
  private readonly windowHours: number;

  constructor(options: WhatsAppReplyServiceOptions = {}) {
    this.transport = options.transport ?? createUnconfiguredTransport();
    this.ledger = options.ledger ?? createInMemorySentLedger();
    this.clock = options.clock ?? systemClock();
    this.windowHours = options.windowHours ?? DEFAULT_REPLY_WINDOW_HOURS;
  }

  async sendReply(command: SendReplyCommand): Promise<ReplyOutcome> {
    const parsed = outboundMessageSchema.safeParse(command.outbound);
    if (!parsed.success) {
      return {
        kind: 'rejected',
        reason: 'invalid_document',
        detail: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; '),
      };
    }
    const outbound = parsed.data;

    const recorded = this.ledger.find(outbound.messageId);
    if (recorded !== undefined) {
      return {
        kind: 'sent',
        outbound: { ...outbound, status: 'sent' },
        providerMessageId: recorded.providerMessageId,
        sentAt: recorded.sentAt,
        replayed: true,
      };
    }

    if (outbound.status !== 'queued') {
      return {
        kind: 'rejected',
        reason: 'not_queued',
        detail: `only a queued reply is dispatched; this document is ${outbound.status}`,
      };
    }

    const { conversation } = command;
    if (outbound.companyId !== conversation.business.companyId) {
      return {
        kind: 'rejected',
        reason: 'company_mismatch',
        detail: 'the reply and the business number belong to different companies',
      };
    }

    const consent = evaluateChannelConsent({
      originating: conversation.customer,
      target: outbound.to,
      consent: command.consent,
    });
    if (outbound.to.channel !== 'whatsapp') {
      return {
        kind: 'rejected',
        reason: 'channel_not_owned',
        detail: `a ${outbound.to.channel} reply is sent by that channel's adapter; this one only sends WhatsApp messages`,
        consent,
      };
    }
    if (!consent.allowed) {
      return {
        kind: 'rejected',
        reason: 'consent_required',
        detail: consent.detail,
        consent,
      };
    }

    const window = evaluateReplyWindow({
      now: this.clock.now(),
      lastInboundAt: conversation.lastInboundAt,
      contentKind: outbound.content.kind,
      templateId: outbound.content.templateId,
      windowHours: this.windowHours,
    });
    if (!window.allowed) {
      return {
        kind: 'rejected',
        reason: 'template_required',
        detail: window.detail,
      };
    }

    const result = await this.transport.send({
      companyId: outbound.companyId,
      caseId: outbound.caseId,
      business: conversation.business,
      to: outbound.to,
      content: {
        kind: outbound.content.kind === 'template' ? 'template' : 'text',
        text: outbound.content.text,
        templateId: outbound.content.templateId,
      },
      correlationId: outbound.messageId,
    });

    return this.record(outbound, result);
  }

  private record(outbound: OutboundMessage, result: WhatsAppSendResult): ReplyOutcome {
    if (result.status === 'failed') {
      return {
        kind: 'rejected',
        reason: result.code === 'not_configured' ? 'transport_unconfigured' : 'transport_failed',
        detail: result.retryable ? `${result.detail} (retryable)` : result.detail,
      };
    }
    this.ledger.record({
      messageId: outbound.messageId,
      companyId: outbound.companyId,
      providerMessageId: result.providerMessageId,
      sentAt: result.sentAt,
      to: outbound.to,
    });
    return {
      kind: 'sent',
      outbound: { ...outbound, status: 'sent' },
      providerMessageId: result.providerMessageId,
      sentAt: result.sentAt,
      replayed: false,
    };
  }
}

export function createWhatsAppReplyService(options: WhatsAppReplyServiceOptions = {}): WhatsAppReplyService {
  return new WhatsAppReplyService(options);
}
