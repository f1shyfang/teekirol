import type { ChannelContentGuard } from '@teekirol/guardrails';
import { guardRefusalDetail } from '@teekirol/guardrails';
import type {
  GuardReasonCode,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
} from '@teekirol/shared-types';

import { authorizeSmsConfirmation, validateConsentCapture } from './consent.js';
import { resolveAndAuthorizeCallback } from './authorization.js';
import { normalizeVoiceTranscript } from './normalize.js';
import { assertVoiceReplyScope, speakOutboundMessage, type VoiceReplyReceipt } from './reply.js';
import { joinSpokenText, redactTranscriptSegments, REDACTED_SPEECH } from './transcript.js';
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
 *
 * The platform guard sits around the speech path:
 *
 * - audio is authorised and bounded *before* any speech-to-text call, so an oversized or
 *   unauthorised recording never reaches a vendor;
 * - whole verification-response spans are withheld before the spoken text is joined, and
 *   that transform is recorded even when the turn then terminates;
 * - the *complete* joined turn is decided before the contract truncates it, and only the
 *   sanitized projection is composed into the message;
 * - a turn that contains nothing but withheld spans never reaches the assistant;
 * - the exact reply text is decided immediately before synthesis and speech.
 *
 * Raw audio and provider transcription stay transient: nothing here logs a payload, a
 * transcript or a provider sentence.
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
  /**
   * The platform content guard. An adapter without one withholds every transcript and
   * every spoken reply rather than handling unchecked speech.
   */
  readonly guard?: ChannelContentGuard;
  /** Largest recording this channel will transcribe. Default 120000 ms. */
  readonly maxAudioDurationMs?: number;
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
  /**
   * The turn was authenticated and recorded but withheld: only verification responses were
   * spoken, or the platform refused the joined text. Nothing reaches the assistant.
   */
  | {
      readonly kind: 'withheld';
      readonly eventId: string;
      readonly session: VoiceCallSession;
      readonly code: GuardReasonCode;
      readonly decisionId?: string;
    }
  /** No durable commit for the decision: retry, and never hand the turn to the assistant. */
  | { readonly kind: 'guard_unavailable'; readonly eventId: string; readonly session: VoiceCallSession | null }
  | {
      readonly kind: 'invalid_event';
      readonly eventId: string | null;
      readonly reason:
        | 'unparsable_payload'
        | 'invalid_call_reference'
        | 'transcript_empty'
        | 'consent_invalid'
        | 'normalized_message_invalid'
        | 'audio_too_large';
      readonly detail: string;
    }
  | { readonly kind: 'rejected'; readonly reason: VoiceCallbackRejectionReason; readonly detail: string };

export class VoiceChannelAdapter {
  private readonly logger: VoiceChannelLogger;
  private readonly language: VoiceLanguageVariant;
  private readonly maxAudioDurationMs: number;

