import { guardRefusalDetail } from '@teekirol/guardrails';
import { deliveryKey, type GuardReasonCode } from '@teekirol/shared-types';

import { measureSmsBody, SMS_MAX_SEGMENTS } from './content.js';
import { normalizeSmsInbound, parseSmsBody } from './normalize.js';
import type { SmsChannelDependencies } from './ports.js';
import { assessOutboundReply, buildOutboundMessage } from './reply.js';
import { authenticateSmsCallback } from './signature.js';
import type {
  SmsCallbackEnvelope,
  SmsCallbackResult,
  SmsEndpoint,
  SmsInboundTurn,
  SmsProviderAdapter,
  SmsProviderMessage,
  SmsProviderReceipt,
  SmsRejection,
  SmsReplyInstruction,
  SmsSendOutcome,
} from './types.js';

/**
 * One inbound SMS, end to end.
 *
 * The order is the security boundary, and each step only runs once the previous one has
 * decided in its favour:
 *
 * 1. **Endpoint** — find the provisioned number the callback arrived on. No endpoint, no
 *    company, no processing.
 * 2. **Authenticate** — verify the provider signature, timestamp and nonce.
 * 3. **Parse** — read the provider payload into provider-neutral deliveries.
 * 4. **Decide** — the platform guard decides and checkpoints the *original* delivery text,
 *    before normalisation trims it or refuses it for length, and before the delivery ledger
 *    and before the conversation layer see anything. A refusal is durable and terminal for
 *    this delivery and never carries the body; an unavailable guard is retryable.
 * 5. **Normalise** — build assignment A's `inbound-message` from the admitted projection,
 *    without a case link and without an actor: the number is contact evidence, not identity.
 * 6. **Deduplicate** — record the delivery; a repeat stops here with no case event and no
 *    second reply.
 * 7. **Respond** — hand the accepted turn to the conversation layer.
 * 8. **Assess and send** — apply the identity and consent rules, then send through the
 *    transport and report what the provider actually said.
 *
 * The conversation layer is called after the delivery is recorded, so a failure there
 * leaves an accepted delivery rather than a half-written case; it is called once per
 * accepted delivery, never for a duplicate.
 *
 * The platform guard sits on both sides. The *original* inbound text is decided and
 * checkpointed before the delivery ledger and before the conversation sees it, and the
 * duplicate DTO therefore carries the sanitized text. The reply is decided on the exact text
 * that would be sent — after the conversation rendered it — and measured again with
 * `measureSmsBody` against the smallest of the code ceiling, the tenant limit and this
 * endpoint's own limit, so a mask that lengthens the body cannot exceed the segment count.
 */

export interface SmsChannelWorkflowOptions extends SmsChannelDependencies {
  readonly provider: SmsProviderAdapter;
  /** Segments one reply may use. Never above the six-segment code ceiling. */
  readonly maxReplySegments?: number;
  /** Uncompressed callback bytes accepted for this endpoint. Default 262144. */
  readonly maxCallbackBytes?: number;
}

const DEFAULT_MAX_CALLBACK_BYTES = 262_144;

