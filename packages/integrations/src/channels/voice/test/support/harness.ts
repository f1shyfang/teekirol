import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  FIXTURE_KEY_ID,
  FIXTURE_NOW,
  FIXTURE_NUMBER,
  FIXTURE_SECRET,
  FixtureVoiceCodec,
  createFixtureVoiceChannel,
  fixtureProvisionedNumber,
  type FixtureRecording,
  type FixtureVoiceChannel,
} from '../../fixtures.js';
import { signCallbackBody } from '../../signature.js';
import type {
  ProvisionedVoiceNumber,
  VoiceCallbackRequest,
  VoiceProviderEvent,
  VoiceTranscriptSegment,
} from '../../types.js';

/**
 * Shared setup for the voice channel tests.
 *
 * The repository root is found by walking up from the compiled test directory, so the
 * checked-in contract fixtures under `packages/shared-types/fixtures/v1` can be read
 * and compared with what the channel produces.
 */

function findRepositoryRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 10; depth += 1) {
    if (existsSync(resolve(directory, 'packages', 'shared-types', 'fixtures', 'v1', 'manifest.json'))) {
      return directory;
    }
    directory = dirname(directory);
  }
  throw new Error(`could not find the repository root above ${__dirname}`);
}

export const REPOSITORY_ROOT = findRepositoryRoot();

/** The shape of `inbound-message.voice-transcript.json`, the contract example. */
export interface VoiceFixtureDocument {
  readonly contractVersion: string;
  readonly messageId: string;
  readonly companyId: string;
  readonly delivery: {
    readonly channel: string;
    readonly deliveryId: string;
    readonly receivedAt: string;
    readonly provider: string;
    readonly authenticated: boolean;
    readonly attempts: number;
  };
  readonly from: { readonly channel: string; readonly address: string };
  readonly contentType: string;
  readonly text: string;
  readonly consent?: { readonly status: string; readonly capturedAt?: string; readonly consentId?: string };
}

export function loadVoiceTranscriptFixture(): VoiceFixtureDocument {
  const path = resolve(
    REPOSITORY_ROOT,
    'packages',
    'shared-types',
    'fixtures',
    'v1',
    'valid',
    'inbound-message.voice-transcript.json',
  );
  return JSON.parse(readFileSync(path, 'utf8')) as VoiceFixtureDocument;
}