  constructor(private readonly deps: VoiceChannelDependencies) {
    this.logger = deps.logger ?? silentVoiceChannelLogger;
    this.language = deps.language ?? AUSTRALIAN_LANGUAGE_VARIANT;
    this.maxAudioDurationMs = deps.maxAudioDurationMs ?? 120_000;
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
      const payloadReason = error instanceof VoicePayloadError ? error.reason : 'unparsable_payload';
      // A provider body is untrusted content: the log records the typed reason only.
      this.logger.warn('voice.callback_invalid', { reason: payloadReason });
      return {
        kind: 'invalid_event',
        eventId: null,
        reason: payloadFailureReason(payloadReason),
        detail: 'the provider body could not be read',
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
      // A lifecycle event carries no customer content, so the delivery is claimed before the
      // transition: a repeat must not apply the same call state twice.
      const duplicate = await this.claimDelivery(authorization, event, request, messageId);
      if (duplicate !== null) return duplicate;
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

    // A content-bearing event is *not* claimed here. Its delivery is claimed only once the
    // content has been decided, because a claimed delivery is what makes the provider's retry
    // a duplicate: claiming first would burn the only replay of a recording the platform has
    // not yet checked, and an unavailable decision would lose the turn for good.

    // Bound and authorise the recording before any speech-to-text call. Raw audio is
    // transient and is never logged, stored or passed to an unauthorised vendor.
    if (event.kind === 'speech_audio') {
      const duration = event.audio.durationMs;
      if (duration !== undefined && duration > this.maxAudioDurationMs) {
        return {
          kind: 'invalid_event',
          eventId: event.eventId,
          reason: 'audio_too_large',
          detail: 'the recording is longer than this channel transcribes',
        };
      }
    }

    const transcripts = await this.resolveTranscript(event, authorization);
    if (transcripts.kind === 'failed') {
      // Nothing was heard, so nothing content-bearing is accepted: the delivery stays
      // unclaimed and the recording can be transcribed again later. The reason is fixed copy,
      // never the vendor's own sentence about the audio.
      const transition = await this.deps.sessions.applyEvent({ ...scope, kind: 'speech_transcript' });
      return {
        kind: 'transcription_failed',
        eventId: event.eventId,
        session: sessionFromTransition(transition),
        detail: 'the recording could not be transcribed; no transcript is queued',
      };
    }

    const redacted = redactTranscriptSegments(transcripts.segments);

    // The whole-segment withholding is a transform that happened, so it is recorded even if
    // this turn is then refused or ends as verification-only. The record carries a reason,
    // never the withheld words.
    if (redacted.withheldSpans > 0) {
      await this.deps.guard?.recordRefusal({
        companyId: authorization.companyId,
        channel: 'voice',
        endpointRef: authorization.numberId,
        subjectRef: `${event.eventId}:verification_spans`,
        reason: 'verification_secret',
        direction: 'inbound',
        at: request.receivedAt,
      });
    }

    // The *complete* joined turn is decided before the contract limit truncates it. Nothing
    // reaches the persisted transcript until the decision admits it.
    const joined = joinSpokenText(redacted.segments);
    const guard = this.deps.guard;
    if (guard === undefined) {
      // A deployment without a guard is a permanent fault, not a transient one: the delivery
      // is claimed so the provider stops retrying, and the turn is withheld.
      const duplicate = await this.claimDelivery(authorization, event, request, messageId);
      if (duplicate !== null) return duplicate;
      return this.withheld(event, authorization, request, 'guard_scope_missing');
    }
    if (joined.length === 0) {
      const duplicate = await this.claimDelivery(authorization, event, request, messageId);
      if (duplicate !== null) return duplicate;
      const transition = await this.deps.sessions.applyEvent({ ...scope, kind: 'speech_transcript' });
      const ignored = this.rejectedTransition(event.eventId, transition);
      if (ignored !== null) return ignored;
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'transcript_empty',
        detail: 'the event carried no speech',
      };
    }

    const verdict = await guard.admitInbound({
      companyId: authorization.companyId,
      channel: 'voice',
      endpointRef: authorization.numberId,
      eventId: event.eventId,
      text: joined,
      at: request.receivedAt,
    });
    if (verdict.kind === 'unavailable') {
      // No durable decision committed and the delivery was never claimed: the provider retries
      // the same event and the recording is decided again rather than lost.
      return {
        kind: 'guard_unavailable',
        eventId: event.eventId,
        session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
      };
    }
    if (verdict.kind === 'refuse') {
      // The refusal is durable, so the delivery is claimed and acknowledged; the refused words
      // are never written to the session, the case or the assistant.
      const duplicate = await this.claimDelivery(authorization, event, request, messageId);
      if (duplicate !== null) return duplicate;
      return {
        kind: 'withheld',
        eventId: event.eventId,
        session:
          (await this.deps.sessions.findById(authorization.companyId, event.call.callId)) ??
          (await this.emptySession(event, authorization, request)),
        code: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }

    // The content is decided and check-pointed; only now does the delivery become accepted, so
    // a repeat of this event is a duplicate rather than a second transcript.
    const duplicate = await this.claimDelivery(authorization, event, request, messageId);
    if (duplicate !== null) return duplicate;

    // Only the admitted projection is persisted. A masked turn becomes one final span of the
    // sanitized text; a clean turn keeps its own spans, so the transcript still lines up with
    // the audio timeline.
    const storedSegments = verdict.redacted
      ? [{ text: verdict.text, offsetMs: 0, final: true, sensitivity: 'content' as const }]
      : redacted.segments;

    const transition = await this.deps.sessions.applyEvent({
      ...scope,
      kind: 'speech_transcript',
      segments: storedSegments,
      ...(event.consent === undefined ? {} : { reportedConsent: event.consent }),
    });
    const ignored = this.rejectedTransition(event.eventId, transition);
    if (ignored !== null) return ignored;
    const session = sessionFromTransition(transition);
    if (session === null) {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'invalid_call_reference',
        detail: 'the call session disappeared while the message was being built',
      };
    }

    // A verification-only turn must not reach the assistant, even though the marker text was
    // admitted: there is no customer intent left to act on.
    if (isVerificationOnly(storedSegments)) {
      return { kind: 'withheld', eventId: event.eventId, session, code: 'verification_secret' };
    }

    const normalized = normalizeVoiceTranscript({
      event,
      authorization,
      request,
      messageId,
      provider: this.deps.codec.provider,
      segments: storedSegments,
    });
    if (normalized.kind === 'invalid') {
      this.logger.warn('voice.message_invalid', { eventId: event.eventId, reason: normalized.reason });
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: normalized.reason,
        detail: normalized.detail,
      };
    }

