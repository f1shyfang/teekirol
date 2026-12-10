import { consentSchema } from '@teekirol/shared-types';
import type { DeliveryOutcome, InboundDeliveryRepository, RecordInboundDeliveryInput } from '@teekirol/shared-types';

import { VoiceChannelAdapter } from './adapter.js';
import { createFixtureChannelGuard, type FixtureChannelGuard } from '../../testing/guard.js';
import type { VoiceChannelDependencies } from './adapter.js';
import { HmacSha256SignatureVerifier, signCallbackBody } from './signature.js';
import { applyVoiceSessionEvent } from './session.js';
import type {
  ProvisionedVoiceNumber,
  ProvisionedVoiceNumberDirectory,
  RecordSmsConsentInput,
  SpeechAudioAuthorization,
  SpeechAudioAuthorizationRequest,
  SpeechAudioAuthorizer,
  SpeechAudioFormat,
  SpeechOutputPort,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
  SpeechToTextPort,
  SpeechTranscriptRequest,
  SpeechTranscriptResult,
  VerifiedCaseLink,
  VoiceAudioReference,
  VoiceCallSession,
  VoiceCallSessionRepository,
  VoiceCallbackRequest,
  VoiceDisconnectReason,
  VoiceGatewayPort,
  VoiceProviderCodec,
  VoiceProviderEvent,
  VoiceSessionEvent,
  VoiceSessionTransition,
  VoiceSpeakRequest,
  VoiceSpeakResult,
  VoiceTranscriptSegment,
} from './types.js';
import {
  VoiceChannelScopeError,
  VoicePayloadError,
  isE164,
  isProviderCallId,
  isProviderEventId,
  isSupportedSpeechFormat,
} from './types.js';

/**
 * Fakes for the voice channel.
 *
 * These implementations are transport fixtures: they show the shape of each port, make
 * the channel testable without a telephony account, and are the seam a deployment
 * replaces with a provider client and a database repository. They are not provider
 * sandbox evidence and they do not make a live call.
 */

/** A provisioned Australian number directory that is fixed at construction. */
export class StaticProvisionedNumberDirectory implements ProvisionedVoiceNumberDirectory {
  constructor(private readonly numbers: readonly ProvisionedVoiceNumber[]) {}

  async findByNumber(number: string): Promise<ProvisionedVoiceNumber | null> {
    return this.numbers.find((candidate) => candidate.number === number) ?? null;
  }
}

/** Deduplicates deliveries in memory, using the shared repository contract. */
export class InMemoryInboundDeliveryRepository implements InboundDeliveryRepository {
  private readonly accepted = new Map<string, { readonly messageId: string; readonly receivedAt: string }>();

  async recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome> {
    const key = [
      input.companyId,
      input.subscription.channel,
      input.endpointRef ?? '',
      input.subscription.address,
      input.subscription.deliveryId,
    ].join('|');
    const existing = this.accepted.get(key);
    if (existing !== undefined) {
      return { kind: 'duplicate', messageId: existing.messageId, firstReceivedAt: existing.receivedAt };
    }
    this.accepted.set(key, { messageId: input.messageId, receivedAt: input.subscription.receivedAt });
    return { kind: 'accepted', messageId: input.messageId };
  }

  get acceptedDeliveries(): number {
    return this.accepted.size;
  }
}

/**
 * Persists call state in memory with the reference session semantics.
 *
 * A database implementation (B, J) replaces this; the rules it must reproduce are in
 * `applyVoiceSessionEvent`, including the rule that a disconnected call never returns
 * to active.
 */
export class InMemoryVoiceCallSessionRepository implements VoiceCallSessionRepository {
  private readonly sessions = new Map<string, VoiceCallSession>();

  async applyEvent(event: VoiceSessionEvent): Promise<VoiceSessionTransition> {
    const key = `${event.companyId}|${event.callId}`;
    const current = this.sessions.get(key) ?? null;
    const transition = applyVoiceSessionEvent(current, event);
    if (transition.kind === 'applied') this.sessions.set(key, transition.session);
    return transition;
  }

  async findById(companyId: string, callId: string): Promise<VoiceCallSession | null> {
    return this.sessions.get(`${companyId}|${callId}`) ?? null;
  }

