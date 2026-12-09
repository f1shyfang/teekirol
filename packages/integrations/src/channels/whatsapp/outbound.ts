import {
  outboundProjectionFields,
  projectClaimedMessage,
  type ChannelContentGuard,
  type ChannelRefusalVerdict,
} from '@teekirol/guardrails';
import {
  outboundMessageSchema,
  type ChannelAddress,
  type Consent,
  type GuardReasonCode,
  type GuardTemplateRef,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { systemClock, type Clock } from './clock.js';
import { evaluateChannelConsent, type ConsentDecision } from './consent.js';
import type { WhatsAppBusinessNumber } from './numbers.js';
import { projectTemplate, type WhatsAppTemplateCatalog } from './templates.js';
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
 * - a second send for the same outbound message id: a retry answers with the recorded receipt
 *   and no content, instead of messaging the customer twice.
 *
 * A reply asserting `action_confirmed` carries the backend reference from the shared
 * contract, so this channel cannot report a resolution the backend has not confirmed.
 *
 * Before anything reaches the transport the complete projected content is decided under the
 * current revision and claimed once: the approved template version and its rendered body, or
 * the free-form text inside the window, together with every other value the reply delivers — a
 * next-step summary, a record label, an external reference, the template id. The transport then
 * sends the stored destination, body and field values the claim decided, never the caller's own
 * copy of them. A consent, window or template denial is recorded as a scoped refusal, and a
 * refusal that cannot be recorded — or a guard that cannot decide — refuses the send with the
 * same retryable outcome instead of acknowledging it. A definitive
 * provider answer is settled against the exact claim, so it stops being an unknown outcome; an
 * ambiguous one is not settled and stays parked for reconciliation.
 */

export interface SentReplyRecord {
  readonly messageId: string;
  readonly companyId: string;
  /** The provisioned business number the reply left through. */
  readonly phoneNumberId: string;
  readonly providerMessageId: string;
  readonly sentAt: string;
  readonly to: ChannelAddress;
}

/**
 * The recorded provider receipts for replies this channel has sent.
 *
 * Identity is scoped: a message id only ever means one reply for one company on one business
 * number, so a receipt can never answer a retry of another tenant's message or of one sent
 * from a different number.
 */
export interface SentLedger {
  find(scope: { readonly companyId: string; readonly phoneNumberId: string }, messageId: string): SentReplyRecord | undefined;
  record(record: SentReplyRecord): void;
}

export function createInMemorySentLedger(): SentLedger {
  const byMessageId = new Map<string, SentReplyRecord>();
  const key = (companyId: string, phoneNumberId: string, messageId: string): string =>
    `${companyId}\u001f${phoneNumberId}\u001f${messageId}`;
  return {
    find(scope, messageId): SentReplyRecord | undefined {
      return byMessageId.get(key(scope.companyId, scope.phoneNumberId, messageId));
    },
    record(record: SentReplyRecord): void {
      byMessageId.set(key(record.companyId, record.phoneNumberId, record.messageId), record);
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
  | 'template_unapproved'
  | 'content_refused'
  | 'already_dispatched'
  | 'guard_unavailable'
  | 'transport_unconfigured'
  | 'transport_failed';

export type ReplyOutcome =
  | {
      readonly kind: 'sent';
      /**
       * The prepared projection this attempt dispatched: the claim's body, destination,
       * template and decided field values, never the caller's own copy of them.
       */
      readonly outbound: OutboundMessage;
      readonly providerMessageId: string;
      readonly sentAt: string;
      readonly replayed: false;
    }
  /**
   * The recorded receipt for an unchanged retry: nothing was re-sent, and no content is
   * returned because this attempt prepared none.
   */
  | {
      readonly kind: 'replayed';
      readonly providerMessageId: string;
      readonly sentAt: string;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: ReplyRejectReason;
      readonly detail: string;
      /** The consent decision behind a consent or channel refusal. */
      readonly consent?: ConsentDecision;
      /** The typed platform reason, when the refusal came from a guard decision. */
      readonly guardCode?: GuardReasonCode;
      readonly decisionId?: string;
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
 * The one retryable refusal this channel answers when the platform could not decide a send or
 * could not record why it was refused. It is shared so a scratch storage failure and an
 * unreachable guard read the same to the caller: nothing was sent, and the attempt may be
 * retried.
 */
const GUARD_UNAVAILABLE_DETAIL = 'the platform could not decide this send; retry it';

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
  /** Approved template catalogue. Without one, a template reply is refused. */
  readonly templates?: WhatsAppTemplateCatalog;
  /**
   * The platform content guard. A service without one refuses every send rather than
   * delivering unchecked content.
   */
  readonly guard?: ChannelContentGuard;
}

export class WhatsAppReplyService {
  private readonly transport: WhatsAppTransport;
  private readonly ledger: SentLedger;
  private readonly clock: Clock;
  private readonly windowHours: number;
  private readonly templates: WhatsAppTemplateCatalog | undefined;
  private readonly guard: ChannelContentGuard | undefined;

  constructor(options: WhatsAppReplyServiceOptions = {}) {
    this.transport = options.transport ?? createUnconfiguredTransport();
    this.ledger = options.ledger ?? createInMemorySentLedger();
    this.clock = options.clock ?? systemClock();
    this.windowHours = options.windowHours ?? DEFAULT_REPLY_WINDOW_HOURS;
    this.templates = options.templates;
    this.guard = options.guard;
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
    const { conversation } = command;

    // The receipt lookup is scoped to this company and this business number: a message id from
    // another tenant or another number never answers this attempt.
    const recorded = this.ledger.find(
      { companyId: outbound.companyId, phoneNumberId: conversation.business.phoneNumberId },
      outbound.messageId,
    );

    if (outbound.status !== 'queued' && recorded === undefined) {
      return {
        kind: 'rejected',
        reason: 'not_queued',
        detail: `only a queued reply is dispatched; this document is ${outbound.status}`,
      };
    }

    if (outbound.companyId !== conversation.business.companyId) {
      return {
        kind: 'rejected',
        reason: 'company_mismatch',
        detail: 'the reply and the business number belong to different companies',
      };
    }

    // Every other value the reply delivers is a candidate in its own right, so it is decided
    // with the body rather than after it.
    const projectionFields = outboundProjectionFields(outbound);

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
      // The denial is only terminal once the platform holds the scoped record of it: a refusal
      // that could not be recorded is answered as a retryable unavailability, never as an
      // acknowledged denial.
      const refusal = await this.recordRefusal(outbound, conversation, 'consent_missing');
      if (refusal.kind === 'unavailable') {
        return { kind: 'rejected', reason: 'guard_unavailable', detail: GUARD_UNAVAILABLE_DETAIL };
      }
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
      const refusal = await this.recordRefusal(outbound, conversation, 'messaging_window_closed');
      if (refusal.kind === 'unavailable') {
        return { kind: 'rejected', reason: 'guard_unavailable', detail: GUARD_UNAVAILABLE_DETAIL };
      }
      return {
        kind: 'rejected',
        reason: 'template_required',
        detail: window.detail,
      };
    }

    // The exact content and the approved template version are settled before the decision, so
    // the decision binds what would really be sent.
    let projected = outbound.content.text;
    let projectedTemplate: GuardTemplateRef | undefined =
      outbound.content.templateId === undefined
        ? undefined
        : { templateId: outbound.content.templateId };
    if (outbound.content.kind === 'template') {
      const projection = await projectTemplate({
        templateId: outbound.content.templateId,
        text: outbound.content.text,
        number: conversation.business,
        ...(this.templates === undefined ? {} : { catalog: this.templates }),
      });
      if (projection.kind === 'refused') {
        // A template the channel cannot resolve or approve is a policy denial like the consent
        // and window ones: it is recorded under the projection's own registered reason before
        // the refusal becomes terminal, and an unrecordable one stays a retry.
        const refusal = await this.recordRefusal(outbound, conversation, projection.reason);
        if (refusal.kind === 'unavailable') {
          return { kind: 'rejected', reason: 'guard_unavailable', detail: GUARD_UNAVAILABLE_DETAIL };
        }
        return {
          kind: 'rejected',
          reason: projection.reason,
          detail: projection.detail,
          guardCode: projection.reason,
        };
      }
      projected = projection.text;
      projectedTemplate = {
        templateId: projection.template.templateId,
        version: String(projection.template.version),
      };
    }

    const guard = this.guard;
    if (guard === undefined) {
      return {
        kind: 'rejected',
        reason: 'content_refused',
        detail: 'this channel is not configured to send messages',
        guardCode: 'guard_scope_missing',
      };
    }
    // The exact body, the approved template revision and every other value the reply delivers
    // — a next-step summary, a record label, an external reference — are one candidate, decided
    // in a single preparation evaluation and claimed once before the transport is called.
    const verdict = await guard.authorizeOutbound({
      companyId: outbound.companyId,
      channel: 'whatsapp',
      endpointRef: conversation.business.phoneNumberId,
      effectId: outbound.messageId,
      recipient: outbound.to,
      text: projected,
      ...(projectedTemplate === undefined ? {} : { template: projectedTemplate }),
      ...(projectionFields.length === 0 ? {} : { fields: projectionFields }),
      caseId: outbound.caseId,
      at: this.clock.now(),
    });
    if (verdict.kind === 'withhold') {
      // A refusal is answered before the sent ledger: a retry that changed the text, the
      // destination or a delivered field is a linked refusal even though this message id
      // already left the service once.
      return {
        kind: 'rejected',
        reason: 'content_refused',
        detail: 'the platform refused this reply',
        guardCode: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }
    if (verdict.kind === 'unavailable') {
      return {
        kind: 'rejected',
        reason: 'guard_unavailable',
        detail: GUARD_UNAVAILABLE_DETAIL,
      };
    }
    if (recorded !== undefined) {
      // A recorded receipt is a known, unchanged duplicate: the guard proved this candidate
      // equal to the one that was sent, so the retry answers with the receipt and no content.
      return { kind: 'replayed', providerMessageId: recorded.providerMessageId, sentAt: recorded.sentAt };
    }
    if (verdict.kind === 'in_flight') {
      // A `sent` intent whose receipt this process no longer holds is still a definitive send:
      // nothing is resent and no content is invented for it. Any other status is an attempt
      // whose provider answer is unknown.
      return {
        kind: 'rejected',
        reason: 'already_dispatched',
        detail:
          verdict.status === 'sent'
            ? 'this reply was already sent to the provider'
            : 'this reply was already dispatched to the provider',
        decisionId: verdict.decisionId,
      };
    }

    // What leaves the adapter is the claimed projection: the stored destination, the decided
    // body, the decided field values and the stored template identity.
    const prepared = projectClaimedMessage(outbound, {
      recipient: verdict.recipient,
      text: verdict.fields.text,
      ...(verdict.template === undefined ? {} : { template: verdict.template }),
      ...(verdict.fields.values === undefined ? {} : { values: verdict.fields.values }),
    });
    if (prepared.kind === 'refused') {
      return {
        kind: 'rejected',
        reason: 'content_refused',
        detail: prepared.detail,
        guardCode: prepared.code,
      };
    }
    const result = await this.transport.send({
      companyId: outbound.companyId,
      caseId: outbound.caseId,
      business: conversation.business,
      to: verdict.recipient,
      content: {
        // The claimed template identity decides whether this is a template send; the caller's
        // own declaration is never the fallback for it.
        kind: verdict.template === undefined ? 'text' : 'template',
        text: verdict.fields.text,
        ...(verdict.template === undefined
          ? {}
          : {
              templateId:
                verdict.template.version === undefined
                  ? verdict.template.templateId
                  : `${verdict.template.templateId}@${verdict.template.version}`,
            }),
      },
      correlationId: outbound.messageId,
    });

    return this.record(prepared.message, result, {
      companyId: outbound.companyId,
      phoneNumberId: conversation.business.phoneNumberId,
      claimToken: verdict.claimToken,
    });
  }

  /**
   * Record a consent, window or template denial as a content-free, company-scoped refusal.
   *
   * The scope is the reply's own company and the exact business number the conversation is on,
   * and the subject is the outbound message id; nothing about the content is stored. The
   * platform's typed answer is returned: a channel with no guard, or a guard that could not
   * write the record, answers `unavailable` so the caller keeps the denial retryable instead of
   * acknowledging it.
   */
  private async recordRefusal(
    outbound: OutboundMessage,
    conversation: ReplyConversation,
    reason: GuardReasonCode,
  ): Promise<ChannelRefusalVerdict> {
    if (this.guard === undefined) return { kind: 'unavailable' };
    try {
      return await this.guard.recordRefusal({
        companyId: outbound.companyId,
        channel: 'whatsapp',
        endpointRef: conversation.business.phoneNumberId,
        subjectRef: outbound.messageId,
        reason,
        direction: 'outbound',
        caseId: outbound.caseId,
        at: this.clock.now(),
      });
    } catch {
      // No durable refusal was recorded, so the denial is not terminal yet.
      return { kind: 'unavailable' };
    }
  }

  /**
   * Record the provider's answer for the attempt that holds the claim.
   *
   * A `sent` outcome is a definitive receipt: it is written to the scoped receipt ledger and
   * settled against the exact claim token, so the attempt stops being an unknown outcome and
   * leaves the operator's parked list. A `failed` outcome is settled as failed too — the
   * provider said it did not take the message — while the reply only ever reports the answer it
   * was given. Nothing here retries.
   */
  private async record(
    outbound: OutboundMessage,
    result: WhatsAppSendResult,
    attempt: {
      readonly companyId: string;
      readonly phoneNumberId: string;
      readonly claimToken: string;
    },
  ): Promise<ReplyOutcome> {
    if (result.status === 'failed') {
      await this.guard?.settleOutbound({
        companyId: attempt.companyId,
        channel: 'whatsapp',
        endpointRef: attempt.phoneNumberId,
        effectId: outbound.messageId,
        claimToken: attempt.claimToken,
        outcome: 'failed',
      });
      return {
        kind: 'rejected',
        reason: result.code === 'not_configured' ? 'transport_unconfigured' : 'transport_failed',
        detail: result.retryable ? `${result.detail} (retryable)` : result.detail,
      };
    }
    this.ledger.record({
      messageId: outbound.messageId,
      companyId: attempt.companyId,
      phoneNumberId: attempt.phoneNumberId,
      providerMessageId: result.providerMessageId,
      sentAt: result.sentAt,
      to: outbound.to,
    });
    await this.guard?.settleOutbound({
      companyId: attempt.companyId,
      channel: 'whatsapp',
      endpointRef: attempt.phoneNumberId,
      effectId: outbound.messageId,
      claimToken: attempt.claimToken,
      outcome: 'sent',
    });
    // The prepared projection is returned as the sent document: its body, template and
    // resolution claim are the ones this attempt's claim decided.
    return {
      kind: 'sent',
      outbound: outboundMessageSchema.parse({ ...outbound, status: 'sent' }),
      providerMessageId: result.providerMessageId,
      sentAt: result.sentAt,
      replayed: false,
    };
  }
}

export function createWhatsAppReplyService(options: WhatsAppReplyServiceOptions = {}): WhatsAppReplyService {
  return new WhatsAppReplyService(options);
}
