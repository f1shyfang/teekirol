import type { InboundDeliveryRepository, InboundMessage, OutboundMessage } from '@teekirol/shared-types';

import { authorizeSmsConfirmation, validateConsentCapture } from './consent.js';
import { resolveAndAuthorizeCallback } from './authorization.js';
import { normalizeVoiceTranscript } from './normalize.js';
import { speakOutboundMessage, type VoiceReplyReceipt } from './reply.js';
import { redactTranscriptSegments } from './transcript.js';
import type {
  CallbackSignatureVerifier,
  ProvisionedVoiceNumberDirectory,
  SmsConfirmationAuthorization,
  SpeechOutputPort,
  SpeechToTextPort,
  VoiceCallSession,
  VoiceCallSessionRepository,
  VoiceCallbackRejectionReason,
  VoiceCallbackRequest,
  VoiceConsentInput,
  VoiceGatewayPort,
  VoiceLanguageVariant,
  VoiceProviderCodec,
  VoiceProviderEvent,
  VoiceReconnectResult,
  VoiceSessionEvent,
  VoiceSessionTransition,
  VoiceTranscriptSegment,
} from './types.js';
import { AUSTRALIAN_LANGUAGE_VARIANT, VoicePayloadError, isE164 } from './types.js';

/**
 * The Australian voice channel adapter.
 *
 * One instance serves every provisioned number: it resolves each callback to the
 * company that owns the dialled number and keeps every decision inside that company.
 * The methods below are the whole surface the composition root needs:
 *
 * | Method | Semantics |
 * |---|---|
 * | `acceptCallback` | Authenticates a provider callback, deduplicates the delivery, persists the call lifecycle (including disconnect) and returns the normalised inbound message for the case pipeline. Nothing is written before authentication. |
 * | `sendReply` | Speaks a customer reply on the originating call. Refuses an ended call instead of claiming the customer heard it. |
 * | `captureSmsConsent` | Records the explicit SMS consent captured during the call, with its evidence and agreed destination. |
 * | `authoriseSmsConfirmation` | Answers whether an SMS confirmation may be sent, and to which number. |
 * | `resolveReconnect` | Describes a previous call for a returning caller without disclosing the case. |
 * | `getCallSession` | Reads the persisted call state, for handoff context and support. |
 *
 * It never links a case (`linkVerifiedCase` belongs to C), never establishes caller
 * identity, and never converts a caller's rejection into a retry.
 */

export interface VoiceChannelLogger {
  info(event: string, detail: Record<string, unknown>): void;
  warn(event: string, detail: Record<string, unknown>): void;
  error(event: string, detail: Record<string, unknown>): void;
}

export const silentVoiceChannelLogger: VoiceChannelLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface VoiceChannelDependencies {
  /** Resolves a dialled number to its owning company and scoped credentials. */
  readonly directory: ProvisionedVoiceNumberDirectory;
  readonly codec: VoiceProviderCodec;
  readonly signatureVerifier: CallbackSignatureVerifier;
  /** Deduplicates inbound delivery, from the shared repository contracts. */
  readonly deliveries: InboundDeliveryRepository;
  readonly sessions: VoiceCallSessionRepository;
  readonly speechToText: SpeechToTextPort;
  readonly speechOutput: SpeechOutputPort;
  readonly gateway: VoiceGatewayPort;
  /** RFC 3339 timestamps. Injected so a replay is deterministic. */
  readonly clock: () => string;
  /** UUIDs for message ids and speech correlation. */
  readonly ids: () => string;
  readonly maxClockSkewSeconds?: number;
  readonly language?: VoiceLanguageVariant;
  /** Optional speech vendor voice selection. */
  readonly voiceId?: string;
  readonly logger?: VoiceChannelLogger;
}