  async findLatestForCaller(companyId: string, callerNumber: string): Promise<VoiceCallSession | null> {
    const matches = [...this.sessions.values()]
      .filter((session) => session.companyId === companyId && session.callerNumber === callerNumber)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    return matches[0] ?? null;
  }

  async recordConsent(input: RecordSmsConsentInput): Promise<VoiceSessionTransition> {
    const key = `${input.companyId}|${input.callId}`;
    const current = this.sessions.get(key);
    if (current === undefined) return { kind: 'not_found' };
    if (current.smsConsent?.consentId === input.consent.consentId) {
      return { kind: 'duplicate', session: current };
    }
    const updated: VoiceCallSession = {
      ...current,
      smsConsent: input.consent,
      // Consent may be captured slightly out of order; the record never moves backwards.
      updatedAt:
        Date.parse(input.consent.capturedAt) > Date.parse(current.updatedAt)
          ? input.consent.capturedAt
          : current.updatedAt,
    };
    this.sessions.set(key, updated);
    return { kind: 'applied', session: updated };
  }

  async linkVerifiedCase(input: VerifiedCaseLink): Promise<VoiceCallSession | null> {
    const key = `${input.companyId}|${input.callId}`;
    const current = this.sessions.get(key);
    if (current === undefined) return null;
    if (current.caseId !== null && current.caseId !== input.caseId) {
      throw new VoiceChannelScopeError(
        `call ${input.callId} is already linked to another case; identity must be re-established`,
      );
    }
    const updated: VoiceCallSession = {
      ...current,
      caseId: input.caseId,
      verificationId: input.verificationId,
      updatedAt: input.linkedAt,
    };
    this.sessions.set(key, updated);
    return updated;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }
}

const DISCONNECT_REASONS: readonly VoiceDisconnectReason[] = [
  'caller_hangup',
  'network_drop',
  'provider_timeout',
  'provider_error',
  'completed',
];

const CALL_FAILURE_REASONS = ['provider_timeout', 'transport', 'provider_error'] as const;

function invalid(reason: VoicePayloadError['reason'], detail: string): never {
  throw new VoicePayloadError(reason, detail);
}

function requireString(value: unknown, field: string, reason: VoicePayloadError['reason']): string {
  if (typeof value !== 'string' || value.length === 0) invalid(reason, `${field} must be a non-empty string`);
  return value as string;
}

function requireTimestamp(value: unknown, field: string): string {
  const text = requireString(value, field, 'unparsable_payload');
  if (!Number.isFinite(Date.parse(text))) invalid('unparsable_payload', `${field} is not a timestamp`);
  return text;
}

/**
 * The fixture provider's JSON body.
 *
 * ```json
 * {
 *   "provider": "au-voice",
 *   "eventId": "voice-call-3f9a12-0001",
 *   "kind": "speech_transcript",
 *   "sequence": 2,
 *   "occurredAt": "2026-03-04T02:15:00.000Z",
 *   "call": { "callId": "voice-call-3f9a12", "fromNumber": "+61412345678", "toNumber": "+61255501234" },
 *   "segments": [{ "text": "I need to move my booking to Friday", "offsetMs": 0, "final": true }]
 * }
 * ```
 */
export class FixtureVoiceCodec implements VoiceProviderCodec {
  readonly provider = 'au-voice';

  parse(rawBody: string): VoiceProviderEvent {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      invalid('unparsable_payload', 'the body is not JSON');
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      invalid('unparsable_payload', 'the body is not a JSON object');
    }
    const record = body as Record<string, unknown>;

