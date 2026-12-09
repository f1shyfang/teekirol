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
 * | `guard_unavailable` | 503 | The guard is missing, unreachable or could not record a refusal. Nothing was claimed, decided or handed to speech-to-text, so the provider should retry. |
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
    if (payload.kind === 'unavailable') {
      // Nothing was parsed, authenticated or written: the body the provider signed was not
      // bounded by the callback host, or it broke the cap or encoding this endpoint accepts.
      this.logger.warn('voice.callback_without_bounded_body', { code: payload.code });
      return { statusCode: payload.statusCode, body: { status: 'invalid_request', code: payload.code } };
    }

    const receivedAt = this.clock();
    const callback: VoiceCallbackRequest = toVoiceCallbackRequest({
      request,
      rawBody: payload.rawBody,
      receivedAt,
    });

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
        case 'envelope_refused':
          // The signed original is past the cap in force for this tenant. The refusal is
          // durable and scoped, so the provider is answered rather than asked to retry the same
          // oversized body; nothing was transcribed and no session state moved.
          return {
            statusCode: 413,
            body: { status: 'refused', eventId: outcome.eventId, code: outcome.code },
          };
        case 'guard_unavailable':
          // No durable decision committed, so the callback is not acknowledged: the provider
          // is asked to retry rather than the content being dropped.
          return { statusCode: 503, body: { status: 'retry' } };
        case 'callback_body_rejected': {
          // The adapter refused the envelope itself: too large, an encoding this process does
          // not implement, or bytes that are not UTF-8. Nothing was parsed or written.
          const statusCode =
            outcome.reason === 'body_too_large'
              ? 413
              : outcome.reason === 'unsupported_encoding'
                ? 415
                : 400;
          return { statusCode, body: { status: 'invalid_request', reason: outcome.reason } };
        }
        case 'invalid_event':
          return {
            statusCode: 422,
            body: { status: 'invalid_event', reason: outcome.reason, detail: outcome.detail },
          };
        case 'rejected':
          return { statusCode: 401, body: { status: 'unauthorized' } };
      }
    } catch {
      // A fixed code only: an exception from a codec, an authorizer or a store can quote a
      // provider payload, an asset id or a transcript, and none of that belongs in a log or a
      // response body. The provider retries, because nothing durable was acknowledged.
      this.logger.error('voice.callback_failed', { code: 'callback_handler_failed' });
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
