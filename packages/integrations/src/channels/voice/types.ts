import type { Consent } from '@teekirol/shared-types';

/**
 * Provider-neutral types for the Australian voice channel.
 *
 * The channel is split into ports so the telephony provider, the speech vendors and
 * the persistence layer can be replaced without touching call handling:
 *
 * - `ProvisionedVoiceNumberDirectory` and `CallbackSignatureVerifier` authorise a
 *   callback for one provisioned Australian local number.
 * - `VoiceProviderCodec` turns a provider body into a `VoiceProviderEvent`; it never
 *   decides whether the event is trusted.
 * - `SpeechToTextPort` and `SpeechOutputPort` are the speech vendors.
 * - `VoiceGatewayPort` speaks audio into the live call.
 * - `VoiceCallSessionRepository` persists call state, consent and disconnect.
 *
 * Nothing in this module holds a provider credential type from a specific vendor, and
 * no port receives a verification secret.
 */

/** The language variant negotiated for provisioned Australian local numbers. */
export const AUSTRALIAN_LANGUAGE_VARIANT = 'en-AU';

export type VoiceLanguageVariant = typeof AUSTRALIAN_LANGUAGE_VARIANT;

/** E.164 as published by ITU: a leading `+` and 8 to 15 digits, no separators. */
const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/;

/** Australian numbers are nine digits after the `+61` country code. */
const AUSTRALIAN_PATTERN = /^\+61[2-478][0-9]{8}$/;

export function isE164(value: string): boolean {
  return E164_PATTERN.test(value);
}

/** True for a number inside an Australian numbering plan range, including mobiles. */
export function isAustralianNumber(value: string): boolean {
  return AUSTRALIAN_PATTERN.test(value);
}

/** Provider call identifiers are opaque, but bounded and log-safe. */
const CALL_ID_PATTERN = /^[A-Za-z0-9_.:-]{6,200}$/;

/** Event identifiers double as delivery ids, so they follow the delivery id rules. */
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{6,200}$/;

export function isProviderCallId(value: string): boolean {
  return CALL_ID_PATTERN.test(value);
}

export function isProviderEventId(value: string): boolean {
  return EVENT_ID_PATTERN.test(value);
}

/** The call an event belongs to: provider call id, caller and dialled number. */
export interface VoiceCallReference {
  readonly callId: string;
  /** Caller number as presented by the provider. Contact evidence only. */
  readonly fromNumber: string;
  /** The provisioned Australian number that was dialled. */
  readonly toNumber: string;
}

/**
 * One recognised span of speech.
 *
 * `sensitivity: 'verification_response'` marks speech the customer spoke while a
 * verification challenge was in progress (a one-time code, a spoken PIN, a document
 * check answer). Those spans are replaced before they reach a message, a case record
 * or a trace, so verification secrets are never persisted in a transcript.
 */
export interface VoiceTranscriptSegment {
  readonly text: string;
  readonly offsetMs: number;
  readonly final: boolean;
  readonly sensitivity: 'content' | 'verification_response';
}

/** A recording or synthesis artifact on the speech side, never the raw audio. */
export interface VoiceAudioReference {
  readonly assetId: string;
  readonly durationMs?: number;
  readonly format?: 'audio/wav' | 'audio/mpeg' | 'audio/ogg';
}

/** Why a call stopped. Persisted so a resume does not depend on call state in memory. */
export type VoiceDisconnectReason =
  | 'caller_hangup'
  | 'network_drop'
  | 'provider_timeout'
  | 'provider_error'
  | 'completed';

/** Lifecycle events the channel understands, independent of any provider's names. */
interface VoiceEventEnvelope {
  /** Stable per event. Repeats carry the same id and are deduplicated on it. */
  readonly eventId: string;
  /** Monotonic within one call; used to reject reordered redeliveries. */
  readonly sequence: number;
  readonly occurredAt: string;
  readonly call: VoiceCallReference;
  /**
   * Optional tenant hint from a multi-tenant provider. When present it must match the
   * company that owns the dialled number.
   */
  readonly companyId?: string;
  /** Consent the provider reports; informational, and never enough to send an SMS. */
  readonly consent?: Consent;
}