    const eventId = requireString(record['eventId'], 'eventId', 'unparsable_payload');
    if (!isProviderEventId(eventId)) invalid('unparsable_payload', 'eventId has an unsupported form');
    const kind = requireString(record['kind'], 'kind', 'unparsable_payload');
    const sequence = record['sequence'];
    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1) {
      invalid('event_sequence_invalid', 'sequence must be a positive integer');
    }
    const occurredAt = requireTimestamp(record['occurredAt'], 'occurredAt');

    const call = record['call'];
    if (call === null || typeof call !== 'object' || Array.isArray(call)) {
      invalid('invalid_call_reference', 'call is missing');
    }
    const callRecord = call as Record<string, unknown>;
    const callId = requireString(callRecord['callId'], 'call.callId', 'invalid_call_reference');
    if (!isProviderCallId(callId)) invalid('invalid_call_reference', 'call.callId has an unsupported form');
    const fromNumber = requireString(callRecord['fromNumber'], 'call.fromNumber', 'invalid_call_reference');
    const toNumber = requireString(callRecord['toNumber'], 'call.toNumber', 'invalid_call_reference');
    if (!isE164(fromNumber) || !isE164(toNumber)) {
      invalid('invalid_call_reference', 'call numbers must be E.164');
    }

    const envelope = {
      eventId,
      sequence,
      occurredAt,
      call: { callId, fromNumber, toNumber },
      ...(record['companyId'] === undefined
        ? {}
        : { companyId: requireString(record['companyId'], 'companyId', 'unparsable_payload') }),
      ...(record['consent'] === undefined ? {} : { consent: requireConsent(record['consent']) }),
    };

    switch (kind) {
      case 'call_answered':
        return { ...envelope, kind: 'call_answered' };
      case 'speech_transcript':
        return { ...envelope, kind: 'speech_transcript', segments: requireSegments(record['segments']) };
      case 'speech_audio': {
        const audio = record['audio'];
        if (audio === null || typeof audio !== 'object' || Array.isArray(audio)) {
          invalid('unparsable_payload', 'audio is missing');
        }
        const audioRecord = audio as Record<string, unknown>;
        const assetId = requireString(audioRecord['assetId'], 'audio.assetId', 'unparsable_payload');
        const offsetMs = record['offsetMs'];
        if (typeof offsetMs !== 'number' || offsetMs < 0) {
          invalid('unparsable_payload', 'offsetMs must be a non-negative number');
        }
        return {
          ...envelope,
          kind: 'speech_audio',
          audio: {
            assetId,
            ...(typeof audioRecord['durationMs'] === 'number' ? { durationMs: audioRecord['durationMs'] } : {}),
            // The claimed format travels with the event so the authorizer can refuse it; it is
            // never trusted as a bound, and an unrecognised one is carried through so the
            // authorizer can fail closed on it.
            ...(typeof audioRecord['format'] === 'string'
              ? { format: audioRecord['format'] as VoiceAudioReference['format'] }
              : {}),
          },
          offsetMs,
        };
      }
      case 'call_disconnected': {
        const reason = requireString(record['reason'], 'reason', 'unparsable_payload');
        if (!DISCONNECT_REASONS.includes(reason as VoiceDisconnectReason)) {
          invalid('unparsable_payload', `reason ${reason} is not a disconnect reason`);
        }
        return { ...envelope, kind: 'call_disconnected', reason: reason as VoiceDisconnectReason };
      }
      case 'call_failed': {
        const reason = requireString(record['reason'], 'reason', 'unparsable_payload');
        if (!CALL_FAILURE_REASONS.includes(reason as (typeof CALL_FAILURE_REASONS)[number])) {
          invalid('unparsable_payload', `reason ${reason} is not a failure reason`);
        }
        return { ...envelope, kind: 'call_failed', reason: reason as (typeof CALL_FAILURE_REASONS)[number] };
      }
      default:
        return invalid('unparsable_payload', `kind ${kind} is not supported`);
    }
  }

  /** Serialises an event into the fixture transport's body. */
  format(event: VoiceProviderEvent): string {
    return JSON.stringify({ provider: this.provider, ...event });
  }
}

function requireConsent(value: unknown) {
  const parsed = consentSchema.safeParse(value);
  if (!parsed.success) invalid('invalid_consent', 'consent does not match the shared consent contract');
  return parsed.data;
}

