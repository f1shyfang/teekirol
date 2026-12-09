import type { ChannelContentGuard } from '@teekirol/guardrails';
import {
  deterministicGuardId,
  guardRefusalDetail,
  outboundProjectionFields,
  projectClaimedMessage,
} from '@teekirol/guardrails';
import type {
  GuardInboundDeliveryFacts,
  GuardReasonCode,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
} from '@teekirol/shared-types';

import {
  CALLBACK_BODY_MAX_BYTES,
  checkCallbackBody,
  resolveCallbackBodyCap,
  type CallbackBodyFailure,
} from '../../http/callback-body.js';
import { authorizeSmsConfirmation, validateConsentCapture } from './consent.js';
import { resolveAndAuthorizeCallback } from './authorization.js';
import { normalizeVoiceTranscript } from './normalize.js';
import {
  assertVoiceReplyScope,
  sameVoiceCaseAuthority,
  speakOutboundMessage,
  voiceCaseAuthority,
  type VoiceNeutralPromptReceipt,
  type VoiceReplyReceipt,
} from './reply.js';
import { isTerminalCallState } from './session.js';
import {
  joinSpokenCandidate,
  onlyWithheldSpans,
  onlyWithheldText,
  redactTranscriptSegments,
  spokenCandidateCodeUnits,
  withheldSpanCount,
} from './transcript.js';
import type {
  CallbackSignatureVerifier,
  ProvisionedVoiceNumberDirectory,
  SpeechAudioAuthorizer,
  SmsConfirmationAuthorization,
  SpeechAudioFormat,
  SpeechOutputPort,
  SpeechToTextPort,
  VoiceCallSession,
  VoiceCallSessionRepository,
  VoiceCallbackRejectionReason,
  VoiceCallbackRequest,
  VoiceConsentInput,
  VoiceCaseAuthority,
  VoiceNeutralPrompt,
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

/**
 * Fixed copy for a recording this deployment will not transcribe.
 *
 * The authorizer's own sentence is deliberately absent: it can name an asset, a number or a call,
 * and it is neither returned to the provider nor written to a log.
 */
const UNAUTHORIZED_AUDIO_DETAIL: Readonly<
  Record<'audio_not_authorized' | 'unsupported_audio' | 'audio_too_large', string>
> = {
  audio_not_authorized: 'the recording is not authorised for this call',
  unsupported_audio: 'the recording format is not supported',
  audio_too_large: 'the recording is longer than this channel transcribes',
};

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
  /**
   * Authorises the exact recording before speech-to-text. A deployment that omits it
   * transcribes nothing: every audio event is refused rather than handed to a vendor.
   */
  readonly speechAudio?: SpeechAudioAuthorizer;
  readonly speechOutput: SpeechOutputPort;
  readonly gateway: VoiceGatewayPort;
  /** RFC 3339 timestamps. Injected so a replay is deterministic. */
  readonly clock: () => string;
  /** UUIDs for message ids and speech correlation. */
  readonly ids: () => string;
  readonly maxClockSkewSeconds?: number;
  /**
   * The platform content guard. An adapter without one accepts nothing: a missing or
   * unavailable guard is a retryable service fault, answered before a delivery is claimed and
   * before any recording or transcript is handled.
   */
  readonly guard?: ChannelContentGuard;
  /** Uncompressed callback bytes accepted for this endpoint. Default 262144. */
  readonly maxCallbackBytes?: number;
  /**
   * Largest trusted recording duration this channel will transcribe. Default 120000 ms.
   *
   * The duration this is compared against comes from the authorizer's own record, never from
   * the duration a provider body carries.
   */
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
  /**
   * The body was not acceptable as a callback at all: too large, an encoding this endpoint does
   * not implement, or bytes that are not UTF-8. Nothing was parsed, authenticated or written.
   */
  | { readonly kind: 'callback_body_rejected'; readonly reason: CallbackBodyFailure }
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
  /**
   * The signed original callback is larger than the effective envelope cap — the smallest of the
   * code ceiling and this tenant's own limit — decided on the bytes as received, before the
   * recording was authorised or transcribed. The refusal is durable and scoped; nothing
   * downstream read the audio.
   */
  | {
      readonly kind: 'envelope_refused';
      readonly eventId: string;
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
        | 'audio_not_authorized'
        | 'unsupported_audio'
        | 'audio_too_large'
        /** The recording is not the original this delivery identity was authorised for. */
        | 'audio_replay_conflict'
        /**
         * The transcript is not the original this delivery identity was authorised for: it was
         * admitted for another signed call (or the proof that it was the same call has lapsed).
         */
        | 'transcript_replay_conflict'
        /**
         * The event names another caller or another registered number than the call it belongs
         * to. A lifecycle event may not move a call's identity, so it is refused and the
         * persisted state is left exactly as it was.
         */
        | 'call_scope_mismatch';
      readonly detail: string;
    }
  | { readonly kind: 'rejected'; readonly reason: VoiceCallbackRejectionReason; readonly detail: string };

/**
 * The recording this deployment authorised, in the terms it authorised it.
 *
 * Built only from the authorizer's own record — the asset id that matched the allowlist, and the
 * duration and format the deployment holds for it — so this is the only audio descriptor
 * speech-to-text is ever given. A claimed duration from the provider body is not part of it.
 */
interface AuthorizedSpeechAudio {
  readonly assetId: string;
  readonly durationMs: number;
  readonly format: SpeechAudioFormat;
}

export class VoiceChannelAdapter {
  private readonly logger: VoiceChannelLogger;
  private readonly language: VoiceLanguageVariant;
  private readonly maxAudioDurationMs: number;
  private readonly maxCallbackBytes: number;

  constructor(private readonly deps: VoiceChannelDependencies) {
    this.logger = deps.logger ?? silentVoiceChannelLogger;
    this.language = deps.language ?? AUSTRALIAN_LANGUAGE_VARIANT;
    this.maxAudioDurationMs = deps.maxAudioDurationMs ?? 120_000;
    // An endpoint may accept less than the platform envelope, never more.
    this.maxCallbackBytes = resolveCallbackBodyCap(deps.maxCallbackBytes ?? CALLBACK_BODY_MAX_BYTES);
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
    // Bound the original body before the signature is checked and before the provider body is
    // parsed. The cap is inclusive and is decided on the size as received; an encoding this
    // process does not implement is refused rather than decoded differently per runtime.
    const body = checkCallbackBody({
      text: request.rawBody,
      headers: request.headers,
      maxBytes: this.maxCallbackBytes,
    });
    if (body.kind === 'rejected') {
      this.logger.warn('voice.callback_body_rejected', { reason: body.failure });
      return { kind: 'callback_body_rejected', reason: body.failure };
    }

    let event: VoiceProviderEvent;
    try {
      event = this.deps.codec.parse(body.text);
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

    // Derived from the authenticated scope and the provider event, never generated per attempt:
    // a resumed callback presents the same canonical message identity it would have produced
    // the first time, so the delivery claim, the intake completion and the message the case
    // pipeline sees all name one turn rather than two.
    const messageId = deterministicGuardId('voice-inbound-message', [
      authorization.companyId,
      authorization.numberId,
      event.eventId,
    ]);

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

    // The guard is part of the composition, not something one event can supply. It must be
    // reachable *before* any state changes and before any recording is handed to speech-to-text:
    // a missing or unavailable guard has decided nothing and can acknowledge nothing, so it is a
    // retryable service fault.
    const guard = this.deps.guard;
    if (guard === undefined) {
      return {
        kind: 'guard_unavailable',
        eventId: event.eventId,
        session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
      };
    }

    // A content-free, scoped read under the active policy, before the authorizer is asked for
    // anything and before speech-to-text is called. It decides no content and writes no row: it
    // proves the durable guard is reachable for this company, so an outage is answered with a
    // retry instead of a trusted recording being handed to a vendor the platform cannot decide.
    // The permit also settles the immutable size bound, on the exact bytes the signature covers,
    // *before* the recording is authorised and long before speech-to-text: a body past the
    // smallest of the code ceiling and this tenant's limit is a durable, scoped refusal, and no
    // trusted recording is handed to a vendor on the strength of a callback the tenant does not
    // accept. Only an unrecordable refusal, or an unreachable ledger, is a retry.
    //
    // Every authenticated callback is measured here, not only the ones that carry speech. A
    // lifecycle event moves durable call state, and a receipt moves the state it reports, so a
    // tenant that accepts less than the code ceiling has to be honoured before either is applied:
    // the cap is decided on the signed original and no state is touched past it.
    const permit = await guard.permit({
      companyId: authorization.companyId,
      channel: 'voice',
      endpointRef: authorization.numberId,
      envelopeBytes: body.byteLength,
      subjectRef: event.eventId,
      at: request.receivedAt,
    });
    if (permit.kind === 'unavailable') {
      return {
        kind: 'guard_unavailable',
        eventId: event.eventId,
        session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
      };
    }
    if (permit.kind === 'refused') {
      return {
        kind: 'envelope_refused',
        eventId: event.eventId,
        code: permit.code,
        ...(permit.decisionId === undefined ? {} : { decisionId: permit.decisionId }),
      };
    }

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
    // not yet checked, and an unavailable decision would lose the turn for good. Claiming first
    // would also turn the provider's only retry into a duplicate of a turn that was never decided.

    // Bound and authorise the recording before any speech-to-text call. The authorizer is
    // asked about the exact call, number and asset, and answers with the bounds this
    // deployment trusts for it; the duration on the provider body is a claim, not a bound, so
    // an absent or replaceable value cannot widen what is transcribed. Raw audio is transient
    // and is never logged, stored or passed to an unauthorised vendor.
    let authorizedAudio: AuthorizedSpeechAudio | undefined;
    // The recording descriptor this delivery is bound with, when the event carries a recording of
    // its own. Absent for a transcript event, which is a different original of the same kind.
    let boundAudio:
      | {
          readonly assetId: string;
          readonly durationMs: number;
          readonly format: string;
          readonly offsetMs: number;
        }
      | undefined;
    if (event.kind === 'speech_audio') {
      const authorizationOfAudio = await this.authorizeAudio(event, authorization);
      if (authorizationOfAudio.kind === 'rejected') {
        // A recording the deployment will not transcribe is a durable, typed refusal: an
        // unsupported format is recorded apart from an asset this call is not authorised to
        // use, so the two are distinguishable without any audio detail. If the refusal cannot
        // be recorded there is no durable outcome, so the provider is asked to retry rather
        // than the turn being dropped.
        const recorded = await guard.recordRefusal({
          companyId: authorization.companyId,
          channel: 'voice',
          endpointRef: authorization.numberId,
          subjectRef: `${event.eventId}:audio`,
          reason:
            authorizationOfAudio.reason === 'audio_not_authorized'
              ? 'authority_missing'
              : 'attachment_unsupported',
          direction: 'inbound',
          at: request.receivedAt,
        });
        if (recorded.kind === 'unavailable') {
          return {
            kind: 'guard_unavailable',
            eventId: event.eventId,
            session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
          };
        }
        return {
          kind: 'invalid_event',
          eventId: event.eventId,
          reason: authorizationOfAudio.reason,
          // Fixed copy: the authorizer's own sentence never reaches a result or a log.
          detail: UNAUTHORIZED_AUDIO_DETAIL[authorizationOfAudio.reason],
        };
      }
      // Only this descriptor is transcribed: the asset the authorizer knows, with the duration
      // and format it records. The provider's own `audio` object is never handed on, so a body
      // that omits or inflates a duration cannot change what speech-to-text is given.
      authorizedAudio = authorizationOfAudio.audio;

      // The recording this delivery may be read from, in the terms the authoriser recorded: the
      // asset it matched, the duration and format it holds for it, and the authenticated offset
      // the speech is read from. The provider's own `audio` object is never part of it.
      boundAudio = {
        assetId: authorizedAudio.assetId,
        durationMs: authorizedAudio.durationMs,
        format: authorizedAudio.format,
        offsetMs: event.offsetMs,
      };
    }

    // The original this callback presents is bound to the delivery *before* any intake decision
    // compares or writes a checkpoint, and before speech-to-text is called for a recording. The
    // witness is restricted, keyed and versioned, and covers the authenticated transport scope,
    // the signed call and event, the recording descriptor when the event carries one, and the
    // stable facts the resumed turn is applied under — never a transcript, a withheld span or
    // anything else derived from what was said. When an earlier attempt already admitted this
    // delivery, its sanitized checkpoint is what this callback resumes: the vendor is not asked to
    // transcribe the same recording twice.
    //
    // The signed call is bound for a transcript event as well as for a recording. A provider
    // event id is only unique for the number that issued it, so without the call in the witness
    // two calls on one number could present the same event id and the second would be compared
    // against — and could resume — the first call's checkpoint. Binding the call here makes that
    // comparison call-scoped. The decision and effect identity stay derived from the authenticated
    // scope and the event id alone, so a retry cannot fork the effect by call and a repeat of one
    // event still answers as the same delivery.
    //
    // The recording descriptor is passed only when the event carries one, which keeps the witness
    // the audio path already recorded byte-for-byte: a transcript event for the same call and
    // event is a different original, not an audio delivery whose descriptor went missing.
    const bound = await guard.bindInboundDelivery({
      companyId: authorization.companyId,
      channel: 'voice',
      endpointRef: authorization.numberId,
      callId: event.call.callId,
      eventId: event.eventId,
      // The facts the resumed turn is applied under. They come from the authenticated event and
      // the deployment's own number record, never from what was said, so a retry that presents
      // the same original for another caller, another number or another consent instruction
      // recomputes a different witness and is refused instead of resumed.
      callerNumber: event.call.fromNumber,
      route: [authorization.toNumber],
      ...(event.consent === undefined ? {} : { consent: { status: event.consent.status } }),
      sequence: event.sequence,
      ...(boundAudio === undefined ? {} : { audio: boundAudio }),
      at: request.receivedAt,
    });
    if (bound.kind === 'unavailable') {
      return {
        kind: 'guard_unavailable',
        eventId: event.eventId,
        session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
      };
    }
    if (bound.kind === 'changed' || bound.kind === 'unproven') {
      // A different original was recorded for this delivery identity, or the bounded window that
      // proves the original has lapsed. Either way the stored transcript is not resumed and a
      // recording is not read: the refusal is durable and content-free, and an unrecordable one
      // leaves the delivery unclaimed so the provider retries.
      const recorded = await guard.recordRefusal({
        companyId: authorization.companyId,
        channel: 'voice',
        endpointRef: authorization.numberId,
        subjectRef: `${event.eventId}:delivery`,
        reason: 'replay_conflict',
        direction: 'inbound',
        at: request.receivedAt,
      });
      if (recorded.kind === 'unavailable') {
        return {
          kind: 'guard_unavailable',
          eventId: event.eventId,
          session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
        };
      }
      // The refusal is a durable, terminal disposition, so the delivery is claimed: a retry of
      // this event is answered from the same record instead of deciding the original again. A
      // claim the admitting attempt already made still answers as the refusal below — the
      // callback presented an original this delivery was not authorised for, which is the fact
      // the provider has to see.
      await this.claimDelivery(authorization, event, request, messageId);
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason:
          event.kind === 'speech_audio' ? 'audio_replay_conflict' : 'transcript_replay_conflict',
        detail:
          event.kind === 'speech_audio'
            ? 'the recording does not match the one this delivery was authorised for'
            : 'the transcript does not belong to the call this delivery was authorised for',
      };
    }
    if (bound.kind === 'resume' && event.kind === 'speech_audio') {
      // The delivery is claimed here as well, so a claim the first attempt never reached is made
      // and every later delivery of this event is a duplicate of it.
      const duplicate = await this.claimDelivery(authorization, event, request, messageId);
      if (bound.status === 'completed') {
        return (
          duplicate ?? {
            kind: 'duplicate',
            eventId: event.eventId,
            firstReceivedAt:
              (await this.deps.sessions.findById(authorization.companyId, event.call.callId))
                ?.updatedAt ?? request.receivedAt,
          }
        );
      }
      return this.resumeAdmittedTurn({
        event,
        authorization,
        scope,
        request,
        messageId,
        admitted: bound.text,
        // The witness this branch resumed already compared the signed call, so a record stored
        // before the facts carried a call id may still be applied under this call.
        admittedFacts: this.admittedTurnFacts(bound.delivery, authorization, event.call.callId, true),
        withheldSpans: withheldSpanCount(bound.text),
        onlyWithheldSpans: onlyWithheldText(bound.text),
      });
    }

    const transcripts = await this.resolveTranscript(event, authorization, authorizedAudio);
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
      const recorded = await guard.recordRefusal({
        companyId: authorization.companyId,
        channel: 'voice',
        endpointRef: authorization.numberId,
        subjectRef: `${event.eventId}:verification_spans`,
        reason: 'verification_secret',
        direction: 'inbound',
        at: request.receivedAt,
      });
      if (recorded.kind === 'unavailable') {
        // The withholding happened but could not be recorded, so the callback is not
        // acknowledged and the same event is decided again.
        return {
          kind: 'guard_unavailable',
          eventId: event.eventId,
          session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
        };
      }
    }

    // The *complete* joined candidate is decided before the contract limit truncates it.
    // Every span that can be persisted or exposed takes part: finals, the interims they
    // replace, and their original whitespace. Nothing reaches the persisted transcript until
    // the decision admits it, and then only the projection it admitted is stored.
    const candidate = joinSpokenCandidate(redacted.segments);
    const allWithheld = onlyWithheldSpans(redacted.segments);

    // A turn with no characters at all has nothing to measure, so it cannot breach a positive
    // cap; it ends here. Anything else — whitespace, interims, a turn that is nothing but
    // withheld markers — is measured, because the length the cap compares is the length of what
    // was said, not of what survived replacement.
    if (candidate.length === 0) {
      return this.emptyTurn(event, authorization, scope, request, messageId);
    }

    const verdict = await guard.admitInbound({
      companyId: authorization.companyId,
      channel: 'voice',
      endpointRef: authorization.numberId,
      eventId: event.eventId,
      text: candidate,
      // The size of the spoken turn as transcribed, before a withheld span was replaced by a
      // marker. Only the count is passed: no part of the proof is retained or measured on.
      measuredCodeUnits: Math.max(candidate.length, spokenCandidateCodeUnits(transcripts.segments)),
      // The measured size of the signed original callback, and the stable facts this turn is
      // applied under. The same bound the permit settled is re-applied here, on the attempt that
      // actually persists the turn, so the cap is never inherited from an earlier allow.
      envelopeBytes: body.byteLength,
      delivery: {
        sender: { channel: 'voice', address: event.call.fromNumber },
        route: [authorization.toNumber],
        // The authenticated call the turn belongs to, so a resumed turn cannot be applied under
        // another call's admission.
        callId: event.call.callId,
        ...(event.consent === undefined
          ? {}
          : {
              consent: {
                status: event.consent.status,
                // The evidence reference and the capture instant are bound with the status: they
                // are what authorizes a later customer action, so a resumed turn must be applied
                // under the ones that were attested.
                ...(event.consent.consentId === undefined
                  ? {}
                  : { consentId: event.consent.consentId }),
                ...(event.consent.capturedAt === undefined
                  ? {}
                  : { capturedAt: event.consent.capturedAt }),
              },
            }),
      },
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

    // The platform admitted the text, but a turn that is only whitespace still carries no
    // intent: it is ended here rather than persisted as an empty span or sent to the assistant.
    if (verdict.text.trim().length === 0) {
      return this.emptyTurn(event, authorization, scope, request, messageId);
    }

    // The content is decided and check-pointed; only now does the delivery become accepted, so
    // a repeat of this event is a duplicate rather than a second transcript.
    const duplicate = await this.claimDelivery(authorization, event, request, messageId);
    if (duplicate !== null) {
      // A claimed delivery is not a finished turn. The intake disposition is the record of
      // whether the work this event was admitted for is durable: a completed one is a finished
      // event, and a pending one is work this attempt has to finish from the sanitized
      // checkpoint the first attempt already committed.
      if (!verdict.pending) return duplicate;
      return this.resumeAdmittedTurn({
        event,
        authorization,
        scope,
        request,
        messageId,
        admitted: verdict.text,
        admittedFacts: this.admittedTurnFacts(verdict.delivery, authorization, event.call.callId),
        withheldSpans: redacted.withheldSpans,
        onlyWithheldSpans: allWithheld,
      });
    }

    // Only the admitted projection is persisted, and every span that is stored or forwarded was
    // part of the candidate the decision read. An admission that equals the candidate keeps the
    // transcript's own spans, so the record still lines up with the audio timeline. A masked or
    // otherwise rewritten admission becomes one final span of exactly the admitted text: the
    // spans it replaced cannot be mapped back onto the rewrite, and none of them is stored.
    const storedSegments: readonly VoiceTranscriptSegment[] =
      verdict.redacted || verdict.text !== candidate
        ? [
            {
              text: verdict.text,
              offsetMs: redacted.segments[0]?.offsetMs ?? 0,
              final: true,
              sensitivity: 'content',
            },
          ]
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

    // The admitted transcript is durable, so the work this event was admitted for is finished:
    // record the fenced completion that stops the next retry from deciding the same recording
    // again. A completion that cannot be recorded leaves the checkpoint pending, and the retry
    // resumes from it instead of losing the turn.
    const completion = await this.completeTurn({
      companyId: authorization.companyId,
      numberId: authorization.numberId,
      eventId: event.eventId,
      messageId,
      at: request.receivedAt,
    });
    if (completion === 'retry') {
      return { kind: 'guard_unavailable', eventId: event.eventId, session };
    }
    if (completion === 'already_completed') {
      // A concurrent attempt recorded the same delivery first. Only the winning completion may
      // report the turn, so this attempt answers as a duplicate of it.
      return { kind: 'duplicate', eventId: event.eventId, firstReceivedAt: session.updatedAt };
    }

    // A verification-only turn must not reach the assistant, even though the marker text was
    // admitted: there is no customer intent left to act on.
    if (allWithheld) {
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
    authorization: { readonly companyId: string; readonly numberId: string },
    event: VoiceProviderEvent,
    request: VoiceCallbackRequest,
    messageId: string,
  ): Promise<Extract<VoiceCallbackOutcome, { kind: 'duplicate' }> | null> {
    const delivery = await this.deps.deliveries.recordDelivery({
      companyId: authorization.companyId,
      // The registered number the callback authenticated against: a provider event id is only
      // unique for the number that issued it, so the same id on two of a company's numbers is two
      // deliveries here as well as in the intake scope.
      endpointRef: authorization.numberId,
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

  /**
   * Records that the work one admitted event authorised is durably finished.
   *
   * The completion reference is derived from the message identity, so a retry that resumes the
   * same event names the same completion. `retry` means the fenced transition was not written
   * and the checkpoint is still pending.
   */
  private async completeTurn(input: {
    readonly companyId: string;
    readonly numberId: string;
    readonly eventId: string;
    readonly messageId: string;
    readonly at: string;
  }): Promise<'completed' | 'already_completed' | 'retry'> {
    const guard = this.deps.guard;
    if (guard === undefined) return 'retry';
    const completion = await guard.completeInbound({
      companyId: input.companyId,
      channel: 'voice',
      endpointRef: input.numberId,
      eventId: input.eventId,
      completionRef: `message:${input.messageId}`,
      at: input.at,
    });
    if (completion.kind === 'completed') return 'completed';
    if (completion.kind === 'already_completed') return 'already_completed';
    // `unavailable` and `not_found` are both "no durable outcome was recorded": the caller asks
    // the provider to retry rather than acknowledging work it cannot prove is finished.
    return 'retry';
  }

  /**
   * The restricted facts a resumed turn may be applied under, taken from the admission record.
   *
   * A resumed turn is written under the caller and route the checkpoint holds, so both have to
   * be there and both have to describe *this* delivery: a stored route that does not name the
   * endpoint this callback was authorised for belongs to another number, and a record with no
   * caller names nobody. Either way the facts are not usable, and the caller answers with a
   * retry rather than filling the gaps in from the attempt in hand.
   *
   * The call id is compared the same way: a record that names another call belongs to another
   * delivery and is not usable. `legacyWitness` is supplied only by the verified early audio
   * branch, whose original already checked the call, so a record stored before the facts carried
   * a call id may still be resumed there. Everywhere else an absent call id is unusable.
   */
  private admittedTurnFacts(
    facts: GuardInboundDeliveryFacts | undefined,
    authorization: { readonly toNumber: string },
    callId: string,
    legacyWitness = false,
  ): GuardInboundDeliveryFacts | undefined {
    if (facts === undefined) return undefined;
    if (facts.sender?.address === undefined) return undefined;
    if (facts.route === undefined) return undefined;
    if (!facts.route.includes(authorization.toNumber)) return undefined;
    if (facts.callId !== callId && !(facts.callId === undefined && legacyWitness)) return undefined;
    return facts;
  }

  /**
   * Finishes a turn whose delivery was claimed but whose intake is still pending.
   *
   * A previous attempt admitted the content, committed the sanitized checkpoint and claimed the
   * delivery, then stopped — a restart, a crash in the call store, or an unavailable audit
   * writer after the claim. The checkpoint is the evidence of what was said, so this attempt
   * does not read the recording again and never re-transcribes it: it re-applies the same
   * session event (idempotent by event id) with exactly the projection the checkpoint holds,
   * records the completion, and reports the message the first attempt would have produced.
   */
  private async resumeAdmittedTurn(input: {
    readonly event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>;
    readonly authorization: { readonly companyId: string; readonly numberId: string; readonly toNumber: string };
    readonly scope: Omit<VoiceSessionEvent, 'kind'>;
    readonly request: VoiceCallbackRequest;
    readonly messageId: string;
    readonly admitted: string;
    /**
     * The routing the admission recorded: the caller and the asserted consent this turn was
     * admitted under, already checked against this callback's authorised endpoint. The resumed
     * message is built from it, never from the retry's own copy. `undefined` means the record
     * does not carry the facts a resumed turn has to be applied under.
     */
    readonly admittedFacts: GuardInboundDeliveryFacts | undefined;
    readonly withheldSpans: number;
    readonly onlyWithheldSpans: boolean;
  }): Promise<VoiceCallbackOutcome> {
    const { event, authorization, scope, request, messageId } = input;
    // The caller and the consent the checkpoint holds, not this attempt's copy of the event: the
    // witness proved this attempt presents the same original, and the record decides which values
    // the resumed turn is applied under. They are resolved *before* the state transition, because
    // the transition is itself a write: applying it under the retry's own copy and only correcting
    // the returned message would persist an identity and a consent nobody attested.
    const admittedFacts = input.admittedFacts;
    const admittedSender = admittedFacts?.sender?.address;
    if (admittedSender === undefined) {
      // The record carries no caller this turn can be attributed to. The retry's own copy of the
      // event is not a substitute for it, so nothing is written here — not even the state
      // transition — and the provider retries the same event instead of the turn being applied
      // under a sender nobody admitted.
      return {
        kind: 'guard_unavailable',
        eventId: event.eventId,
        session: await this.deps.sessions.findById(authorization.companyId, event.call.callId),
      };
    }
    const admittedConsent =
      admittedFacts?.consent === undefined
        ? undefined
        : {
            status: admittedFacts.consent.status,
            ...(admittedFacts.consent.consentId === undefined
              ? {}
              : { consentId: admittedFacts.consent.consentId }),
            ...(admittedFacts.consent.capturedAt === undefined
              ? {}
              : { capturedAt: admittedFacts.consent.capturedAt }),
          };
    const resumedScope = {
      ...scope,
      callerNumber: admittedSender,
    };
    const resumedEvent = {
      ...event,
      call: {
        ...event.call,
        fromNumber: admittedSender,
      },
      // No consent field is taken from the retry that was not attested and stored: when the
      // checkpoint recorded none, none is applied.
      ...(admittedConsent === undefined ? { consent: undefined } : { consent: admittedConsent }),
    };
    // One final span of exactly the admitted text: the recording and any fresh transcription of
    // it are never part of what this attempt persists or forwards.
    const storedSegments: readonly VoiceTranscriptSegment[] = [
      { text: input.admitted, offsetMs: 0, final: true, sensitivity: 'content' },
    ];
    const transition = await this.deps.sessions.applyEvent({
      ...resumedScope,
      kind: 'speech_transcript',
      segments: storedSegments,
      ...(admittedConsent === undefined ? {} : { reportedConsent: admittedConsent }),
    });
    const session = sessionFromTransition(transition);
    if (session === null) {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: 'invalid_call_reference',
        detail: 'the call session disappeared while the message was being finished',
      };
    }
    // A stale or post-disconnect event is decided rather than resumed: the completion below
    // records that this delivery is finished instead of leaving it pending for ever.
    const stale =
      transition.kind === 'applied' || transition.kind === 'duplicate'
        ? null
        : this.rejectedTransition(event.eventId, transition);

    const completion = await this.completeTurn({
      companyId: authorization.companyId,
      numberId: authorization.numberId,
      eventId: event.eventId,
      messageId,
      at: request.receivedAt,
    });
    if (completion === 'retry') {
      return { kind: 'guard_unavailable', eventId: event.eventId, session };
    }
    if (completion === 'already_completed') {
      return { kind: 'duplicate', eventId: event.eventId, firstReceivedAt: session.updatedAt };
    }
    if (stale !== null) return stale;
    if (input.onlyWithheldSpans) {
      return { kind: 'withheld', eventId: event.eventId, session, code: 'verification_secret' };
    }

    // The caller and the consent the checkpoint holds, not this attempt's copy of the event: the
    // witness proved this attempt presents the same original, and the record decides which values
    // the resumed turn is applied under.
    const normalized = normalizeVoiceTranscript({
      event: resumedEvent,
      authorization,
      request,
      messageId,
      provider: this.deps.codec.provider,
      segments: storedSegments,
    });
    if (normalized.kind === 'invalid') {
      return {
        kind: 'invalid_event',
        eventId: event.eventId,
        reason: normalized.reason,
        detail: normalized.detail,
      };
    }
    this.logger.info('voice.message_resumed', {
      eventId: event.eventId,
      messageId: normalized.message.messageId,
    });
    return {
      kind: 'message_accepted',
      eventId: event.eventId,
      session,
      inbound: normalized.message,
      withheldSpans: input.withheldSpans,
      truncated: normalized.truncated,
      onlyWithheldSpans: normalized.onlyWithheldSpans,
    };
  }

  /**
   * Ends a turn that carried no speech.
   *
   * The delivery is claimed before the empty event is applied, so a provider retry of a turn
   * with nothing in it is a duplicate rather than another applied event, and the call state is
   * recorded without any span. No decision is fabricated for a turn that has no content to
   * decide; a turn that does have content is measured against the cap first and reaches this
   * point only after the platform admitted it.
   */
  private async emptyTurn(
    event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>,
    authorization: { readonly companyId: string; readonly numberId: string },
    scope: Omit<VoiceSessionEvent, 'kind'>,
    request: VoiceCallbackRequest,
    messageId: string,
  ): Promise<VoiceCallbackOutcome> {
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

  async sendReply(outbound: OutboundMessage, callId: string): Promise<VoiceReplyReceipt> {
    const { messageId } = outbound;
    const session = await this.readVoiceSession(outbound.companyId, callId);
    if (session === undefined) return { status: 'guard_unavailable', callId, messageId };
    if (session === null) return { status: 'unknown_call', callId, messageId };

    // Foreign company, channel or number stays a programming error.
    assertVoiceReplyScope(outbound, session);

    if (isTerminalCallState(session.state)) {
      return { status: 'call_ended', callId, messageId, endedAt: session.disconnect?.at ?? session.updatedAt };
    }

    const guard = this.deps.guard;
    if (guard === undefined) return { status: 'withheld', callId, messageId, code: 'guard_scope_missing' };

    // A case reply may only use the complete pair the call itself stored, and the document must
    // name that same case: absent, untyped and foreign case ids all refuse.
    const stored = voiceCaseAuthority(session);
    const authority = stored !== null && stored.caseId !== '' && stored.verificationId !== '' ? stored : null;
    // The refusal goes to the trusted stored case when there is one: there is no fallback case.
    const refusalCaseId = authority === null ? null : authority.caseId;
    const requested = outbound.caseId;
    if (authority === null || typeof requested !== 'string' || requested === '' || requested !== authority.caseId) {
      return this.refuseReply(session, messageId, 'authority_missing', refusalCaseId);
    }

    const projectionFields = outboundProjectionFields(outbound);
    const verdict = await guard.authorizeOutbound({
      companyId: session.companyId, channel: 'voice', endpointRef: session.numberId, effectId: messageId,
      recipient: { channel: 'voice', address: session.callerNumber }, text: outbound.content.text,
      caseId: authority.caseId, ...(projectionFields.length === 0 ? {} : { fields: projectionFields }),
      providerRouting: {
        channel: 'voice' as const, serviceNumber: session.toNumber, callId: session.callId,
        authority: { caseId: authority.caseId, verificationId: authority.verificationId },
      },
      at: this.deps.clock(),
    });
    if (verdict.kind === 'unavailable') return { status: 'guard_unavailable', callId, messageId };
    if (verdict.kind === 'in_flight') {
      return { status: 'withheld', callId, messageId, code: 'replay_conflict', decisionId: verdict.decisionId };
    }
    if (verdict.kind === 'withhold') {
      const decisionId = verdict.decisionId;
      return { status: 'withheld', callId, messageId, code: verdict.code, ...(decisionId === undefined ? {} : { decisionId }) };
    }
    if (!this.voiceRouteOk(session, verdict.recipient, verdict.providerRouting, authority)) {
      return this.refuseReply(session, messageId, 'routing_material_missing', refusalCaseId);
    }

    // The claim was recorded asynchronously: re-read the call before any provider I/O.
    const current = await this.readVoiceSession(session.companyId, session.callId);
    if (current === undefined) return { status: 'guard_unavailable', callId, messageId };
    if (current === null) return this.refuseReply(session, messageId, 'routing_material_missing', refusalCaseId);
    if (isTerminalCallState(current.state)) {
      return { status: 'call_ended', callId, messageId, endedAt: current.disconnect?.at ?? current.updatedAt };
    }
    if (!this.sameVoiceCall(session, current) || !this.voiceAuthorityUnchanged(current, authority)) {
      return this.refuseReply(session, messageId, 'routing_material_missing', refusalCaseId);
    }

    const prepared = projectClaimedMessage(outbound, {
      recipient: verdict.recipient, text: verdict.fields.text,
      ...(verdict.template === undefined ? {} : { template: verdict.template }),
      ...(verdict.fields.values === undefined ? {} : { values: verdict.fields.values }),
    });
    if (prepared.kind === 'refused') {
      const decisionId = verdict.decisionId;
      return { status: 'withheld', callId, messageId, code: prepared.code, ...(decisionId === undefined ? {} : { decisionId }) };
    }

    const receipt = await speakOutboundMessage({
      outbound: prepared.message, session: current, speechOutput: this.deps.speechOutput,
      gateway: this.deps.gateway, language: this.language,
      ...(this.deps.voiceId === undefined ? {} : { voiceId: this.deps.voiceId }),
    });
    // Only a known spoken outcome settles; call_ended and failed are reported as they came back.
    if (receipt.status === 'spoken') {
      await guard.settleOutbound({
        companyId: session.companyId, channel: 'voice', endpointRef: session.numberId,
        effectId: messageId, claimToken: verdict.claimToken, outcome: 'sent',
      });
    }
    return receipt;
  }

  /** One fixed pre-case prompt: no case, no claim, no caller content, re-read before speech. */
  async sendNeutralPrompt(companyId: string, callId: string, prompt: VoiceNeutralPrompt): Promise<VoiceNeutralPromptReceipt> {
    const session = await this.readVoiceSession(companyId, callId);
    if (session === undefined) return { status: 'guard_unavailable', callId, prompt };
    if (session === null) return { status: 'unknown_call', callId, prompt };
    if (isTerminalCallState(session.state)) {
      return { status: 'call_ended', callId, prompt, endedAt: session.disconnect?.at ?? session.updatedAt };
    }

    const guard = this.deps.guard;
    if (guard === undefined) return { status: 'withheld', callId, prompt, code: 'guard_scope_missing' };

    // A fully or partially linked call owns its own speech, so no neutral prompt goes out on it.
    if (this.voiceLinked(session)) return this.refusePrompt(session, prompt, 'authority_missing');
    const text = this.neutralPromptText(prompt);
    if (text === null) return this.refusePrompt(session, prompt, 'authority_missing');

    const effectId = deterministicGuardId('voice-neutral-prompt', [companyId, session.callId, prompt]);
    const verdict = await guard.authorizeOutbound({
      companyId: session.companyId, channel: 'voice', endpointRef: session.numberId, effectId,
      recipient: { channel: 'voice', address: session.callerNumber }, text,
      providerRouting: { channel: 'voice' as const, serviceNumber: session.toNumber, callId: session.callId },
      at: this.deps.clock(),
    });
    if (verdict.kind === 'unavailable') return { status: 'guard_unavailable', callId, prompt };
    if (verdict.kind === 'in_flight') {
      // One attempt per prompt: an in-flight effect is never dispatched a second time.
      return { status: 'withheld', callId, prompt, code: 'replay_conflict', decisionId: verdict.decisionId };
    }
    if (verdict.kind === 'withhold') {
      const decisionId = verdict.decisionId;
      return { status: 'withheld', callId, prompt, code: verdict.code, ...(decisionId === undefined ? {} : { decisionId }) };
    }
    // Exact call, number and recipient, no authority on the route, and the stored projection is
    // exactly the fixed copy this channel wrote.
    if (!this.voiceRouteOk(session, verdict.recipient, verdict.providerRouting, null) || verdict.fields.text !== text) {
      return this.refusePrompt(session, prompt, 'routing_material_missing');
    }

    const current = await this.readVoiceSession(session.companyId, session.callId);
    if (current === undefined) return { status: 'guard_unavailable', callId, prompt };
    if (current === null) return this.refusePrompt(session, prompt, 'routing_material_missing');
    if (isTerminalCallState(current.state)) {
      return { status: 'call_ended', callId, prompt, endedAt: current.disconnect?.at ?? current.updatedAt };
    }
    if (!this.sameVoiceCall(session, current) || this.voiceLinked(current)) {
      return this.refusePrompt(session, prompt, 'routing_material_missing');
    }

    const synthesis = await this.deps.speechOutput.synthesize({
      companyId: session.companyId, callId: session.callId, text: verdict.fields.text,
      language: this.language, format: 'audio/mpeg',
      ...(this.deps.voiceId === undefined ? {} : { voiceId: this.deps.voiceId }),
    });
    if (synthesis.status === 'failed') {
      return { status: 'synthesis_failed', callId, prompt, detail: synthesis.detail };
    }

    const played = await this.deps.gateway.speak({
      companyId: session.companyId, callId: session.callId, audio: synthesis.audio, text: verdict.fields.text,
    });
    if (played.status === 'call_ended') {
      return { status: 'call_ended', callId, prompt, endedAt: played.endedAt };
    }
    if (played.status !== 'spoken') {
      return { status: 'speak_failed', callId, prompt, detail: played.detail };
    }
    await guard.settleOutbound({
      companyId: session.companyId, channel: 'voice', endpointRef: session.numberId,
      effectId, claimToken: verdict.claimToken, outcome: 'sent',
    });
    return {
      status: 'spoken', companyId: session.companyId, callId: session.callId, prompt,
      spokenAt: played.spokenAt, audio: synthesis.audio,
    };
  }

  /** Reads a call, reporting a failed read separately from a call that is not there. */
  private async readVoiceSession(companyId: string, callId: string): Promise<VoiceCallSession | null | undefined> {
    try {
      return await this.deps.sessions.findById(companyId, callId);
    } catch {
      return undefined;
    }
  }

  /** Whether the call carries a full or partial case link, which owns its own speech. */
  private voiceLinked(session: VoiceCallSession): boolean {
    return session.caseId !== null || session.verificationId !== null || voiceCaseAuthority(session) !== null;
  }

  private sameVoiceCall(a: VoiceCallSession, b: VoiceCallSession): boolean {
    return a.companyId === b.companyId && a.callId === b.callId && a.numberId === b.numberId &&
      a.toNumber === b.toNumber && a.callerNumber === b.callerNumber;
  }

  /** Whether the re-read call still stores the authority pair the decision was bound to. */
  private voiceAuthorityUnchanged(session: VoiceCallSession, authority: VoiceCaseAuthority | null): boolean {
    const stored = voiceCaseAuthority(session);
    return authority === null ? stored === null : stored !== null && sameVoiceCaseAuthority(stored, authority);
  }

  /** Whether the won route is exactly this call, this recipient and the expected authority pair. */
  private voiceRouteOk(
    session: VoiceCallSession,
    recipient: { readonly channel: string; readonly address: string },
    claimed: import('@teekirol/shared-types').GuardOutboundProviderRouting | undefined,
    authority: VoiceCaseAuthority | null,
  ): boolean {
    if (recipient.channel !== 'voice' || recipient.address !== session.callerNumber) return false;
    if (claimed === undefined || claimed.channel !== 'voice') return false;
    if (claimed.callId !== session.callId || claimed.serviceNumber !== session.toNumber) return false;
    const routed = claimed.authority;
    if (authority === null) return routed === undefined;
    return routed !== undefined && sameVoiceCaseAuthority(routed, authority);
  }

  /** The fixed copied text of an allowlisted prompt; neither asks for personal details. */
  private neutralPromptText(prompt: VoiceNeutralPrompt): string | null {
    switch (prompt) {
      case 'greeting': return 'Thanks for calling. Please hold while we connect you with an agent.';
      case 'verification_instruction': return 'An agent will be with you shortly. Please stay on the line.';
      default: return null;
    }
  }

  /** Records a durable refusal; null means the guard could not record it. */
  private async recordRefusal(session: VoiceCallSession, subjectRef: string, reason: GuardReasonCode, caseId: string | null): Promise<string | null> {
    const guard = this.deps.guard;
    if (guard === undefined) return null;
    const recorded = await guard.recordRefusal({
      companyId: session.companyId, channel: 'voice', endpointRef: session.numberId, subjectRef,
      reason, direction: 'outbound', ...(caseId === null ? {} : { caseId }), at: this.deps.clock(),
    });
    return recorded.kind === 'unavailable' ? null : recorded.decisionId;
  }

  /** Durable reply refusal: the trusted stored case only, never the document's case. */
  private async refuseReply(session: VoiceCallSession, messageId: string, reason: GuardReasonCode, caseId: string | null): Promise<VoiceReplyReceipt> {
    const decisionId = await this.recordRefusal(session, messageId, reason, caseId);
    if (decisionId === null) return { status: 'guard_unavailable', callId: session.callId, messageId };
    return { status: 'withheld', callId: session.callId, messageId, code: reason, decisionId };
  }

  /** Durable prompt refusal: prompts carry no case and no caller content. */
  private async refusePrompt(session: VoiceCallSession, prompt: VoiceNeutralPrompt, reason: GuardReasonCode): Promise<VoiceNeutralPromptReceipt> {
    const decisionId = await this.recordRefusal(session, session.callId, reason, voiceCaseAuthority(session)?.caseId ?? null);
    if (decisionId === null) return { status: 'guard_unavailable', callId: session.callId, prompt };
    return { status: 'withheld', callId: session.callId, prompt, code: reason, decisionId };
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

  /**
   * Decides whether this recording may be handed to speech-to-text.
   *
   * The deployment's allowlist authorizer is the only source of a trusted bound. Without one,
   * with an unknown asset, with a format this channel does not transcribe, or with a trusted
   * duration above the channel's own ceiling, nothing is transcribed. The provider's claimed
   * duration is never used as the bound, so a body that omits or replaces it changes nothing.
   */
  private async authorizeAudio(
    event: Extract<VoiceProviderEvent, { kind: 'speech_audio' }>,
    authorization: { readonly companyId: string; readonly numberId: string },
  ): Promise<
    | { readonly kind: 'authorized'; readonly audio: AuthorizedSpeechAudio }
    | {
        readonly kind: 'rejected';
        readonly reason: 'audio_not_authorized' | 'unsupported_audio' | 'audio_too_large';
        readonly detail: string;
      }
  > {
    const authorizer = this.deps.speechAudio;
    if (authorizer === undefined) {
      return {
        kind: 'rejected',
        reason: 'audio_not_authorized',
        detail: 'this deployment does not authorise recordings for speech-to-text',
      };
    }
    let decision;
    try {
      decision = await authorizer.authorize({
        companyId: authorization.companyId,
        numberId: authorization.numberId,
        callId: event.call.callId,
        assetId: event.audio.assetId,
        offsetMs: event.offsetMs,
        ...(event.audio.durationMs === undefined ? {} : { claimedDurationMs: event.audio.durationMs }),
        ...(event.audio.format === undefined ? {} : { claimedFormat: event.audio.format }),
      });
    } catch {
      // An authorizer that cannot answer authorises nothing: the reason is fixed copy.
      return {
        kind: 'rejected',
        reason: 'audio_not_authorized',
        detail: 'the recording could not be authorised',
      };
    }
    if (decision.kind === 'refused') {
      return { kind: 'rejected', reason: decision.reason, detail: decision.detail };
    }
    if (decision.durationMs > this.maxAudioDurationMs) {
      return {
        kind: 'rejected',
        reason: 'audio_too_large',
        detail: 'the recording is longer than this channel transcribes',
      };
    }
    // The bound that was checked is the one that travels: the trusted duration and format from
    // the deployment's record, for the asset id the allowlist matched.
    return {
      kind: 'authorized',
      audio: {
        assetId: event.audio.assetId,
        durationMs: decision.durationMs,
        format: decision.format,
      },
    };
  }

  /**
   * The segments of one content-bearing event.
   *
   * A transcript event carries its own speech. A recording is only transcribed from the
   * descriptor `authorizeAudio` returned, so the object the provider body carried is never the
   * thing a vendor is given: without that authorisation nothing is sent at all.
   */
  private async resolveTranscript(
    event: Extract<VoiceProviderEvent, { kind: 'speech_transcript' | 'speech_audio' }>,
    authorization: { companyId: string; numberId: string },
    audio: AuthorizedSpeechAudio | undefined,
  ): Promise<
    { readonly kind: 'segments'; readonly segments: readonly VoiceTranscriptSegment[] } | { readonly kind: 'failed' }
  > {
    if (event.kind === 'speech_transcript') {
      return { kind: 'segments', segments: event.segments };
    }
    if (audio === undefined) {
      // Unreachable through `acceptCallback`, which authorises first; a recording without its
      // authorisation is treated as one nothing was heard from.
      this.logger.warn('voice.transcription_unauthorized', { eventId: event.eventId });
      return { kind: 'failed' };
    }
    const transcription = await this.deps.speechToText.transcribe({
      companyId: authorization.companyId,
      numberId: authorization.numberId,
      callId: event.call.callId,
      language: this.language,
      audio: { assetId: audio.assetId, durationMs: audio.durationMs, format: audio.format },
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
      case 'scope_mismatch':
        // The event names another caller or another registered number than the persisted call.
        // It is a typed refusal, and the record it would have moved is left untouched.
        return {
          kind: 'invalid_event',
          eventId,
          reason: 'call_scope_mismatch',
          detail: 'the event does not belong to this call',
        };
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