export type VoiceCallbackOutcome =
  | {
      readonly kind: 'message_accepted';
      readonly eventId: string;
      readonly session: VoiceCallSession;
      readonly inbound: InboundMessage;
      readonly withheldSpans: number;
      readonly truncated: boolean;
      /** True when every span was withheld, so no customer intent survived redaction. */
      readonly onlyWithheldSpans: boolean;
    }
  | {
      readonly kind: 'lifecycle_recorded';
      readonly eventId: string;
      readonly session: VoiceCallSession;
      readonly lifecycle: 'call_answered' | 'call_disconnected' | 'call_failed';
    }
  | { readonly kind: 'duplicate'; readonly eventId: string; readonly firstReceivedAt: string }
  | {
      readonly kind: 'ignored';
      readonly eventId: string;
      readonly session: VoiceCallSession;
      readonly reason: 'stale_after_disconnect' | 'out_of_order';
    }
  | {
      readonly kind: 'transcription_failed';
      readonly eventId: string;
      readonly session: VoiceCallSession | null;
      readonly detail: string;
    }
  | {
      readonly kind: 'invalid_event';
      readonly eventId: string | null;
      readonly reason:
        | 'unparsable_payload'
        | 'invalid_call_reference'
        | 'transcript_empty'
        | 'consent_invalid'
        | 'normalized_message_invalid';
      readonly detail: string;
    }
  | { readonly kind: 'rejected'; readonly reason: VoiceCallbackRejectionReason; readonly detail: string };

export class VoiceChannelAdapter {
  private readonly logger: VoiceChannelLogger;
  private readonly language: VoiceLanguageVariant;

  constructor(private readonly deps: VoiceChannelDependencies) {
    this.logger = deps.logger ?? silentVoiceChannelLogger;
    this.language = deps.language ?? AUSTRALIAN_LANGUAGE_VARIANT;
  }

  /**
   * Handles one provider callback.
   *
   * Steps, in order: parse the untrusted body, resolve and authorise the dialled
   * number, reject what does not match, deduplicate the delivery, resolve speech to
   * text when the provider sent audio, apply the lifecycle event to the persisted call,
   * and only then build the inbound message for the case pipeline.
   *
   * A rejected callback writes nothing: no delivery record, no session, no audit.
   */
  async acceptCallback(request: VoiceCallbackRequest): Promise<VoiceCallbackOutcome> {
    let event: VoiceProviderEvent;
    try {
      event = this.deps.codec.parse(request.rawBody);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'the provider body could not be parsed';
      const payloadReason = error instanceof VoicePayloadError ? error.reason : 'unparsable_payload';
      this.logger.warn('voice.callback_invalid', { reason: payloadReason, detail });
      return {
        kind: 'invalid_event',
        eventId: null,
        reason: payloadFailureReason(payloadReason),
        detail,
      };
    }

    const { authorization } = await resolveAndAuthorizeCallback({
      directory: this.deps.directory,
      verifier: this.deps.signatureVerifier,
      request,
      event,
      ...(this.deps.maxClockSkewSeconds === undefined ? {} : { maxClockSkewSeconds: this.deps.maxClockSkewSeconds }),
    });
    if (authorization.kind === 'rejected') {
      this.logger.warn('voice.callback_rejected', {
        reason: authorization.reason,
        detail: authorization.detail,
        eventId: event.eventId,
      });
      return { kind: 'rejected', reason: authorization.reason, detail: authorization.detail };
    }

    if (!isE164(event.call.fromNumber)) {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'invalid_call_reference',
        detail: 'the caller number is not E.164',
      };
    }

    const messageId = this.deps.ids();
    const delivery = await this.deps.deliveries.recordDelivery({
      companyId: authorization.companyId,
      messageId,
      subscription: {
        channel: 'voice',
        address: event.call.fromNumber,
        deliveryId: event.eventId,
        receivedAt: request.receivedAt,
      },
    });
    if (delivery.kind === 'duplicate') {
      this.logger.info('voice.callback_duplicate', {
        eventId: event.eventId,
        firstReceivedAt: delivery.firstReceivedAt,
      });
      return { kind: 'duplicate', eventId: event.eventId, firstReceivedAt: delivery.firstReceivedAt };
    }

    const scope = {
      companyId: authorization.companyId,
      numberId: authorization.numberId,
      callId: event.call.callId,
      callerNumber: event.call.fromNumber,
      toNumber: authorization.toNumber,
      eventId: event.eventId,
      sequence: event.sequence,
      occurredAt: event.occurredAt,
    };