function requireSegments(value: unknown): readonly VoiceTranscriptSegment[] {
  if (!Array.isArray(value) || value.length === 0) {
    invalid('invalid_transcript', 'segments must be a non-empty array');
  }
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return invalid('invalid_transcript', `segments[${index}] is not an object`);
    }
    const segment = entry as Record<string, unknown>;
    const text = requireString(segment['text'], `segments[${index}].text`, 'invalid_transcript');
    const offsetMs = segment['offsetMs'];
    if (typeof offsetMs !== 'number' || offsetMs < 0) {
      invalid('invalid_transcript', `segments[${index}].offsetMs must be a non-negative number`);
    }
    const sensitivity = segment['sensitivity'] ?? 'content';
    if (sensitivity !== 'content' && sensitivity !== 'verification_response') {
      invalid('invalid_transcript', `segments[${index}].sensitivity is not recognised`);
    }
    return {
      text,
      offsetMs,
      final: segment['final'] === undefined ? true : segment['final'] === true,
      sensitivity: sensitivity as VoiceTranscriptSegment['sensitivity'],
    };
  });
}

export interface FixtureVoiceTransportOptions {
  readonly directory: ProvisionedVoiceNumberDirectory;
  readonly codec?: FixtureVoiceCodec;
  readonly clock?: () => string;
}

/**
 * Signs callbacks exactly as the provider would.
 *
 * Every override exists so a test can build a callback that *must* be refused: an
 * unknown key id, a wrong secret, a timestamp outside the window, or missing headers.
 */
export class FixtureVoiceTransport {
  private readonly codec: FixtureVoiceCodec;
  private readonly clock: () => string;

  constructor(private readonly options: FixtureVoiceTransportOptions) {
    this.codec = options.codec ?? new FixtureVoiceCodec();
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  async callback(
    event: VoiceProviderEvent,
    overrides: {
      readonly keyId?: string;
      readonly secret?: string;
      readonly timestamp?: number;
      readonly omitSignature?: boolean;
      readonly omitKeyId?: boolean;
      readonly omitTimestamp?: boolean;
    } = {},
  ): Promise<VoiceCallbackRequest> {
    const number = await this.options.directory.findByNumber(event.call.toNumber);
    if (number === null) {
      throw new Error(`fixture transport: ${event.call.toNumber} is not provisioned in the fixture directory`);
    }
    const credential = overrides.keyId === undefined
      ? number.credentials[0]
      : number.credentials.find((candidate) => candidate.keyId === overrides.keyId);
    const keyId = overrides.keyId ?? number.credentials[0]?.keyId ?? 'fixture-key';
    const secret = overrides.secret ?? credential?.secret;
    if (secret === undefined) {
      throw new Error(`fixture transport: no credential ${keyId} for ${number.number}`);
    }

    const rawBody = this.codec.format(event);
    const receivedAt = this.clock();
    const timestamp = overrides.timestamp ?? Math.floor(Date.parse(receivedAt) / 1000);
    const signed = await signCallbackBody({ keyId, secret, timestamp, rawBody });

    const headers: Record<string, string> = {};
    if (overrides.omitKeyId !== true) headers['x-voice-key-id'] = keyId;
    if (overrides.omitTimestamp !== true) headers['x-voice-timestamp'] = String(timestamp);
    if (overrides.omitSignature !== true) headers['x-voice-signature'] = `v1=${signed.signature}`;

    return { rawBody, headers, receivedAt };
  }
}

/** One recording this fixture deployment will hand to speech-to-text. */
export interface FixtureRecording {
  readonly assetId: string;
  /** Trusted duration of the recording. This, not the provider's claim, is the bound. */
  readonly durationMs: number;
  readonly format: SpeechAudioFormat;
  /** Optional exact-scope binding: only this company's call on this number may use it. */
  readonly companyId?: string;
  readonly callId?: string;
  readonly numberId?: string;
}

/**
 * The fixture allowlist for speech-to-text.
 *
 * Only a recording a test (or the fixture composition) registered by asset id is transcribed,
 * and only for the call, number and company it was registered against. An unknown asset, an
 * unsupported format or a mismatched scope is refused, so no fixture path can turn an
 * arbitrary provider asset id into transcribed customer speech.
 */
export class FixtureSpeechAudioAuthorizer implements SpeechAudioAuthorizer {
  private readonly recordings = new Map<string, FixtureRecording>();
  readonly requests: SpeechAudioAuthorizationRequest[] = [];

  constructor(recordings: readonly FixtureRecording[] = []) {
    for (const recording of recordings) this.allow(recording);
  }

  allow(recording: FixtureRecording): void {
    this.recordings.set(recording.assetId, recording);
  }