/** UTF-8 byte length of a string, without assuming a Node buffer is available. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export class SmsChannelWorkflow {
  constructor(private readonly options: SmsChannelWorkflowOptions) {}

  async handleCallback(envelope: SmsCallbackEnvelope): Promise<SmsCallbackResult> {
    const { clock, endpoints, provider } = this.options;
    const now = clock.now();

    const endpoint = await endpoints.findByEndpointId(envelope.endpointId);
    if (endpoint === null) {
      return reject('unknown_endpoint', 'no SMS endpoint is provisioned for this callback');
    }

    // Bound the envelope before authenticating or parsing it. The limit is the smallest of the
    // code ceiling and this endpoint's own; the number recorded is a size, never the bytes.
    const maxCallbackBytes = this.options.maxCallbackBytes ?? DEFAULT_MAX_CALLBACK_BYTES;
    const bodyBytes = utf8Bytes(envelope.rawBody);
    if (bodyBytes > maxCallbackBytes) {
      return reject(
        'oversized_callback',
        `the callback body is ${bodyBytes} bytes, above the ${maxCallbackBytes} this endpoint accepts`,
      );
    }

    const authentication = await authenticateSmsCallback({
      envelope,
      scheme: provider.signature,
      providerId: provider.providerId,
      secretId: endpoint.secretId,
      secrets: this.options.secrets,
      hmac: this.options.hmac,
      replay: this.options.replay,
      now,
    });
    if (authentication.kind === 'unauthenticated') {
      return reject(authentication.reason, authentication.detail);
    }

    const body = parseSmsBody(envelope.rawBody);
    if (!body.ok) {
      return reject('malformed_payload', 'the callback body is not JSON');
    }

    const delivery = provider.parseDelivery(body.value);
    if (delivery.kind === 'unsupported') {
      return reject('unsupported_payload', delivery.reason);
    }
    if (delivery.kind === 'receipt') {
      return this.recordReceipt(endpoint, delivery);
    }

    // The platform guard decides the *original* delivery text, before normalisation, because
    // normalisation trims and refuses an over-long body: a candidate decided only after that
    // would leave the trimmed-off bytes unaudited and would let an over-long message be
    // rejected as unreadable instead of refused on the record. An attachment is declared as
    // one so the same decision refuses a delivery whose bytes this channel cannot screen.
    const guard = this.options.guard;
    if (guard === undefined) {
      return blockedByGuard('guard_scope_missing', delivery, envelope.receivedAt);
    }
    const verdict = await guard.admitInbound({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      eventId: delivery.providerMessageId,
      text: delivery.text,
      ...(delivery.contentType === 'attachment' ? { attachments: [delivery.contentType] } : {}),
      envelopeBytes: bodyBytes,
      at: envelope.receivedAt,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'refuse') {
      return blockedByGuard(verdict.code, delivery, envelope.receivedAt, verdict.decisionId);
    }

    const normalised = normalizeSmsInbound({
      delivery,
      endpoint,
      messageId: this.options.ids.messageId(),
      receivedAt: envelope.receivedAt,
      // Exactly the admitted projection, never the raw body.
      admittedText: verdict.text,
    });
    if (normalised.kind === 'rejected') {
      return normalised.rejection;
    }

    // Only the sanitized projection leaves the adapter, including on the duplicate DTO.
    const inbound = normalised.message;

    const ledgerOutcome = await this.options.ledger.record({
      companyId: endpoint.companyId,
      messageId: inbound.messageId,
      channelAddress: { channel: 'sms', address: inbound.from.address },
      deliveryId: inbound.delivery.deliveryId,
      receivedAt: inbound.delivery.receivedAt,
    });
    if (ledgerOutcome.kind === 'duplicate') {
      return { kind: 'duplicate', inbound, firstReceivedAt: ledgerOutcome.firstReceivedAt };
    }

    const turn: SmsInboundTurn = {
      message: inbound,
      endpoint,
      deliveryKey: deliveryKey(inbound),
      acceptedAt: now,
    };
    const instruction: SmsReplyInstruction = await this.options.conversation.respond(turn);

    if (instruction.kind === 'no_reply') {
      return { kind: 'no_reply', inbound, reason: instruction.reason };
    }
    if (instruction.kind === 'handoff') {
      return this.handoff(turn, instruction, now);
    }

    const segmentLimit = Math.min(
      SMS_MAX_SEGMENTS,
      this.options.maxReplySegments ?? SMS_MAX_SEGMENTS,
    );
    const decision = assessOutboundReply({
      instruction,
      endpoint,
      conversationAddress: inbound.from.address,
      inboundConsent: inbound.consent,
      maxSegments: segmentLimit,
    });
    if (!decision.allowed) {
      // A consent or address refusal is a scoped decision too, and it must leave a
      // content-free record even though nothing was rendered.
      await guard.recordRefusal({
        companyId: endpoint.companyId,
        channel: 'sms',
        endpointRef: endpoint.endpointId,
        subjectRef: turn.message.messageId,
        reason: decision.block.reason === 'content_refused' ? decision.block.code : 'consent_missing',
        direction: 'outbound',
        caseId: instruction.caseId,
        at: now,
      });
      return { kind: 'blocked', inbound, block: decision.block };
    }

    return this.sendReply(turn, instruction, decision.recipient, now, segmentLimit);
  }

  /**
   * A free-text handoff summary leaves this channel towards an operator or another system, so
   * it is decided like any other outgoing text. A refused summary is withheld; the handoff
   * itself still happens, because the operator needs to know the customer needs a person.
   */
  private async handoff(
    turn: SmsInboundTurn,
    instruction: Extract<SmsReplyInstruction, { kind: 'handoff' }>,
    now: string,
  ): Promise<SmsCallbackResult> {
    const summary = instruction.summary.trim();
    const guard = this.options.guard;
    if (guard === undefined || summary.length === 0) {
      return {
        kind: 'handoff',
        inbound: turn.message,
        reason: instruction.reason,
        summary: 'Handoff requested.',
      };
    }
    const verdict = await guard.reviewContent({
      companyId: turn.endpoint.companyId,
      channel: 'sms',
      endpointRef: turn.endpoint.endpointId,
      fieldRef: `handoff:${turn.message.messageId}`,
      text: summary,
      at: now,
    });
    if (verdict.kind !== 'admit') {
      return {
        kind: 'handoff',
        inbound: turn.message,
        reason: instruction.reason,
        summary: 'Handoff requested; details are withheld.',
      };
    }
    return { kind: 'handoff', inbound: turn.message, reason: instruction.reason, summary: verdict.text };
  }

  private async recordReceipt(endpoint: SmsEndpoint, receipt: SmsProviderReceipt): Promise<SmsCallbackResult> {
    // A receipt is a delivery state, not content. The provider's free-text detail is dropped
    // so no provider sentence reaches a record, a log or an operator view.
    const notice = {
      endpoint,
      providerMessageId: receipt.providerMessageId,
      status: receipt.status,
      observedAt: receipt.observedAt,
    };
    await this.options.conversation.recordReceipt?.(notice);
    return { kind: 'receipt_recorded', notice };
  }

  private async sendReply(
    turn: SmsInboundTurn,
    instruction: Extract<SmsReplyInstruction, { kind: 'reply' }>,
    recipient: string,
    now: string,
    segmentLimit: number,
  ): Promise<SmsCallbackResult> {
    const { provider, ids } = this.options;
    const endpoint = turn.endpoint;
    const inbound = turn.message;
    const outboundMessageId = ids.messageId();
    const candidate = instruction.content.text.trim();

    // The exact text the transport would carry is decided, and its segments are measured on
    // that same text with this channel's own encoder.
    const guard = this.options.guard;
    if (guard === undefined) {
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'content_refused', detail: guardRefusalDetail('guard_scope_missing'), code: 'guard_scope_missing' },
      };
    }
    const verdict = await guard.authorizeOutbound({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      effectId: outboundMessageId,
      recipient: { channel: 'sms', address: recipient },
      text: candidate,
      measureSegments: (text) => measureSmsBody(text, segmentLimit).segments,
      endpointLimits: { smsSegments: segmentLimit },
      caseId: instruction.caseId,
      at: now,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'in_flight') {
      // One local dispatch attempt is already recorded for this effect: never resend an
      // unknown outcome automatically.
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'dispatch_not_won', detail: 'this reply was already dispatched to the provider' },
      };
    }
    if (verdict.kind === 'withhold') {
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'content_refused', detail: guardRefusalDetail(verdict.code), code: verdict.code },
      };
    }

    const finalText = verdict.text;
    const measurement = measureSmsBody(finalText, segmentLimit);
    if (!measurement.fits) {
      // The measured text grew past the ceiling between the decision and the send.
      return {
        kind: 'blocked',
        inbound,
        block: {
          reason: 'body_too_long',
          detail: 'the reply no longer fits the segment ceiling this channel sends',
          segments: measurement.segments,
          limit: segmentLimit,
        },
      };
    }

    const request = provider.planSend({
      to: recipient,
      from: endpoint.address,
      text: finalText,
      idempotencyKey: outboundMessageId,
      templateId: instruction.content.templateId,
      segments: measurement.segments,
    });

    let outcome: SmsSendOutcome;
    try {
      const response = await this.options.transport.send(request, endpoint);
      outcome = provider.interpretSendResponse(response);
    } catch {
      outcome = { kind: 'unknown', reason: 'transport' };
    }

    const status = outcome.kind === 'sent' ? 'sent' : outcome.kind === 'unknown' ? 'queued' : 'failed';
    const outbound = buildOutboundMessage({
      messageId: outboundMessageId,
      caseId: instruction.caseId,
      endpoint,
      to: { channel: 'sms', address: recipient },
      createdAt: now,
      content: { ...instruction.content, text: finalText },
      resolutionClaim: instruction.resolutionClaim,
      status,
      inReplyToMessageId: instruction.inReplyToMessageId ?? inbound.messageId,
    });

    await this.options.conversation.recordOutbound?.(turn, {
      purpose: instruction.purpose,
      outbound: {
        messageId: outboundMessageId,
        status,
        providerMessageId: outcome.kind === 'sent' ? outcome.providerMessageId : undefined,
      },
    });

    switch (outcome.kind) {
      case 'sent':
        return { kind: 'replied', inbound, outbound, providerMessageId: outcome.providerMessageId };
      case 'unknown':
        return { kind: 'reply_unknown', inbound, outbound, reason: outcome.reason };
      case 'rejected':
        return { kind: 'reply_failed', inbound, outbound, failure: { reason: outcome.reason, retryable: false } };
      case 'failed':
        return { kind: 'reply_failed', inbound, outbound, failure: { reason: outcome.reason, retryable: outcome.retryable } };
    }
  }
}

function reject(reason: SmsRejection['reason'], detail: string): SmsRejection {
  return { kind: 'rejected', reason, detail };
}

/**
 * A durable platform refusal, described without the refused message.
 *
 * The delivery identity is the provider's own opaque id, so a caller can record and
 * acknowledge the refusal, and nothing else about the body travels with it.
 */
function blockedByGuard(
  code: GuardReasonCode,
  delivery: SmsProviderMessage,
  receivedAt: string,
  decisionId?: string,
): SmsCallbackResult {
  return {
    kind: 'guard_blocked',
    delivery: { channel: 'sms', deliveryId: delivery.providerMessageId, receivedAt },
    code,
    ...(decisionId === undefined ? {} : { decisionId }),
  };
}
