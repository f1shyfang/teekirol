import { deliveryKey } from '@teekirol/shared-types';

import { measureSmsBody } from './content.js';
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
 * 4. **Normalise** — build assignment A's `inbound-message`, without a case link and
 *    without an actor: the number is contact evidence, not identity.
 * 5. **Deduplicate** — record the delivery; a repeat stops here with no case event and no
 *    second reply.
 * 6. **Respond** — hand the accepted turn to the conversation layer.
 * 7. **Assess and send** — apply the identity and consent rules, then send through the
 *    transport and report what the provider actually said.
 *
 * The conversation layer is called after the delivery is recorded, so a failure there
 * leaves an accepted delivery rather than a half-written case; it is called once per
 * accepted delivery, never for a duplicate.
 */

export interface SmsChannelWorkflowOptions extends SmsChannelDependencies {
  readonly provider: SmsProviderAdapter;
  /** Segments one reply may use. Defaults to the channel limit in `content.ts`. */
  readonly maxReplySegments?: number;
}

export class SmsChannelWorkflow {
  constructor(private readonly options: SmsChannelWorkflowOptions) {}

  async handleCallback(envelope: SmsCallbackEnvelope): Promise<SmsCallbackResult> {
    const { clock, endpoints, provider } = this.options;
    const now = clock.now();

    const endpoint = await endpoints.findByEndpointId(envelope.endpointId);
    if (endpoint === null) {
      return reject('unknown_endpoint', `no SMS endpoint is provisioned for ${JSON.stringify(envelope.endpointId)}`);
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

    const normalised = normalizeSmsInbound({
      delivery,
      endpoint,
      messageId: this.options.ids.messageId(),
      receivedAt: envelope.receivedAt,
    });
    if (normalised.kind === 'rejected') {
      return normalised.rejection;
    }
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
      return { kind: 'handoff', inbound, reason: instruction.reason, summary: instruction.summary };
    }

    const decision = assessOutboundReply({
      instruction,
      endpoint,
      conversationAddress: inbound.from.address,
      inboundConsent: inbound.consent,
      maxSegments: this.options.maxReplySegments,
    });
    if (!decision.allowed) {
      return { kind: 'blocked', inbound, block: decision.block };
    }

    return this.sendReply(turn, instruction, decision.recipient, now);
  }

  private async recordReceipt(endpoint: SmsEndpoint, receipt: SmsProviderReceipt): Promise<SmsCallbackResult> {
    const notice = {
      endpoint,
      providerMessageId: receipt.providerMessageId,
      status: receipt.status,
      observedAt: receipt.observedAt,
      detail: receipt.detail,
    };
    await this.options.conversation.recordReceipt?.(notice);
    return { kind: 'receipt_recorded', notice };
  }

  private async sendReply(
    turn: SmsInboundTurn,
    instruction: Extract<SmsReplyInstruction, { kind: 'reply' }>,
    recipient: string,
    now: string,
  ): Promise<SmsCallbackResult> {
    const { provider, ids } = this.options;
    const endpoint = turn.endpoint;
    const inbound = turn.message;
    const outboundMessageId = ids.messageId();
    const measurement = measureSmsBody(instruction.content.text, this.options.maxReplySegments);

    const request = provider.planSend({
      to: recipient,
      from: endpoint.address,
      text: instruction.content.text,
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
      content: instruction.content,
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