  async authorize(request: SpeechAudioAuthorizationRequest): Promise<SpeechAudioAuthorization> {
    this.requests.push(request);
    const known = this.recordings.get(request.assetId);
    if (known === undefined) {
      return {
        kind: 'refused',
        reason: 'audio_not_authorized',
        detail: 'the recording is not on this deployment\'s fixture allowlist',
      };
    }
    if (
      (known.companyId !== undefined && known.companyId !== request.companyId) ||
      (known.callId !== undefined && known.callId !== request.callId) ||
      (known.numberId !== undefined && known.numberId !== request.numberId)
    ) {
      return {
        kind: 'refused',
        reason: 'audio_not_authorized',
        detail: 'the recording is allowlisted for a different company, call or number',
      };
    }
    if (!isSupportedSpeechFormat(known.format)) {
      return {
        kind: 'refused',
        reason: 'unsupported_audio',
        detail: 'the recording format is not one this channel transcribes',
      };
    }
    return { kind: 'authorized', durationMs: known.durationMs, format: known.format };
  }
}

/** Speech-to-text fake with queued transcripts per recording. */
export class FixtureSpeechToText implements SpeechToTextPort {
  readonly requests: SpeechTranscriptRequest[] = [];
  private readonly transcripts = new Map<string, SpeechTranscriptResult>();

  constructor(private readonly clock: () => string = () => new Date().toISOString()) {}

  queueTranscript(assetId: string, result: SpeechTranscriptResult): void {
    this.transcripts.set(assetId, result);
  }

  async transcribe(request: SpeechTranscriptRequest): Promise<SpeechTranscriptResult> {
    this.requests.push(request);
    const queued = this.transcripts.get(request.audio.assetId);
    if (queued !== undefined) return queued;
    return {
      status: 'unavailable',
      detail: `no transcript is queued for ${request.audio.assetId}`,
      observedAt: this.clock(),
    };
  }
}

/** Speech output fake: records the text it was asked to voice. */
export class FixtureSpeechOutput implements SpeechOutputPort {
  readonly requests: SpeechSynthesisRequest[] = [];
  private failure: string | null;

  constructor(private readonly clock: () => string = () => new Date().toISOString(), failure: string | null = null) {
    this.failure = failure;
  }

  failWith(detail: string | null): void {
    this.failure = detail;
  }

  async synthesize(request: SpeechSynthesisRequest): Promise<SpeechSynthesisResult> {
    this.requests.push(request);
    if (this.failure !== null) {
      return { status: 'failed', detail: this.failure, observedAt: this.clock() };
    }
    const durationMs = Math.max(500, request.text.length * 60);
    return {
      status: 'ok',
      audio: { assetId: `fixture-speech-${this.requests.length}`, durationMs, format: request.format },
      durationMs,
      observedAt: this.clock(),
    };
  }
}

/** Telephony transport fake: records what would have been spoken. */
export class FixtureVoiceGateway implements VoiceGatewayPort {
  readonly spoken: VoiceSpeakRequest[] = [];
  private endedCalls = new Set<string>();
  private failure: string | null = null;

  constructor(private readonly clock: () => string = () => new Date().toISOString()) {}

  /** Mark a call as already hung up, as the provider would report. */
  markEnded(callId: string): void {
    this.endedCalls.add(callId);
  }

  failWith(detail: string | null): void {
    this.failure = detail;
  }