export function loadOutboundFixture(name: string): Record<string, unknown> {
  const path = resolve(REPOSITORY_ROOT, 'packages', 'shared-types', 'fixtures', 'v1', 'valid', name);
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** A channel wired to fakes with a fixed clock, so a run replays exactly. */
export function fixtureChannel(
  options: {
    readonly numbers?: readonly ProvisionedVoiceNumber[];
    readonly clock?: () => string;
    readonly ids?: () => string;
    /** Recordings this fixture deployment may transcribe. Nothing else is authorised. */
    readonly recordings?: readonly FixtureRecording[];
    readonly maxAudioDurationMs?: number;
  } = {},
): FixtureVoiceChannel {
  return createFixtureVoiceChannel({
    clock: options.clock ?? (() => FIXTURE_NOW),
    ...(options.numbers === undefined ? {} : { numbers: options.numbers }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
    ...(options.recordings === undefined ? {} : { recordings: options.recordings }),
    ...(options.maxAudioDurationMs === undefined
      ? {}
      : { maxAudioDurationMs: options.maxAudioDurationMs }),
  });
}

export function segment(
  text: string,
  overrides: Partial<VoiceTranscriptSegment> = {},
): VoiceTranscriptSegment {
  return { text, offsetMs: 0, final: true, sensitivity: 'content', ...overrides };
}

/** An answered call with one transcript event, ready to send. */
export function transcriptEvent(
  options: {
    readonly eventId?: string;
    readonly sequence?: number;
    readonly callId?: string;
    readonly fromNumber?: string;
    readonly toNumber?: string;
    readonly occurredAt?: string;
    readonly segments?: readonly VoiceTranscriptSegment[];
    readonly companyId?: string;
  } = {},
): VoiceProviderEvent {
  return {
    kind: 'speech_transcript',
    eventId: options.eventId ?? 'voice-event-0001',
    sequence: options.sequence ?? 2,
    occurredAt: options.occurredAt ?? FIXTURE_NOW,
    call: {
      callId: options.callId ?? 'voice-call-fixture01',
      fromNumber: options.fromNumber ?? FIXTURE_CALLER,
      toNumber: options.toNumber ?? FIXTURE_NUMBER,
    },
    segments: options.segments ?? [segment('I need to move my booking to Friday please')],
    ...(options.companyId === undefined ? { companyId: FIXTURE_COMPANY_ID } : { companyId: options.companyId }),
  };
}

export function answeredEvent(
  options: { readonly callId?: string; readonly sequence?: number; readonly eventId?: string } = {},
): VoiceProviderEvent {
  return {
    kind: 'call_answered',
    eventId: options.eventId ?? 'voice-event-0000',
    sequence: options.sequence ?? 1,
    occurredAt: FIXTURE_NOW,
    call: {
      callId: options.callId ?? 'voice-call-fixture01',
      fromNumber: FIXTURE_CALLER,
      toNumber: FIXTURE_NUMBER,
    },
  };
}

export function disconnectedEvent(
  options: {
    readonly eventId?: string;
    readonly sequence?: number;
    readonly callId?: string;
    readonly reason?: 'caller_hangup' | 'network_drop' | 'provider_timeout' | 'completed';
  } = {},
): VoiceProviderEvent {
  return {
    kind: 'call_disconnected',
    eventId: options.eventId ?? 'voice-event-0009',
    sequence: options.sequence ?? 9,
    occurredAt: FIXTURE_NOW,
    call: {
      callId: options.callId ?? 'voice-call-fixture01',
      fromNumber: FIXTURE_CALLER,
      toNumber: FIXTURE_NUMBER,
    },
    reason: options.reason ?? 'caller_hangup',
  };
}

/**
 * Signs an event without consulting the provisioned directory.
 *
 * Used for the callbacks that must be refused — an unknown number, a rotated key — where
 * the fixture transport would rightly refuse to sign.
 */
export async function signedCallback(
  event: VoiceProviderEvent,
  options: {
    readonly keyId?: string;
    readonly secret?: string;
    readonly timestamp?: number;
    readonly clock?: () => string;
    readonly omitSignature?: boolean;
    readonly omitKeyId?: boolean;
    readonly omitTimestamp?: boolean;
    readonly tamperBody?: string;
  } = {},
): Promise<VoiceCallbackRequest> {
  const clock = options.clock ?? (() => FIXTURE_NOW);
  const codec = new FixtureVoiceCodec();
  const rawBody = options.tamperBody ?? codec.format(event);
  const receivedAt = clock();
  const timestamp = options.timestamp ?? Math.floor(Date.parse(receivedAt) / 1000);
  const signed = await signCallbackBody({
    keyId: options.keyId ?? FIXTURE_KEY_ID,
    secret: options.secret ?? FIXTURE_SECRET,
    timestamp,
    rawBody,
  });

  const headers: Record<string, string> = {};
  if (options.omitKeyId !== true) headers['x-voice-key-id'] = options.keyId ?? FIXTURE_KEY_ID;
  if (options.omitTimestamp !== true) headers['x-voice-timestamp'] = String(timestamp);
  if (options.omitSignature !== true) headers['x-voice-signature'] = `v1=${signed.signature}`;
  return { rawBody, headers, receivedAt };
}

/** A number whose credential was revoked before the fixture instant. */
export function numberWithRevokedCredential(): ProvisionedVoiceNumber {
  const base = fixtureProvisionedNumber();
  return {
    ...base,
    credentials: base.credentials.map((credential) => ({
      ...credential,
      revokedAt: '2026-02-01T00:00:00.000Z',
    })),
  };
}

export { FIXTURE_CALLER, FIXTURE_COMPANY_ID, FIXTURE_KEY_ID, FIXTURE_NOW, FIXTURE_NUMBER, FIXTURE_SECRET };