export type VoiceProviderEvent =
  | (VoiceEventEnvelope & { readonly kind: 'call_answered' })
  | (VoiceEventEnvelope & {
      readonly kind: 'speech_transcript';
      readonly segments: readonly VoiceTranscriptSegment[];
    })
  | (VoiceEventEnvelope & {
      readonly kind: 'speech_audio';
      readonly audio: VoiceAudioReference;
      readonly offsetMs: number;
    })
  | (VoiceEventEnvelope & { readonly kind: 'call_disconnected'; readonly reason: VoiceDisconnectReason })
  | (VoiceEventEnvelope & {
      readonly kind: 'call_failed';
      readonly reason: 'provider_timeout' | 'transport' | 'provider_error';
    });

export type VoiceProviderEventKind = VoiceProviderEvent['kind'];

/** The untrusted HTTP body a telephony provider posts to the callback route. */
export interface VoiceCallbackRequest {
  /** The exact bytes received. Signatures are computed over this, not over parsed JSON. */
  readonly rawBody: string;
  /** Lowercase header names; the adapter also accepts mixed case. */
  readonly headers: Readonly<Record<string, string>>;
  /** When this service accepted the delivery, as RFC 3339. */
  readonly receivedAt: string;
}

/** A provider body could not be understood. Thrown by a codec, before any trust. */
export class VoicePayloadError extends Error {
  readonly reason:
    | 'unparsable_payload'
    | 'invalid_call_reference'
    | 'event_sequence_invalid'
    | 'invalid_consent'
    | 'invalid_transcript'
    | 'audio_too_large';

  constructor(reason: VoicePayloadError['reason'], detail: string) {
    super(detail);
    this.name = 'VoicePayloadError';
    this.reason = reason;
  }
}

/** Maps one provider's wire format onto the neutral event union. */
export interface VoiceProviderCodec {
  readonly provider: string;
  parse(rawBody: string): VoiceProviderEvent;
}