  async speak(request: VoiceSpeakRequest): Promise<VoiceSpeakResult> {
    if (this.endedCalls.has(request.callId)) {
      return { status: 'call_ended', endedAt: this.clock() };
    }
    if (this.failure !== null) {
      return { status: 'failed', detail: this.failure, observedAt: this.clock() };
    }
    this.spoken.push(request);
    return { status: 'spoken', spokenAt: this.clock() };
  }
}

/** A deterministic UUID generator for fixture runs. */
export function fixtureIdGenerator(prefix = 0): () => string {
  let counter = prefix;
  return () => {
    counter += 1;
    const suffix = counter.toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

export const FIXTURE_COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const FIXTURE_NUMBER_ID = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
export const FIXTURE_NUMBER = '+61255501234';
export const FIXTURE_CALLER = '+61412345678';
export const FIXTURE_KEY_ID = 'au-voice-key-1';
export const FIXTURE_SECRET = 'fixture-callback-secret';
/** A fixed instant, so fixture runs replay exactly. */
export const FIXTURE_NOW = '2026-03-04T02:15:00.000Z';

/** The provisioned number used when a fixture run does not supply its own. */
export function fixtureProvisionedNumber(overrides: Partial<ProvisionedVoiceNumber> = {}): ProvisionedVoiceNumber {
  return {
    numberId: FIXTURE_NUMBER_ID,
    companyId: FIXTURE_COMPANY_ID,
    number: FIXTURE_NUMBER,
    country: 'AU',
    activeFrom: '2026-01-01T00:00:00.000Z',
    credentials: [
      {
        credentialId: '6b2c3d4e-5f60-4b7c-9d8e-0f1a2b3c4d5e',
        keyId: FIXTURE_KEY_ID,
        secret: FIXTURE_SECRET,
        notBefore: '2026-01-01T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

export interface FixtureVoiceChannel {
  readonly adapter: VoiceChannelAdapter;
  readonly transport: FixtureVoiceTransport;
  readonly directory: StaticProvisionedNumberDirectory;
  readonly deliveries: InMemoryInboundDeliveryRepository;
  readonly sessions: InMemoryVoiceCallSessionRepository;
  readonly speechToText: FixtureSpeechToText;
  readonly speechAudio: FixtureSpeechAudioAuthorizer;
  readonly speechOutput: FixtureSpeechOutput;
  readonly gateway: FixtureVoiceGateway;
  readonly dependencies: VoiceChannelDependencies;
  /** The guard every fixture transcript and spoken reply passes through. */
  readonly guard: FixtureChannelGuard;
}

/**
 * Wires the adapter to every fake for one fixture run.
 *
 * The clock and id generator are injected so a callback can be replayed byte for byte
 * and compared with the shared fixture documents.
 */
export function createFixtureVoiceChannel(
  options: {
    readonly numbers?: readonly ProvisionedVoiceNumber[];
    readonly clock?: () => string;
    readonly ids?: () => string;
    readonly guard?: FixtureChannelGuard;
    readonly withoutGuard?: boolean;
    readonly maxAudioDurationMs?: number;
    /** Recordings this fixture deployment may transcribe. Nothing else is authorised. */
    readonly recordings?: readonly FixtureRecording[];
    readonly withoutSpeechAudioAuthorizer?: boolean;
  } = {},
): FixtureVoiceChannel {
  const clock = options.clock ?? (() => FIXTURE_NOW);
  const directory = new StaticProvisionedNumberDirectory(options.numbers ?? [fixtureProvisionedNumber()]);
  const deliveries = new InMemoryInboundDeliveryRepository();
  const sessions = new InMemoryVoiceCallSessionRepository();
  const speechToText = new FixtureSpeechToText(clock);
  const speechAudio = new FixtureSpeechAudioAuthorizer(options.recordings ?? []);
  const speechOutput = new FixtureSpeechOutput(clock);
  const gateway = new FixtureVoiceGateway(clock);
  const guard = options.guard ?? createFixtureChannelGuard({ now: clock });
  const dependencies: VoiceChannelDependencies = {
    directory,
    codec: new FixtureVoiceCodec(),
    signatureVerifier: new HmacSha256SignatureVerifier(),
    deliveries,
    sessions,
    speechToText,
    ...(options.withoutSpeechAudioAuthorizer === true ? {} : { speechAudio }),
    speechOutput,
    gateway,
    clock,
    ids: options.ids ?? fixtureIdGenerator(),
    ...(options.withoutGuard === true ? {} : { guard: guard.guard }),
    ...(options.maxAudioDurationMs === undefined ? {} : { maxAudioDurationMs: options.maxAudioDurationMs }),
  };
  return {
    adapter: new VoiceChannelAdapter(dependencies),
    guard,
    transport: new FixtureVoiceTransport({ directory, clock }),
    directory,
    deliveries,
    sessions,
    speechToText,
    speechAudio,
    speechOutput,
    gateway,
    dependencies,
  };
}