    this.logger.info('voice.message_accepted', {
      eventId: event.eventId,
      messageId: normalized.message.messageId,
      withheldSpans: redacted.withheldSpans,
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
   * Claims the provider delivery for this event.
   *
   * A `duplicate` means the delivery was already accepted, so the caller returns it and
   * writes nothing again. Returning `null` means this callback owns the event.
   */
  private async claimDelivery(
    authorization: { readonly companyId: string },
    event: VoiceProviderEvent,
    request: VoiceCallbackRequest,
    messageId: string,
  ): Promise<Extract<VoiceCallbackOutcome, { kind: 'duplicate' }> | null> {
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
    if (delivery.kind !== 'duplicate') return null;
    this.logger.info('voice.callback_duplicate', {
      eventId: event.eventId,
      firstReceivedAt: delivery.firstReceivedAt,
    });
    return { kind: 'duplicate', eventId: event.eventId, firstReceivedAt: delivery.firstReceivedAt };
  }

  /** A withheld turn with no guard: the call state is read, never invented. */
  private async withheld(
    event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>,
    authorization: { companyId: string; numberId: string; toNumber: string },
    request: VoiceCallbackRequest,
    code: GuardReasonCode,
  ): Promise<VoiceCallbackOutcome> {
    const session =
      (await this.deps.sessions.findById(authorization.companyId, event.call.callId)) ??
      (await this.emptySession(event, authorization, request));
    return { kind: 'withheld', eventId: event.eventId, session, code };
  }

  /** The call state a transcript event would belong to when no speech was persisted. */
  private async emptySession(
    event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>,
    authorization: { companyId: string; numberId: string; toNumber: string },
    request: VoiceCallbackRequest,
  ): Promise<VoiceCallSession> {
    return {
      companyId: authorization.companyId,
      callId: event.call.callId,
      numberId: authorization.numberId,
      callerNumber: event.call.fromNumber,
      toNumber: authorization.toNumber,
      state: 'active',
      startedAt: request.receivedAt,
      updatedAt: request.receivedAt,
      lastSequence: event.sequence,
      lastEventId: event.eventId,
      transcript: [],
      reportedConsent: null,
      smsConsent: null,
      disconnect: null,
      caseId: null,
      verificationId: null,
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

    // A reply for another company, channel or number is a programming error, not a policy
    // decision, so the scope check stays first and throws.
    assertVoiceReplyScope(outbound, session);

    // The exact text that would be synthesised and spoken is decided before either vendor is
    // called, and the recipient is bound to the caller this session belongs to.
    const guard = this.deps.guard;
    if (guard === undefined) {
      return { status: 'withheld', callId, messageId: outbound.messageId, code: 'guard_scope_missing' };
    }
    const verdict = await guard.authorizeOutbound({
      companyId: session.companyId,
      channel: 'voice',
      endpointRef: session.numberId,
      effectId: outbound.messageId,
      recipient: { channel: 'voice', address: session.callerNumber },
      text: outbound.content.text,
      at: this.deps.clock(),
    });
    if (verdict.kind === 'unavailable') {
      return { status: 'guard_unavailable', callId, messageId: outbound.messageId };
    }
    if (verdict.kind === 'withhold') {
      return {
        status: 'withheld',
        callId,
        messageId: outbound.messageId,
        code: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }
    if (verdict.kind === 'in_flight') {
      // One dispatch attempt was already recorded for this reply: never speak a second copy.
      return {
        status: 'withheld',
        callId,
        messageId: outbound.messageId,
        code: 'replay_conflict',
        decisionId: verdict.decisionId,
      };
    }

    return speakOutboundMessage({
      outbound: { ...outbound, content: { ...outbound.content, text: verdict.text } },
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
    { readonly kind: 'segments'; readonly segments: readonly VoiceTranscriptSegment[] } | { readonly kind: 'failed' }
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
      // The vendor's own sentence about the recording is dropped: a transcription detail can
      // quote what was heard, and it is neither returned nor logged.
      this.logger.warn('voice.transcription_failed', { eventId: event.eventId, status: transcription.status });
      return { kind: 'failed' };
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

/** True when every spoken span was replaced by the verification marker. */
function isVerificationOnly(segments: readonly { readonly text: string }[]): boolean {
  return segments.length > 0 && segments.every((segment) => segment.text === REDACTED_SPEECH);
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