/** A callback signing secret scoped to one provisioned number. Rotatable. */
export interface VoiceNumberCredential {
  readonly credentialId: string;
  /** Selects the credential from a signature header. */
  readonly keyId: string;
  readonly secret: string;
  readonly notBefore: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

/** A provisioned Australian local number and the company that owns it. */
export interface ProvisionedVoiceNumber {
  readonly numberId: string;
  readonly companyId: string;
  /** E.164, for example `+61255501234`. */
  readonly number: string;
  readonly country: 'AU';
  readonly activeFrom: string;
  readonly activeUntil?: string;
  readonly credentials: readonly VoiceNumberCredential[];
}

/**
 * Resolves the dialled number to its owning company and credentials.
 *
 * The lookup is by number, so a callback authenticated for one number can only ever
 * be handled inside the company that owns that number. There is no cross-company
 * lookup and no "any number" fallback.
 */
export interface ProvisionedVoiceNumberDirectory {
  findByNumber(number: string): Promise<ProvisionedVoiceNumber | null>;
}

/** Why a callback was not accepted as coming from the provider. */
export type VoiceCallbackRejectionReason =
  | 'missing_signature_headers'
  | 'malformed_signature'
  | 'malformed_timestamp'
  | 'unknown_number'
  | 'number_inactive'
  | 'unknown_credential'
  | 'credential_inactive'
  | 'signature_mismatch'
  | 'stale_timestamp'
  | 'company_mismatch';

/**
 * The result of authorising a callback for a provisioned number.
 *
 * This authorises the transport only. It says the provider sent the body for that
 * number; it says nothing about who the caller is, whether they may act on a case or
 * whether a channel may be linked. Caller ID stays `contact_evidence`.
 */
export type VoiceCallbackAuthorization =
  | {
      readonly kind: 'authorized';
      readonly companyId: string;
      readonly numberId: string;
      readonly toNumber: string;
      readonly keyId: string;
      readonly credentialId: string;
      /** When this service accepted and authenticated the delivery. */
      readonly authenticatedAt: string;
      readonly receivedAt: string;
    }
  | { readonly kind: 'rejected'; readonly reason: VoiceCallbackRejectionReason; readonly detail: string };

/** Input for the signature check, kept free of provider specifics. */
export interface CallbackSignatureInput {
  readonly keyId: string;
  readonly secret: string;
  /** Unix seconds taken from the signature header. */
  readonly timestamp: number;
  readonly rawBody: string;
  /** Lowercase hex digest only, without a `v1=` prefix. */
  readonly signature: string;
}

/**
 * Verifies the provider's callback signature.
 *
 * The default implementation uses HMAC-SHA256 over `<timestamp>\n<rawBody>` and a
 * constant-time comparison. A deployment with a different provider supplies its own
 * implementation; nothing else in the channel needs to change.
 */
export interface CallbackSignatureVerifier {
  verify(input: CallbackSignatureInput): Promise<boolean>;
}

/** A recording the provider says it captured, before speech-to-text. */
export interface SpeechTranscriptRequest {
  readonly companyId: string;
  readonly numberId: string;
  readonly callId: string;
  readonly language: VoiceLanguageVariant;
  readonly audio: VoiceAudioReference;
  readonly offsetMs: number;
  readonly correlationId: string;
}

/**
 * The transcript of a recording.
 *
 * `ok` is the only result that can become a customer message. `failed` and
 * `unavailable` mean nothing was heard, so the caller is asked to repeat instead of
 * the channel inventing text.
 */
export type SpeechTranscriptResult =
  | {
      readonly status: 'ok';
      readonly text: string;
      readonly isFinal: boolean;
      readonly confidence?: number;
      readonly languageVariant: string;
      readonly observedAt: string;
    }
  | { readonly status: 'failed'; readonly detail: string; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly detail: string; readonly observedAt: string };

/** Speech-to-text for recordings the provider did not transcribe itself. */
export interface SpeechToTextPort {
  transcribe(request: SpeechTranscriptRequest): Promise<SpeechTranscriptResult>;
}

/** Recording formats this channel will hand to a transcriber. Anything else fails closed. */
export const SUPPORTED_SPEECH_FORMATS = ['audio/wav', 'audio/mpeg', 'audio/ogg'] as const;

export type SpeechAudioFormat = (typeof SUPPORTED_SPEECH_FORMATS)[number];

export function isSupportedSpeechFormat(value: unknown): value is SpeechAudioFormat {
  return (
    typeof value === 'string' && (SUPPORTED_SPEECH_FORMATS as readonly string[]).includes(value)
  );
}

/** Why a recording was not handed to speech-to-text. */
export type VoiceAudioRejectionReason =
  /** The recording is not on this deployment's explicit fixture allowlist. */
  | 'audio_not_authorized'
  /** The recording's format (or an absent format) is not one this channel transcribes. */
  | 'unsupported_audio'
  /** The recording is longer than this channel transcribes. */
  | 'audio_too_large';

/**
 * Authorisation of one recording, decided before any speech-to-text call.
 *
 * The request carries what the provider *claimed* — an asset id, an offset and, if it sent
 * them, a duration and a format — and the authorizer answers with the bounds this deployment
 * trusts for that exact recording and call. A claimed duration is not a bound: it is
 * replaceable by the same untrusted body that carried the asset id, so the trusted duration
 * comes back from the allowlist and the adapter compares against that.
 */
export interface SpeechAudioAuthorizationRequest {
  readonly companyId: string;
  readonly numberId: string;
  readonly callId: string;
  readonly assetId: string;
  readonly offsetMs: number;
  /** The provider's own claim, for comparison only. Never used as a bound. */
  readonly claimedDurationMs?: number;
  /** The provider's own claim, checked against the supported formats. */
  readonly claimedFormat?: string;
}

export type SpeechAudioAuthorization =
  | {
      readonly kind: 'authorized';
      /** Trusted duration of the recording, from the deployment's own record. */
      readonly durationMs: number;
      readonly format: SpeechAudioFormat;
    }
  | { readonly kind: 'refused'; readonly reason: VoiceAudioRejectionReason; readonly detail: string };

/**
 * Authorises fixture and bounded speech for one routed call.
 *
 * A deployment supplies an allowlist authorizer (see `FixtureSpeechAudioAuthorizer`). The
 * adapter refuses every recording when this port is absent, so a composition that omits it
 * cannot transcribe unchecked audio by accident.
 */
export interface SpeechAudioAuthorizer {
  authorize(request: SpeechAudioAuthorizationRequest): Promise<SpeechAudioAuthorization>;
}

export interface SpeechSynthesisRequest {
  readonly companyId: string;
  readonly callId: string;
  readonly text: string;
  readonly language: VoiceLanguageVariant;
  readonly format: 'audio/mpeg' | 'audio/wav';
  readonly voiceId?: string;
}

/** Synthesised speech for one reply. The text stays the source of truth. */
export type SpeechSynthesisResult =
  | {
      readonly status: 'ok';
      readonly audio: VoiceAudioReference;
      readonly durationMs: number;
      readonly observedAt: string;
    }
  | { readonly status: 'failed'; readonly detail: string; readonly observedAt: string };

/** Speech output: turns the customer reply into audio for the live call. */
export interface SpeechOutputPort {
  synthesize(request: SpeechSynthesisRequest): Promise<SpeechSynthesisResult>;
}

/**
 * Speaks audio into an answered call.
 *
 * `call_ended` is a normal outcome: the customer may have hung up after confirming an
 * action, and the reply must then be handled by another consented channel rather than
 * reported as spoken.
 */
export type VoiceSpeakResult =
  | { readonly status: 'spoken'; readonly spokenAt: string }
  | { readonly status: 'call_ended'; readonly endedAt: string }
  | { readonly status: 'failed'; readonly detail: string; readonly observedAt: string };

export interface VoiceSpeakRequest {
  readonly companyId: string;
  readonly callId: string;
  readonly audio: VoiceAudioReference;
  readonly text: string;
}

/** The telephony transport that plays audio into a call. */
export interface VoiceGatewayPort {
  speak(request: VoiceSpeakRequest): Promise<VoiceSpeakResult>;
}

/** How a call ended, as persisted. */
export interface VoiceCallDisconnect {
  readonly at: string;
  readonly reason: VoiceDisconnectReason;
  readonly lastSequence: number;
  readonly lastEventId: string;
}

/** An explicit SMS consent captured during the call, with its evidence. */
export interface VoiceSmsConsentRecord {
  readonly status: 'granted' | 'withheld' | 'not_requested';
  readonly consentId: string;
  readonly capturedAt: string;
  /**
   * How consent was obtained. Only `explicit_verbal_confirmation` can authorise an
   * SMS; caller ID or a reported consent object is never sufficient.
   */
  readonly evidence: 'explicit_verbal_confirmation' | 'customer_declined' | 'not_asked';
  /** Destination agreed during the call. E.164. */
  readonly to?: string;
}

/**
 * Persisted call state.
 *
 * `caseId` and `verificationId` are written only by C's verified linking. The voice
 * channel never attaches a case from a phone number, so a shared handset cannot
 * retrieve a case from contact details alone.
 */
export interface VoiceCallSession {
  readonly companyId: string;
  readonly callId: string;
  readonly numberId: string;
  readonly callerNumber: string;
  readonly toNumber: string;
  readonly state: VoiceCallState;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly lastSequence: number;
  readonly lastEventId: string;
  /** Redacted transcript only: verification responses are replaced, never stored. */
  readonly transcript: readonly VoiceTranscriptSegment[];
  /** Consent the provider reported on the call. Informational only. */
  readonly reportedConsent: Consent | null;
  /** Consent captured by this channel with explicit evidence; governs SMS sending. */
  readonly smsConsent: VoiceSmsConsentRecord | null;
  readonly disconnect: VoiceCallDisconnect | null;
  readonly caseId: string | null;
  readonly verificationId: string | null;
}

export type VoiceCallState = 'active' | 'disconnected' | 'completed' | 'failed';

/** What the adapter asks the session repository to apply. */
export interface VoiceSessionEvent {
  readonly companyId: string;
  readonly numberId: string;
  readonly callId: string;
  readonly callerNumber: string;
  readonly toNumber: string;
  readonly eventId: string;
  readonly sequence: number;
  readonly occurredAt: string;
  readonly kind: 'call_answered' | 'speech_transcript' | 'call_disconnected' | 'call_failed';
  readonly segments?: readonly VoiceTranscriptSegment[];
  readonly disconnectReason?: VoiceDisconnectReason;
  readonly reportedConsent?: Consent | null;
}

/**
 * The outcome of a session write.
 *
 * `duplicate`, `out_of_order` and `ignored_after_disconnect` leave the record
 * unchanged. A disconnect is terminal: no later event may move a call back to
 * `active`, which is what makes recovery after a dropped call deterministic even when
 * provider retries arrive out of order.
 */
export type VoiceSessionTransition =
  | { readonly kind: 'applied'; readonly session: VoiceCallSession }
  | { readonly kind: 'duplicate'; readonly session: VoiceCallSession }
  | { readonly kind: 'out_of_order'; readonly session: VoiceCallSession }
  | { readonly kind: 'ignored_after_disconnect'; readonly session: VoiceCallSession }
  /**
   * The event names another caller or another registered number than the call it belongs to.
   * The persisted state is returned unchanged: a lifecycle event may not move a call's identity,
   * and no caller can adopt another call by naming it.
   */
  | { readonly kind: 'scope_mismatch'; readonly session: VoiceCallSession }
  | { readonly kind: 'not_found' };

export interface VoiceConsentInput {
  readonly companyId: string;
  readonly callId: string;
  readonly status: 'granted' | 'withheld' | 'not_requested';
  readonly consentId: string;
  readonly capturedAt: string;
  readonly evidence: VoiceSmsConsentRecord['evidence'];
  readonly to?: string;
}

export interface RecordSmsConsentInput {
  readonly companyId: string;
  readonly callId: string;
  /** Already validated by `validateConsentCapture`; stored as captured. */
  readonly consent: VoiceSmsConsentRecord;
}

export interface VerifiedCaseLink {
  readonly companyId: string;
  readonly callId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly linkedAt: string;
}

/**
 * The verified case and verification one call carries.
 *
 * It is the pair C's verification wrote with `linkVerifiedCase`, read back from the persisted
 * session. Nothing else establishes it: a phone number, a transcript or the caller's own
 * document never supplies one.
 */
export interface VoiceCaseAuthority {
  readonly caseId: string;
  readonly verificationId: string;
}

/**
 * A fixed prompt this channel may speak before a call is linked to a case.
 *
 * A pre-case turn is one of these named instructions and nothing else: it carries no text, case,
 * claim or record detail of its own, so it is a separate, narrower operation than a case-bearing
 * reply rather than a reply with its case field left out.
 */
export type VoiceNeutralPrompt = 'greeting' | 'verification_instruction';

/** The only place voice call state is written. */
export interface VoiceCallSessionRepository {
  /**
   * Applies one lifecycle event. Implementations must be atomic and idempotent on
   * `(companyId, callId, eventId)` and must not move a disconnected call back to
   * active.
   */
  applyEvent(event: VoiceSessionEvent): Promise<VoiceSessionTransition>;
  findById(companyId: string, callId: string): Promise<VoiceCallSession | null>;
  /** Most recently updated call for this caller inside the company, for reconnect. */
  findLatestForCaller(companyId: string, callerNumber: string): Promise<VoiceCallSession | null>;
  /** Records explicit SMS consent, idempotent on `consentId`. */
  recordConsent(input: RecordSmsConsentInput): Promise<VoiceSessionTransition>;
  /** Called by C after verification; the voice channel never links a case itself. */
  linkVerifiedCase(input: VerifiedCaseLink): Promise<VoiceCallSession | null>;
}

/**
 * What a returning caller may be told about a previous call.
 *
 * It carries no case id: whether a case is linked is a boolean, so a shared handset
 * learns nothing from calling back. Verification decides what is disclosed next.
 */
export type VoiceReconnectResult =
  | { readonly kind: 'no_prior_call' }
  | {
      readonly kind: 'prior_call';
      readonly callId: string;
      readonly callerNumber: string;
      readonly state: VoiceCallState;
      readonly disconnectedAt: string | null;
      readonly hasLinkedCase: boolean;
      readonly requiresVerification: true;
    };

/** Whether an SMS confirmation may be sent, and to which number. */
export type SmsConfirmationAuthorization =
  | {
      readonly allowed: true;
      readonly companyId: string;
      readonly callId: string;
      readonly to: string;
      readonly consentId: string;
      readonly capturedAt: string;
    }
  | {
      readonly allowed: false;
      readonly reason:
        | 'no_call_session'
        | 'consent_not_requested'
        | 'consent_withheld'
        | 'consent_evidence_missing'
        | 'destination_missing'
        | 'destination_invalid';
    };

/**
 * An outbound message offered to a voice call.
 *
 * Sending is refused — not silently improvised — when the message belongs to another
 * company or another channel, because a reply must go back on the channel and company
 * that produced it.
 */
export class VoiceChannelScopeError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'VoiceChannelScopeError';
  }
}

/** A consent capture that cannot be accepted as explicit. */
export class VoiceConsentError extends Error {
  readonly reason:
    | 'granted_without_explicit_evidence'
    | 'granted_without_destination'
    | 'granted_without_consent_id'
    | 'withheld_with_confirmation_evidence'
    | 'invalid_destination'
    | 'not_requested_with_evidence';

  constructor(reason: VoiceConsentError['reason'], detail: string) {
    super(detail);
    this.name = 'VoiceConsentError';
    this.reason = reason;
  }
}