    if (event.kind === 'call_answered' || event.kind === 'call_disconnected' || event.kind === 'call_failed') {
      const sessionEvent: VoiceSessionEvent = {
        ...scope,
        kind: event.kind,
        ...(event.kind === 'call_disconnected' ? { disconnectReason: event.reason } : {}),
        ...(event.kind === 'call_failed' ? { disconnectReason: failureReason(event.reason) } : {}),
        ...(event.consent === undefined ? {} : { reportedConsent: event.consent }),
      };
      const transition = await this.deps.sessions.applyEvent(sessionEvent);
      const outcome = this.lifecycleOutcome(event, transition);
      this.logger.info('voice.callback_lifecycle', {
        eventId: event.eventId,
        kind: event.kind,
        callState: outcome.kind === 'ignored' ? outcome.reason : sessionStateOf(transition),
      });
      return outcome;
    }

    const transcripts = await this.resolveTranscript(event, authorization);
    if (transcripts.kind === 'failed') {
      const transition = await this.deps.sessions.applyEvent({ ...scope, kind: 'speech_transcript' });
      return {
        kind: 'transcription_failed',
        eventId: event.eventId,
        session: sessionFromTransition(transition),
        detail: transcripts.detail,
      };
    }

    const redacted = redactTranscriptSegments(transcripts.segments);
    const transition = await this.deps.sessions.applyEvent({
      ...scope,
      kind: 'speech_transcript',
      segments: redacted.segments,
      ...(event.consent === undefined ? {} : { reportedConsent: event.consent }),
    });

    const ignored = this.rejectedTransition(event.eventId, transition);
    if (ignored !== null) return ignored;

