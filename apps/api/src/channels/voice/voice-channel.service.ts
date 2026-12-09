import type {
  SmsConfirmationAuthorization,
  VoiceCallbackRequest,
  VoiceChannelAdapter,
  VoiceChannelLogger,
  VoiceReconnectResult,
  VoiceReplyReceipt,
  VoiceCallSession,
  VoiceConsentInput,
  VoiceSessionTransition,
} from '@teekirol/integrations/channels/voice';
import { silentVoiceChannelLogger } from '@teekirol/integrations/channels/voice';
import type { OutboundMessage } from '@teekirol/shared-types';

import { extractCallbackPayload, toVoiceCallbackRequest, type VoiceHttpRequest } from './voice-http.js';

/**
 * The HTTP-facing voice channel service.
 *
 * It turns a provider callback into a normalised inbound message for the case pipeline
 * and answers the provider in a way that is safe to retry:
 *
 * | Outcome | Status | Why |
 * |---|---|---|
 * | `message_accepted` | 202 | The message is queued for the case pipeline; the provider should not resend. |
 * | `lifecycle_recorded` | 200 | Call state changed; nothing to process. |
 * | `duplicate` | 200 | A repeated delivery is acknowledged and ignored, so a retry cannot create a second event. |
 * | `ignored` | 200 | Reordered or post-disconnect event; the persisted record already decided. |
 * | `transcription_failed` | 200 | The recording was accepted but nothing was heard; the call continues. |
 * | `withheld` | 200 | The turn was recorded but the platform withheld it; nothing reaches the assistant. |
 * | `guard_unavailable` | 503 | No durable decision committed, so the provider should retry. |
 * | `invalid_event` | 422 | Authenticated, but the event cannot be used. |
 * | `rejected` | 401 | Not provably from the provider. The body carries no reason, so an unauthenticated caller learns nothing about which numbers exist. |
 *
 * Nothing in this service retries a write, links a case or establishes identity: the
 * case pipeline owns those steps, and the voice channel only reports what happened on
 * the call.
 */

export interface VoiceCallbackHttpResult {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;
}

export interface VoiceChannelServiceOptions {
  readonly logger?: VoiceChannelLogger;
  /** RFC 3339 clock for the delivery time recorded on the callback. */
  readonly clock?: () => string;
}

export class VoiceChannelService {
  private readonly logger: VoiceChannelLogger;
  private readonly clock: () => string;

  constructor(
    private readonly adapter: VoiceChannelAdapter,
    options: VoiceChannelServiceOptions = {},
  ) {
    this.logger = options.logger ?? silentVoiceChannelLogger;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /** Handles `POST /channels/voice/callback`. */
  async handleCallback(request: VoiceHttpRequest): Promise<VoiceCallbackHttpResult> {
    const payload = extractCallbackPayload(request);
    if (payload.kind === 'missing') {
      this.logger.warn('voice.callback_without_body', {});
      return { statusCode: 400, body: { status: 'invalid_request' } };
    }
    if (payload.kind === 'reserialised') {
      this.logger.warn('voice.callback_without_raw_body', {
        detail: 'the app did not expose the raw body; a signature mismatch is likely',
      });
    }

    const receivedAt = this.clock();
    const callback: VoiceCallbackRequest = toVoiceCallbackRequest({ request, payload, receivedAt });

    try {
      const outcome = await this.adapter.acceptCallback(callback);
      switch (outcome.kind) {
        case 'message_accepted':
          return {
            statusCode: 202,
            body: {
              status: 'accepted',
              eventId: outcome.eventId,
              messageId: outcome.inbound.messageId,
              callState: outcome.session.state,
              withheldSpans: outcome.withheldSpans,
              transcriptTruncated: outcome.truncated,
            },
          };
        case 'lifecycle_recorded':
          return {
            statusCode: 200,
            body: { status: 'recorded', eventId: outcome.eventId, lifecycle: outcome.lifecycle, callState: outcome.session.state },
          };
        case 'duplicate':
          return { statusCode: 200, body: { status: 'duplicate', eventId: outcome.eventId } };
        case 'ignored':
          return {
            statusCode: 200,
            body: { status: 'ignored', eventId: outcome.eventId, reason: outcome.reason, callState: outcome.session.state },
          };
        case 'transcription_failed':
          return { statusCode: 200, body: { status: 'speech_unavailable', eventId: outcome.eventId } };
        case 'withheld':
          // The turn is recorded but only placeholders or a refused body survived: nothing
          // reaches the assistant, and the provider is acknowledged for a terminal refusal.
          return {
            statusCode: 200,
            body: { status: 'withheld', eventId: outcome.eventId, callState: outcome.session.state },
          };
        case 'guard_unavailable':
          // No durable decision committed, so the callback is not acknowledged: the provider
          // is asked to retry rather than the content being dropped.
          return { statusCode: 503, body: { status: 'retry' } };
        case 'invalid_event':
          return {
            statusCode: 422,
            body: { status: 'invalid_event', reason: outcome.reason, detail: outcome.detail },
          };
        case 'rejected':
          return { statusCode: 401, body: { status: 'unauthorized' } };
      }
    } catch (error) {
      this.logger.error('voice.callback_failed', {
        detail: error instanceof Error ? error.message : 'the callback handler threw',
      });
      return { statusCode: 500, body: { status: 'error' } };
    }
  }

  /**
   * Speaks a reply on the call that produced it.
   *
   * The composition root calls this for a message on the voice channel. A
   * `call_ended` receipt is the moment to consider another channel, and an SMS copy
   * needs `authoriseSmsConfirmation` to have allowed it.
   */
  async sendReply(outbound: OutboundMessage, callId: string): Promise<VoiceReplyReceipt> {
    return this.adapter.sendReply(outbound, callId);
  }

  /**
   * Records the explicit SMS consent captured during the call.
   *
   * In-process only: consent comes from the conversation that asked for it, never from
   * caller ID and never from an HTTP route.
   */
  async captureSmsConsent(input: VoiceConsentInput): Promise<VoiceSessionTransition> {
    return this.adapter.captureSmsConsent(input);
  }

  /**
   * Whether an SMS confirmation may be sent for this call, and to which number.
   *
   * In-process only: this is not a route, because it answers with a customer's agreed
   * destination and must not be reachable without the caller's own authorisation.
   */
  async authoriseSmsConfirmation(input: {
    readonly companyId: string;
    readonly callId: string;
  }): Promise<SmsConfirmationAuthorization> {
    return this.adapter.authoriseSmsConfirmation(input);
  }

  /** A returning caller's previous call, without disclosing the case behind it. */
  async resolveReconnect(input: {
    readonly companyId: string;
    readonly callerNumber: string;
  }): Promise<VoiceReconnectResult> {
    return this.adapter.resolveReconnect(input);
  }

  /** Persisted call state, for handoff context once an operator has the case. */
  async getCallSession(companyId: string, callId: string): Promise<VoiceCallSession | null> {
    return this.adapter.getCallSession(companyId, callId);
  }
}