    const session = sessionFromTransition(transition);
    if (session === null) {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'normalized_message_invalid',
        detail: 'the call session disappeared while the message was being built',
      };
    }

    const normalized = normalizeVoiceTranscript({
      event,
      authorization,
      request,
      messageId,
      provider: this.deps.codec.provider,
      segments: redacted.segments,
    });
    if (normalized.kind === 'invalid') {
      this.logger.warn('voice.message_invalid', {
        eventId: event.eventId,
        reason: normalized.reason,
        detail: normalized.detail,
      });
      return { kind: 'invalid_event', eventId: event.eventId, reason: normalized.reason, detail: normalized.detail };
    }

    this.logger.info('voice.message_accepted', {
      eventId: event.eventId,
      messageId: normalized.message.messageId,
      withheldSpans: normalized.withheldSpans,
      truncated: normalized.truncated,
    });
    return {
      kind: 'message_accepted',
      eventId: event.eventId,
      session,
      inbound: normalized.message,
      withheldSpans: normalized.withheldSpans,
      truncated: normalized.truncated,
      onlyWithheldSpans: normalized.onlyWithheldSpans,
    };
  }

  /**
   * Speaks `outbound` on `callId`.
   *
   * The session is read by company and call id, so a reply for one company can never
   * reach another company's call. A call that is persisted as ended returns
   * `call_ended` and nothing is synthesised or played.
   */
  async sendReply(outbound: OutboundMessage, callId: string): Promise<VoiceReplyReceipt> {
    const session = await this.deps.sessions.findById(outbound.companyId, callId);
    if (session === null) {
      return { status: 'unknown_call', callId, messageId: outbound.messageId };
    }
    return speakOutboundMessage({
      outbound,
      session,
      speechOutput: this.deps.speechOutput,
      gateway: this.deps.gateway,
      language: this.language,
      ...(this.deps.voiceId === undefined ? {} : { voiceId: this.deps.voiceId }),
    });
  }

  /**
   * Records explicit SMS consent captured during the call.
   *
   * Throws `VoiceConsentError` when the capture cannot support its status — a grant
   * without explicit verbal confirmation, without a consent id or without the agreed
   * destination is refused rather than stored.
   */
  async captureSmsConsent(input: VoiceConsentInput): Promise<VoiceSessionTransition> {
    const consent = validateConsentCapture(input);
    return this.deps.sessions.recordConsent({
      companyId: input.companyId,
      callId: input.callId,
      consent,
    });
  }

  /** Whether an SMS confirmation may be sent for this call, and to which number. */
  async authoriseSmsConfirmation(input: {
    readonly companyId: string;
    readonly callId: string;
  }): Promise<SmsConfirmationAuthorization> {
    const session = await this.deps.sessions.findById(input.companyId, input.callId);
    return authorizeSmsConfirmation(session);
  }

  /**
   * Describes the most recent call from this number to a caller who dialled again.
   *
   * It returns whether a case is linked, never which case: verification decides what
   * is disclosed next, so a shared handset cannot retrieve the case from the phone
   * number.
   */
  async resolveReconnect(input: {
    readonly companyId: string;
    readonly callerNumber: string;
  }): Promise<VoiceReconnectResult> {
    const session = await this.deps.sessions.findLatestForCaller(input.companyId, input.callerNumber);
    if (session === null) return { kind: 'no_prior_call' };
    return {
      kind: 'prior_call',
      callId: session.callId,
      callerNumber: session.callerNumber,
      state: session.state,
      disconnectedAt: session.disconnect?.at ?? null,
      hasLinkedCase: session.caseId !== null,
      requiresVerification: true,
    };
  }

  /** The persisted call state, for handoff context and support tooling. */
  async getCallSession(companyId: string, callId: string): Promise<VoiceCallSession | null> {
    return this.deps.sessions.findById(companyId, callId);
  }

  private async resolveTranscript(
    event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>,
    authorization: { companyId: string; numberId: string },
  ): Promise<
    { readonly kind: 'segments'; readonly segments: readonly VoiceTranscriptSegment[] } | { readonly kind: 'failed'; readonly detail: string }
  > {
    if (event.kind === 'speech_transcript') {
      return { kind: 'segments', segments: event.segments };
    }
    const transcription = await this.deps.speechToText.transcribe({
      companyId: authorization.companyId,
      numberId: authorization.numberId,
      callId: event.call.callId,
      language: this.language,
      audio: event.audio,
      offsetMs: event.offsetMs,
      correlationId: this.deps.ids(),
    });
    if (transcription.status !== 'ok') {
      this.logger.warn('voice.transcription_failed', {
        eventId: event.eventId,
        detail: transcription.detail,
      });
      return { kind: 'failed', detail: transcription.detail };
    }
    return {
      kind: 'segments',
      segments: [
        {
          text: transcription.text,
          offsetMs: event.offsetMs,
          final: transcription.isFinal,
          sensitivity: 'content',
        },
      ],
    };
  }

  private lifecycleOutcome(
    event: Extract<VoiceProviderEvent, { kind: 'call_answered' | 'call_disconnected' | 'call_failed' }>,
    transition: VoiceSessionTransition,
  ): VoiceCallbackOutcome {
    const ignored = this.rejectedTransition(event.eventId, transition);
    if (ignored !== null) return ignored;
    const session = sessionFromTransition(transition);
    if (session === null) {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'invalid_call_reference',
        detail: 'the call session could not be created',
      };
    }
    return { kind: 'lifecycle_recorded', eventId: event.eventId, session, lifecycle: event.kind };
  }

  /** Maps a session transition that did not advance the record. */
  private rejectedTransition(eventId: string, transition: VoiceSessionTransition): VoiceCallbackOutcome | null {
    switch (transition.kind) {
      case 'applied':
        return null;
      case 'duplicate':
        return { kind: 'duplicate', eventId, firstReceivedAt: transition.session.updatedAt };
      case 'out_of_order':
        return { kind: 'ignored', eventId, reason: 'out_of_order', session: transition.session };
      case 'ignored_after_disconnect':
        return { kind: 'ignored', eventId, reason: 'stale_after_disconnect', session: transition.session };
      case 'not_found':
        return {
          kind: 'invalid_event',
          eventId,
          reason: 'invalid_call_reference',
          detail: 'the call session does not exist',
        };
    }
  }
}

function payloadFailureReason(
  reason: VoicePayloadError['reason'],
): Extract<VoiceCallbackOutcome, { kind: 'invalid_event' }>['reason'] {
  switch (reason) {
    case 'invalid_consent':
      return 'consent_invalid';
    case 'invalid_call_reference':
      return 'invalid_call_reference';
    default:
      return 'unparsable_payload';
  }
}

function sessionFromTransition(transition: VoiceSessionTransition): VoiceCallSession | null {
  return transition.kind === 'not_found' ? null : transition.session;
}

function sessionStateOf(transition: VoiceSessionTransition): string {
  return transition.kind === 'not_found' ? 'missing' : transition.session.state;
}

function failureReason(reason: Extract<VoiceProviderEvent, { kind: 'call_failed' }>['reason']) {
  switch (reason) {
    case 'provider_timeout':
      return 'provider_timeout' as const;
    case 'transport':
      return 'network_drop' as const;
    case 'provider_error':
      return 'provider_error' as const;
  }
}

