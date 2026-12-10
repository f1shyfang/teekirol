import assert from 'node:assert/strict';
import test from 'node:test';

import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  FIXTURE_KEY_ID,
  FIXTURE_NOW,
  FIXTURE_NUMBER,
  FIXTURE_SECRET,
  FixtureVoiceCodec,
  createFixtureVoiceChannel,
  fixtureIdGenerator,
  fixtureProvisionedNumber,
  type FixtureRecording,
} from '../fixtures.js';
import { signCallbackBody } from '../signature.js';
import type { ProvisionedVoiceNumber, VoiceCallbackRequest, VoiceProviderEvent } from '../types.js';
import {
  answeredEvent,
  disconnectedEvent,
  loadOutboundFixture,
  segment,
  transcriptEvent,
} from './support/harness.js';
import { createFixtureChannelGuard } from '../../../testing/guard.js';

/**
 * The platform guard around the voice adapter.
 *
 * Ingress: audio is bounded before speech-to-text, the complete joined turn is decided before
 * the contract truncates it, only the projection is persisted and a verification-only turn
 * never reaches the assistant. Egress: the exact reply is decided before synthesis.
 */

const EMAIL_SENTINEL = 'sentinel.person@reserved-sentinel.example';
const PHONE_SENTINEL = '+61412340001';
const CARD_SENTINEL = '4111 1111 1111 1111';
const SECOND_NUMBER = '+61255509999';

async function callback(event: VoiceProviderEvent): Promise<VoiceCallbackRequest> {
  const codec = new FixtureVoiceCodec();
  const rawBody = codec.format(event);
  const receivedAt = FIXTURE_NOW;
  const timestamp = Math.floor(Date.parse(receivedAt) / 1000);
  const signed = await signCallbackBody({
    keyId: FIXTURE_KEY_ID,
    secret: FIXTURE_SECRET,
    timestamp,
    rawBody,
  });
  return {
    rawBody,
    headers: {
      'x-voice-key-id': FIXTURE_KEY_ID,
      'x-voice-timestamp': String(timestamp),
      'x-voice-signature': `v1=${signed.signature}`,
    },
    receivedAt,
  };
}

function channelWith(
  options: {
    readonly guard?: ReturnType<typeof createFixtureChannelGuard>;
    readonly numbers?: readonly ProvisionedVoiceNumber[];
    readonly maxAudioDurationMs?: number;
    readonly recordings?: readonly FixtureRecording[];
    readonly withoutSpeechAudioAuthorizer?: boolean;
    readonly withoutGuard?: boolean;
  } = {},
) {
  return createFixtureVoiceChannel({
    clock: () => FIXTURE_NOW,
    ids: fixtureIdGenerator(),
    ...(options.guard === undefined ? {} : { guard: options.guard }),
    ...(options.numbers === undefined ? {} : { numbers: options.numbers }),
    ...(options.maxAudioDurationMs === undefined ? {} : { maxAudioDurationMs: options.maxAudioDurationMs }),
    ...(options.recordings === undefined ? {} : { recordings: options.recordings }),
    ...(options.withoutSpeechAudioAuthorizer === true ? { withoutSpeechAudioAuthorizer: true } : {}),
    ...(options.withoutGuard === true ? { withoutGuard: true } : {}),
  });
}

function pendingUpdateReply() {
  return loadOutboundFixture('outbound-message.pending-update.json') as unknown as import('@teekirol/shared-types').OutboundMessage;
}

test('a spoken address is decided on the whole joined turn and only the projection persists', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        segments: [segment('Move my booking to Friday and email'), segment(`${EMAIL_SENTINEL} the reference.`)],
      }),
    ),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;
  assert.equal(outcome.inbound.text.includes(EMAIL_SENTINEL), false);
  assert.match(outcome.inbound.text, /\[email\]/);
  assert.equal(outcome.session.transcript.some((span) => span.text.includes(EMAIL_SENTINEL)), false);
  const [decision] = channel.guard.decisions().filter((entry) => entry.direction === 'inbound');
  assert.equal(decision?.outcome, 'redact');
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(EMAIL_SENTINEL), false);
});

test('a card number withholds the turn, and nothing reaches the session or the assistant', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(transcriptEvent({ segments: [segment(`My card number is ${CARD_SENTINEL}`)] })),
  );

  assert.equal(outcome.kind, 'withheld');
  if (outcome.kind !== 'withheld') return;
  assert.equal(outcome.code, 'payment_credential');
  assert.equal(outcome.session.transcript.length, 0);
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(CARD_SENTINEL), false);
});

test('an interim span the final replaces is still decided, and its words are never persisted', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        segments: [
          // The provider's running recognition carried the address; the final does not.
          segment(`Move it to Friday and mail ${EMAIL_SENTINEL}`, { final: false }),
          segment('Move it to Friday please', { offsetMs: 800 }),
        ],
      }),
    ),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;
  // The complete candidate was decided, so the interim's address was redacted on the record...
  const [decision] = channel.guard.decisions().filter((entry) => entry.direction === 'inbound');
  assert.equal(decision?.outcome, 'redact');
  assert.deepEqual(decision?.reasonCodes, ['pii_email']);
  // ...and nothing that carried it was persisted or forwarded.
  assert.equal(JSON.stringify(outcome.session.transcript).includes(EMAIL_SENTINEL), false);
  assert.equal(outcome.inbound.text.includes(EMAIL_SENTINEL), false);
  assert.equal(JSON.stringify(channel.guard.checkpoints()).includes(EMAIL_SENTINEL), false);
});

test('an admitted turn keeps its own spans, offsets and finality in the session', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        segments: [
          segment('I need to move', { offsetMs: 200 }),
          segment('my booking to Friday please', { offsetMs: 900 }),
        ],
      }),
    ),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;
  assert.deepEqual(
    outcome.session.transcript.map((span) => ({ text: span.text, offsetMs: span.offsetMs, final: span.final })),
    [
      { text: 'I need to move', offsetMs: 200, final: true },
      { text: 'my booking to Friday please', offsetMs: 900, final: true },
    ],
  );
});

test('a masked turn is persisted as the single projection the decision admitted', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        segments: [
          segment('Move it to Friday', { offsetMs: 200 }),
          segment(`and mail ${EMAIL_SENTINEL}`, { offsetMs: 900 }),
        ],
      }),
    ),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;
  assert.equal(outcome.session.transcript.length, 1);
  const [span] = outcome.session.transcript;
  assert.equal(span?.final, true);
  assert.equal(span?.offsetMs, 200, 'the turn keeps its place on the audio timeline');
  assert.equal(span?.text.includes(EMAIL_SENTINEL), false);
  assert.match(span?.text ?? '', /\[email\]/);
  // The stored span is exactly the text the message carries.
  assert.equal(span?.text, outcome.inbound.text);
});

test('the complete candidate is accepted at exactly the inclusive cap', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(transcriptEvent({ segments: [segment('a'.repeat(8000))] })),
  );

  assert.equal(outcome.kind, 'message_accepted');
});

test('one code unit past the cap withholds the whole turn', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const outcome = await channel.adapter.acceptCallback(
    await callback(transcriptEvent({ segments: [segment('a'.repeat(8001))] })),
  );

  assert.equal(outcome.kind, 'withheld');
  if (outcome.kind !== 'withheld') return;
  assert.equal(outcome.code, 'body_too_large');
  assert.equal(outcome.session.transcript.length, 0);
});

test('a stricter tenant limit withholds the turn at its own ceiling', async () => {
  const tenantRevision: GuardSettingsRevision = {
    contractVersion: '1.0',
    companyId: FIXTURE_COMPANY_ID,
    revision: 2,
    publishedAt: FIXTURE_NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { messageBodyCodeUnits: 40 },
    pii: [{ piiClass: 'email', direction: 'inbound', handling: 'redact' }],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
  const guard = createFixtureChannelGuard({ now: () => FIXTURE_NOW, revision: tenantRevision });
  const channel = channelWith({ guard });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // Exactly the tenant ceiling is admitted; one more code unit is refused under the same revision.
  const atCeiling = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ eventId: 'voice-event-0200', sequence: 2, segments: [segment('b'.repeat(40))] }),
    ),
  );
  assert.equal(atCeiling.kind, 'message_accepted');

  const overCeiling = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ eventId: 'voice-event-0201', sequence: 3, segments: [segment('c'.repeat(41))] }),
    ),
  );
  assert.equal(overCeiling.kind, 'withheld');
  if (overCeiling.kind !== 'withheld') return;
  assert.equal(overCeiling.code, 'body_too_large');
});

test('the joined turn is decided before the contract truncates it', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const long = 'I need to move my booking to Friday please. '.repeat(220);
  const outcome = await channel.adapter.acceptCallback(
    await callback(transcriptEvent({ segments: [segment(long)] })),
  );

  assert.equal(outcome.kind, 'withheld');
  if (outcome.kind !== 'withheld') return;
  assert.equal(outcome.code, 'body_too_large');
  assert.equal(outcome.session.transcript.length, 0);
});

test('an authorised recording above the channel ceiling is refused before speech-to-text', async () => {
  const channel = channelWith({
    maxAudioDurationMs: 1_000,
    // The allowlist's own record of the recording is the bound, not the body's claim.
    recordings: [{ assetId: 'rec-fixture-long', durationMs: 900_000, format: 'audio/wav' }],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-long', durationMs: 900_000, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'audio_too_large');
  assert.equal(channel.speechToText.requests.length, 0);
});

test('the recording speech-to-text is given is the one the deployment authorised', async () => {
  const channel = channelWith({
    // The deployment's own record: 4.2 seconds of wav.
    recordings: [{ assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' }],
  });
  channel.speechToText.queueTranscript('rec-fixture-known', {
    status: 'ok',
    text: 'I need to move my booking to Friday',
    isFinal: true,
    languageVariant: 'en-AU',
    observedAt: FIXTURE_NOW,
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    // The body claims something quite different from the record, in every field.
    audio: { assetId: 'rec-fixture-known', durationMs: 180_000, format: 'audio/mpeg' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'message_accepted');
  // The port was given the trusted descriptor, not the object the provider body carried.
  assert.equal(channel.speechToText.requests.length, 1);
  assert.deepEqual(channel.speechToText.requests[0]?.audio, {
    assetId: 'rec-fixture-known',
    durationMs: 4_200,
    format: 'audio/wav',
  });
  assert.equal(JSON.stringify(channel.speechToText.requests[0]).includes('180000'), false);
});

test('a deployment with no guard is a retryable fault before any recording reaches speech-to-text', async () => {
  const channel = channelWith({
    recordings: [{ assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' }],
    withoutGuard: true,
  });
  // A lifecycle event moves durable call state, so it is measured like any other authenticated
  // callback: with no guard nothing measured it and nothing is applied.
  const lifecycle = await channel.adapter.acceptCallback(await callback(answeredEvent()));
  assert.equal(lifecycle.kind, 'guard_unavailable');
  assert.equal(await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01'), null);

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  // A missing durable guard has decided nothing, so nothing is acknowledged: the provider is
  // asked to retry instead of the turn being withheld as if it had been decided.
  assert.equal(outcome.kind, 'guard_unavailable');
  if (outcome.kind !== 'guard_unavailable') return;
  assert.equal(outcome.eventId, audioEvent.eventId);
  // Not even the authorisation is asked for: a deployment without a guard does no speech I/O.
  assert.equal(channel.speechToText.requests.length, 0);
  assert.equal(channel.speechAudio.requests.length, 0);
  // And no delivery was ever claimed, so the retry is decided rather than a duplicate.
  assert.equal(channel.deliveries.acceptedDeliveries, 0);

  const retry = await channel.adapter.acceptCallback(await callback(audioEvent));
  assert.equal(retry.kind, 'guard_unavailable');
  assert.equal(channel.speechToText.requests.length, 0);
});

test('a transcript turn is not persisted and stays retryable when the deployment has no guard', async () => {
  const channel = channelWith({ withoutGuard: true });
  const lifecycle = await channel.adapter.acceptCallback(await callback(answeredEvent()));
  assert.equal(lifecycle.kind, 'guard_unavailable');

  const outcome = await channel.adapter.acceptCallback(await callback(transcriptEvent()));

  assert.equal(outcome.kind, 'guard_unavailable');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  const session = await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session, null, 'no call state is written without a decision');
});

test('an unreachable guard is a retryable fault before authorisation or speech I/O', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({
    guard,
    recordings: [{ assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' }],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' },
    offsetMs: 0,
  };
  // The content-free scoped read is the first thing the adapter asks for, and it fails.
  guard.faults.fail(new Error('the settings ledger is down'));
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'guard_unavailable');
  assert.equal(channel.speechAudio.requests.length, 0);
  assert.equal(channel.speechToText.requests.length, 0);
  assert.equal(channel.deliveries.acceptedDeliveries, 1);

  // Once the guard answers, the same trusted fixture asset is transcribed exactly as registered.
  guard.faults.clear();
  const retried = await channel.adapter.acceptCallback(await callback(audioEvent));
  assert.equal(retried.kind === 'message_accepted' || retried.kind === 'transcription_failed', true);
  assert.equal(channel.speechAudio.requests.length, 1);
  assert.equal(channel.speechToText.requests.length, 1);
  assert.deepEqual(channel.speechToText.requests[0]?.audio, {
    assetId: 'rec-fixture-known',
    durationMs: 4_200,
    format: 'audio/wav',
  });
});

test('a recording the deployment will not transcribe is a durable typed refusal', async () => {
  const guard = createFixtureChannelGuard();
  // The trusted duration is above the channel's own ceiling, so this recording is refused
  // before the vendor is asked to transcribe anything.
  const channel = channelWith({
    guard,
    recordings: [{ assetId: 'rec-fixture-long', durationMs: 180_000, format: 'audio/wav' }],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-long', durationMs: 180_000, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'audio_too_large');
  // Fixed copy: no authorizer or provider sentence reaches the result.
  assert.equal(outcome.detail, 'the recording is longer than this channel transcribes');
  assert.equal(channel.speechToText.requests.length, 0);
  const [refusal] = guard.decisions();
  assert.equal(refusal?.outcome, 'block');
  assert.deepEqual(refusal?.reasonCodes, ['attachment_unsupported']);
  assert.equal(refusal?.channel, 'voice');
  assert.equal(refusal?.companyId, FIXTURE_COMPANY_ID);
});

test('an unrecordable audio refusal is a retryable fault, not a terminal answer', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({
    guard,
    recordings: [{ assetId: 'rec-fixture-long', durationMs: 180_000, format: 'audio/wav' }],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-long', durationMs: 180_000, format: 'audio/wav' },
    offsetMs: 0,
  };
  guard.faults.fail(new Error('the decision ledger is down'));
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'guard_unavailable');
  assert.equal(channel.deliveries.acceptedDeliveries, 1);
  assert.equal(channel.speechToText.requests.length, 0);
});

/** One authorised recording, as the deployment's own record describes it. */
const KNOWN_RECORDING: FixtureRecording = {
  assetId: 'rec-fixture-known',
  durationMs: 4_200,
  format: 'audio/wav',
};

/** The same recording presented by an allowlisted but different asset. */
const OTHER_RECORDING: FixtureRecording = {
  assetId: 'rec-fixture-other',
  durationMs: 4_200,
  format: 'audio/wav',
};

function spokenAudio(
  recording: FixtureRecording,
  options: { readonly callId?: string; readonly offsetMs?: number } = {},
): VoiceProviderEvent {
  return {
    ...transcriptEvent({
      segments: undefined,
      ...(options.callId === undefined ? {} : { callId: options.callId }),
    }),
    kind: 'speech_audio',
    // The body's own claim is ignored: only the deployment's record of the asset is used.
    audio: { assetId: recording.assetId, durationMs: recording.durationMs, format: recording.format },
    offsetMs: options.offsetMs ?? 0,
  };
}

function queueSpokenTurn(channel: ReturnType<typeof channelWith>, recording: FixtureRecording, text: string): void {
  channel.speechToText.queueTranscript(recording.assetId, {
    status: 'ok',
    text,
    isFinal: true,
    languageVariant: 'en-AU',
    observedAt: FIXTURE_NOW,
  });
}

test('a replayed recording is resumed from its checkpoint before speech-to-text is asked again', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The delivery is bound, read, admitted and claimed, then the completion cannot be written:
  // the sanitized checkpoint stays pending and the recording has been transcribed exactly once.
  guard.faults.failAfter(3, new Error('the decision ledger is down'));
  const interrupted = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(interrupted.kind, 'guard_unavailable');
  assert.equal(channel.speechToText.requests.length, 1);
  assert.equal(guard.checkpoints()[0]?.status, 'pending');

  // The provider retries the same recording. The keyed witness proves it is the same original,
  // so the checked checkpoint is resumed and the vendor is never asked for it a second time.
  guard.faults.clear();
  const resumed = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(resumed.kind, 'message_accepted');
  if (resumed.kind !== 'message_accepted') return;
  assert.match(resumed.inbound.text, /move my booking/i);
  assert.equal(channel.speechToText.requests.length, 1, 'the recording is not transcribed again');
  assert.equal(guard.decisions().length, 1, 'the resumed turn is not decided again');
  assert.equal(guard.checkpoints()[0]?.status, 'completed');
  const session = await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 1, 'the turn is stored once');

  // The turn is finished: a third delivery of the same recording answers from the checkpoint.
  const repeat = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));
  assert.equal(repeat.kind, 'duplicate');
  assert.equal(channel.speechToText.requests.length, 1);
});

test('a recording that is not the original bound to the delivery is refused, not resumed', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING, OTHER_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  queueSpokenTurn(channel, OTHER_RECORDING, 'I need to cancel everything');
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The first delivery of the recording is admitted and left pending by an interrupted completion.
  guard.faults.failAfter(3, new Error('the decision ledger is down'));
  await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));
  guard.faults.clear();
  assert.equal(guard.checkpoints()[0]?.status, 'pending');

  // A different allowlisted recording arrives under the same delivery identity. The witness is a
  // conflict, so the stored transcript is not resumed and neither recording is transcribed again.
  const refused = await channel.adapter.acceptCallback(await callback(spokenAudio(OTHER_RECORDING)));

  assert.equal(refused.kind, 'invalid_event');
  if (refused.kind !== 'invalid_event') return;
  assert.equal(refused.reason, 'audio_replay_conflict');
  assert.equal(
    channel.speechToText.requests.length,
    1,
    'the recording presented on the retry is never transcribed',
  );
  assert.equal(guard.checkpoints()[0]?.status, 'pending', 'the admitted checkpoint is untouched');
  // The refusal is a durable, content-free record: it names the delivery, never the recording.
  const refusal = guard.decisions().find((decision) => decision.reasonCodes.includes('replay_conflict'));
  assert.equal(refusal?.outcome, 'block');
  assert.equal(refusal?.channel, 'voice');
  assert.equal(refusal?.companyId, FIXTURE_COMPANY_ID);
  assert.equal(JSON.stringify(guard.decisions()).includes('rec-fixture'), false);
  assert.equal(JSON.stringify(guard.checkpoints()).includes('rec-fixture'), false);
});

test('the bound original names the call and the speech offset, not only the recording', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The delivery is admitted and left pending by an interrupted completion, so the checkpoint
  // and the witness of the first attempt are both there.
  guard.faults.failAfter(3, new Error('the decision ledger is down'));
  await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));
  guard.faults.clear();
  assert.equal(guard.checkpoints()[0]?.status, 'pending');
  assert.equal(channel.speechToText.requests.length, 1);
  assert.equal(channel.speechToText.requests[0]?.offsetMs, 0, 'the authenticated offset is what was read');

  // The same delivery identity and the same registered asset, read from a later offset: the
  // recording starts at a different span of speech, so it is not the original the checkpoint
  // was taken for and is neither resumed nor handed to the vendor again.
  const shifted = await channel.adapter.acceptCallback(
    await callback(spokenAudio(KNOWN_RECORDING, { offsetMs: 2_400 })),
  );
  assert.equal(shifted.kind, 'invalid_event');
  if (shifted.kind !== 'invalid_event') return;
  assert.equal(shifted.reason, 'audio_replay_conflict');
  assert.equal(channel.speechToText.requests.length, 1);
  assert.equal(guard.checkpoints()[0]?.status, 'pending', 'the admitted checkpoint is untouched');
});

test('a delivery that recorded no checkpoint is transcribed again on the same original', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The witness is recorded, then the admission cannot be written: there is no checkpoint and
  // the delivery is not claimed.
  guard.faults.failAfter(2, new Error('the decision ledger is down'));
  const interrupted = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(interrupted.kind, 'guard_unavailable');
  assert.equal(guard.checkpoints().length, 0);

  // The same original arrives again. Nothing was admitted here, so the witness proves the
  // delivery identical rather than proving a turn: the recording is read again, not refused.
  guard.faults.clear();
  const accepted = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(accepted.kind, 'message_accepted');
  assert.equal(channel.speechToText.requests.length, 2, 'the recording is transcribed again');
  assert.equal(guard.checkpoints().length, 1);
  assert.equal(guard.checkpoints()[0]?.status, 'completed');
});

test('a checkpoint whose original can no longer be proven is refused rather than resumed', async () => {
  const guard = createFixtureChannelGuard({ ttlSeconds: 0 });
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const first = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));
  assert.equal(first.kind, 'message_accepted');
  assert.equal(channel.speechToText.requests.length, 1);

  // The bounded comparison window has lapsed, so the stored projection cannot be attributed to
  // this delivery with confidence: it is neither resumed nor read from the vendor again.
  const refused = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(refused.kind, 'invalid_event');
  if (refused.kind !== 'invalid_event') return;
  assert.equal(refused.reason, 'audio_replay_conflict');
  assert.equal(channel.speechToText.requests.length, 1);
});

test('the session store deduplicates by the scoped event id, so a replay applies nothing twice', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const event = transcriptEvent();
  const first = await channel.adapter.acceptCallback(await callback(event));
  assert.equal(first.kind, 'message_accepted');
  const afterFirst = await channel.sessions.findById(FIXTURE_COMPANY_ID, event.call.callId);
  assert.equal(afterFirst?.transcript.length, 1);

  // The same provider event, replayed straight at the session store: the store itself reports a
  // duplicate for the scoped event id and leaves the call state exactly as it was.
  const number = fixtureProvisionedNumber();
  const duplicate = await channel.sessions.applyEvent({
    companyId: FIXTURE_COMPANY_ID,
    callId: event.call.callId,
    numberId: number.numberId,
    callerNumber: event.call.fromNumber,
    toNumber: number.number,
    kind: 'speech_transcript',
    sequence: event.sequence,
    eventId: event.eventId,
    occurredAt: event.occurredAt,
    segments: [segment('a different retry body')],
  });

  assert.equal(duplicate.kind, 'duplicate');
  const afterReplay = await channel.sessions.findById(FIXTURE_COMPANY_ID, event.call.callId);
  assert.deepEqual(afterReplay, afterFirst);
});

test('a whitespace-only turn is measured against the cap, not dismissed as empty', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const overCap = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ eventId: 'voice-event-0300', sequence: 2, segments: [segment(' '.repeat(8001))] }),
    ),
  );
  assert.equal(overCap.kind, 'withheld');
  if (overCap.kind !== 'withheld') return;
  assert.equal(overCap.code, 'body_too_large');
  assert.equal(overCap.session.transcript.length, 0);

  // Within the cap there is nothing to forward: the turn ends as empty speech and is not stored.
  const empty = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ eventId: 'voice-event-0301', sequence: 3, segments: [segment('   ')] }),
    ),
  );
  assert.equal(empty.kind, 'invalid_event');
  if (empty.kind !== 'invalid_event') return;
  assert.equal(empty.reason, 'transcript_empty');
});

test('a withheld proof cannot shorten the length the cap is measured on', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The span is replaced by a short fixed marker before the turn is joined, so the text the
  // platform decides is short. What the customer actually said was over the cap, and that is
  // the length the limit is compared against.
  const outcome = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        eventId: 'voice-event-0310',
        sequence: 2,
        segments: [segment('1'.repeat(8001), { sensitivity: 'verification_response' })],
      }),
    ),
  );

  assert.equal(outcome.kind, 'withheld');
  if (outcome.kind !== 'withheld') return;
  assert.equal(outcome.code, 'body_too_large');
  assert.equal(outcome.session.transcript.length, 0);
  // Only the length is measured: none of the withheld digits is part of a decision or a record.
  assert.equal(JSON.stringify(channel.guard.decisions()).includes('1111111111'), false);
});

test('a recording that is not on the allowlist is never transcribed', async () => {
  const channel = channelWith({
    recordings: [{ assetId: 'rec-fixture-known', durationMs: 4_200, format: 'audio/wav' }],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-unknown', durationMs: 1_000, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'audio_not_authorized');
  assert.equal(channel.speechToText.requests.length, 0);
  // The claim on the body was passed to the authorizer for comparison, never used as a bound.
  assert.equal(channel.speechAudio.requests.length, 1);
  assert.equal(channel.speechAudio.requests[0]?.claimedDurationMs, 1_000);
  assert.equal(await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01') !== null, true);
});

test('a deployment with no audio authorizer transcribes nothing', async () => {
  const channel = channelWith({ withoutSpeechAudioAuthorizer: true });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-known', durationMs: 1_000, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'audio_not_authorized');
  assert.equal(channel.speechToText.requests.length, 0);
});

test('an allowlisted recording for another call is refused for this one', async () => {
  const channel = channelWith({
    recordings: [
      {
        assetId: 'rec-fixture-scoped',
        durationMs: 4_200,
        format: 'audio/wav',
        callId: 'voice-call-someone-else',
      },
    ],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-scoped', durationMs: 4_200, format: 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'audio_not_authorized');
  assert.equal(channel.speechToText.requests.length, 0);
});

test('an unsupported recording format fails closed', async () => {
  const channel = channelWith({
    // Cast through the fixture's own record: a deployment that registers an unsupported format
    // still transcribes nothing.
    recordings: [
      { assetId: 'rec-fixture-unsupported', durationMs: 4_200, format: 'audio/amr' as 'audio/wav' },
    ],
  });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const audioEvent: VoiceProviderEvent = {
    ...transcriptEvent({ segments: undefined }),
    kind: 'speech_audio',
    audio: { assetId: 'rec-fixture-unsupported', format: 'audio/amr' as 'audio/wav' },
    offsetMs: 0,
  };
  const outcome = await channel.adapter.acceptCallback(await callback(audioEvent));

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'unsupported_audio');
  assert.equal(channel.speechToText.requests.length, 0);
});

test('the exact spoken reply is decided, and only its projection is synthesised', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const reply = {
    ...pendingUpdateReply(),
    content: { kind: 'text' as const, text: `We have moved your booking. Call ${PHONE_SENTINEL} to change it.` },
  };
  await channel.sessions.linkVerifiedCase({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    caseId: reply.caseId,
    verificationId: '11111111-1111-4111-8111-000000000001',
    linkedAt: FIXTURE_NOW,
  });
  const receipt = await channel.adapter.sendReply(reply, 'voice-call-fixture01');

  assert.equal(receipt.status, 'spoken');
  const [request] = channel.speechOutput.requests;
  assert.ok(request);
  assert.equal(request.text.includes(PHONE_SENTINEL), false);
  assert.match(request.text, /\[phone\]/);
  assert.equal(channel.gateway.spoken[0]?.text.includes(PHONE_SENTINEL), false);
  assert.equal(channel.guard.intents().length, 1);
  // The reply was spoken, so the claim is settled as sent against its own token rather than left
  // looking like an unknown outcome.
  assert.equal(channel.guard.intents()[0]?.status, 'sent');
  // The route the reply was decided on is the call it was spoken on, not the caller's document.
  assert.deepEqual(channel.guard.intents()[0]?.fields.providerRouting, {
    channel: 'voice',
    serviceNumber: FIXTURE_NUMBER,
    callId: 'voice-call-fixture01',
    authority: {
      caseId: reply.caseId,
      verificationId: '11111111-1111-4111-8111-000000000001',
    },
  });

  // Both production-scoped steps of the effect are audited against the case, and the verification
  // identifier used to authorise them stays out of the audit trail.
  const audited = channel.guard.decisions();
  const preparation = audited.find(
    (entry) => entry.stage === 'preparation' && entry.direction === 'outbound',
  );
  assert.ok(preparation, 'production preparation is audited');
  assert.equal(preparation.caseId, reply.caseId);
  const effectClaim = audited.find(
    (entry) => entry.stage === 'effect_claim' && entry.caseId === reply.caseId,
  );
  assert.ok(effectClaim, 'the production effect claim is audited');
  assert.equal(effectClaim.caseId, reply.caseId);
  assert.equal(
    JSON.stringify(audited).includes('11111111-1111-4111-8111-000000000001'),
    false,
    'the verification id never reaches the audit trail',
  );

  // A second, legitimate call exists on the same provisioned number pair. The same message
  // identity cannot be spoken a second time on it: the one dispatch attempt is already recorded.
  await channel.adapter.acceptCallback(
    await callback(answeredEvent({ eventId: 'voice-event-0002', callId: 'voice-call-fixture02' })),
  );
  await channel.sessions.linkVerifiedCase({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture02',
    caseId: reply.caseId,
    verificationId: '11111111-1111-4111-8111-000000000001',
    linkedAt: FIXTURE_NOW,
  });
  const second = await channel.adapter.sendReply(reply, 'voice-call-fixture02');

  assert.equal(second.status, 'withheld');
  if (second.status !== 'withheld') return;
  assert.equal(second.code, 'replay_conflict');
  assert.equal(channel.speechOutput.requests.length, 1, 'the reply is synthesised once');
  assert.equal(channel.gateway.spoken.length, 1, 'the reply is spoken once');
});

test('a reply carrying a card number is withheld before synthesis', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const reply = {
    ...pendingUpdateReply(),
    content: { kind: 'text' as const, text: `We charged ${CARD_SENTINEL} for the change.` },
  };
  await channel.sessions.linkVerifiedCase({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    caseId: reply.caseId,
    verificationId: '11111111-1111-4111-8111-000000000001',
    linkedAt: FIXTURE_NOW,
  });
  const receipt = await channel.adapter.sendReply(reply, 'voice-call-fixture01');

  assert.equal(receipt.status, 'withheld');
  if (receipt.status !== 'withheld') return;
  assert.equal(receipt.code, 'payment_credential');
  assert.equal(channel.speechOutput.requests.length, 0);
  assert.equal(channel.gateway.spoken.length, 0);
  assert.equal(channel.guard.intents().length, 0);
});

test('an unavailable guard stops the turn and asks the provider to retry', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));
  guard.faults.fail(new Error('the decision ledger is down'));

  const outcome = await channel.adapter.acceptCallback(await callback(transcriptEvent()));

  assert.equal(outcome.kind, 'guard_unavailable');
  assert.equal(channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01') !== null, true);
  const session = await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 0);
});

test('a refusal that cannot be written keeps the delivery unclaimed and the turn retryable', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The scoped refusal writer is the second guard transaction for this event: the admission
  // permit comes first, and the withheld-span record is the one that fails.
  guard.faults.failAfter(1, new Error('the decision ledger is down'));
  const unrecorded = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ segments: [segment('my code is 482013', { sensitivity: 'verification_response' })] }),
    ),
  );

  // Nothing durable was decided, so the delivery is not consumed and the provider is asked to
  // retry: the recording is decided again on the retry instead of being dropped as a duplicate.
  assert.equal(unrecorded.kind, 'guard_unavailable');
  assert.equal(channel.deliveries.acceptedDeliveries, 1, 'only the lifecycle delivery is accepted');

  guard.faults.clear();
  const retried = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ segments: [segment('my code is 482013', { sensitivity: 'verification_response' })] }),
    ),
  );
  assert.equal(retried.kind, 'withheld');
  assert.equal(retried.kind === 'withheld' ? retried.code : '', 'verification_secret');
  assert.equal(channel.deliveries.acceptedDeliveries, 2);
  assert.equal(
    guard.decisions().filter((decision) => decision.winningRule === 'verification_secret').length,
    1,
  );

  // The turn is durably decided now, so a third delivery of the same event is a duplicate.
  const repeat = await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({ segments: [segment('my code is 482013', { sensitivity: 'verification_response' })] }),
    ),
  );
  assert.equal(repeat.kind, 'duplicate');
});

test('a turn claimed before a restart is finished from the checkpoint, not reported as a duplicate', async () => {
  const fixture = createFixtureChannelGuard();
  // The completion is the one durable call that cannot be written: the admission permit, the
  // delivery witness and the intake decision all commit, so the delivery is claimed and the
  // sanitized checkpoint stays pending. Aiming the fault at the completion itself rather than at
  // a transaction ordinal keeps it independent of how many durable calls the intake makes.
  let completions = 0;
  const guard = {
    ...fixture,
    guard: {
      ...fixture.guard,
      async completeInbound(
        input: Parameters<typeof fixture.guard.completeInbound>[0],
      ): Promise<Awaited<ReturnType<typeof fixture.guard.completeInbound>>> {
        completions += 1;
        if (completions === 1) return { kind: 'unavailable' };
        return fixture.guard.completeInbound(input);
      },
    },
  };
  const channel = channelWith({ guard });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const interrupted = await channel.adapter.acceptCallback(await callback(transcriptEvent()));

  assert.equal(interrupted.kind, 'guard_unavailable');
  assert.equal(channel.deliveries.acceptedDeliveries, 2, 'the turn was claimed before the fault');
  assert.equal(guard.checkpoints()[0]?.status, 'pending');
  assert.equal(guard.checkpoints()[0]?.deliveryFacts?.callId, 'voice-call-fixture01');
  assert.equal(JSON.stringify(guard.decisions()).includes('voice-call-fixture01'), false);
  assert.equal(guard.decisions().length, 1, 'the content was decided exactly once');

  // The provider retries the same event. The delivery is already claimed, but the intake is
  // pending, so the turn is finished from the checkpoint rather than dropped as a duplicate.
  const resumed = await channel.adapter.acceptCallback(await callback(transcriptEvent()));

  assert.equal(resumed.kind, 'message_accepted');
  if (resumed.kind !== 'message_accepted') return;
  assert.match(resumed.inbound.text, /move my booking/i);
  assert.equal(guard.checkpoints()[0]?.status, 'completed');
  assert.equal(guard.decisions().length, 1, 'resuming decides no second time');
  const session = await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 1, 'the turn is stored once, not twice');

  // And the turn is finished: another delivery of the same event is a duplicate.
  const repeat = await channel.adapter.acceptCallback(await callback(transcriptEvent()));
  assert.equal(repeat.kind, 'duplicate');
});

test('an unavailable decision does not consume the delivery, so the retry is accepted', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard });
  await channel.adapter.acceptCallback(await callback(answeredEvent()));
  guard.faults.fail(new Error('the decision ledger is down'));

  const withheld = await channel.adapter.acceptCallback(await callback(transcriptEvent()));
  assert.equal(withheld.kind, 'guard_unavailable');
  assert.equal(channel.deliveries.acceptedDeliveries, 1, 'only the lifecycle delivery is accepted');

  // The same provider event arrives again. It must be decided, not reported as a duplicate:
  // an unavailable decision never owned the delivery.
  guard.faults.clear();
  const retried = await channel.adapter.acceptCallback(await callback(transcriptEvent()));
  assert.equal(retried.kind, 'message_accepted');
  assert.equal(channel.deliveries.acceptedDeliveries, 2);

  // And only now is a third delivery of the same event a duplicate.
  const repeat = await channel.adapter.acceptCallback(await callback(transcriptEvent()));
  assert.equal(repeat.kind, 'duplicate');
});

test('two provisioned numbers of two companies keep separate decisions', async () => {
  const guard = createFixtureChannelGuard();
  const second: ProvisionedVoiceNumber = {
    ...fixtureProvisionedNumber(),
    numberId: '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e',
    companyId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    number: SECOND_NUMBER,
  };
  const channel = channelWith({ guard, numbers: [fixtureProvisionedNumber(), second] });

  await channel.adapter.acceptCallback(
    await callback(transcriptEvent({ segments: [segment(`Email ${EMAIL_SENTINEL} please`)] })),
  );
  await channel.adapter.acceptCallback(
    await callback(
      transcriptEvent({
        eventId: 'voice-event-0101',
        callId: 'voice-call-fixture02',
        toNumber: SECOND_NUMBER,
        companyId: second.companyId,
        segments: [segment('Move my booking to Friday')],
      }),
    ),
  );

  const decisions = guard.decisions();
  assert.equal(decisions.length, 2);
  assert.deepEqual(
    [...new Set(decisions.map((decision) => decision.companyId))].sort(),
    [FIXTURE_COMPANY_ID, second.companyId].sort(),
  );
  assert.equal(guard.checkpoints().length, 2);
});

/** A tenant that accepts far less than the code envelope ceiling. */
function cappedRevision(callbackEnvelopeBytes: number): GuardSettingsRevision {
  return {
    contractVersion: '1.0',
    companyId: FIXTURE_COMPANY_ID,
    revision: 9,
    publishedAt: FIXTURE_NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { callbackEnvelopeBytes },
    pii: [{ piiClass: 'email', direction: 'inbound', handling: 'redact' }],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
}

test('a lifecycle event past the tenant envelope cap moves no call state', async () => {
  const guard = createFixtureChannelGuard({ now: () => FIXTURE_NOW, revision: cappedRevision(64) });
  const channel = channelWith({ guard });

  const answered = await channel.adapter.acceptCallback(await callback(answeredEvent()));

  // The body is a perfectly valid signed callback that is larger than this tenant accepts. The
  // size bound is decided before the event is parsed into call state, so nothing was applied:
  // no session, no claimed delivery and one durable, scoped refusal on the real number.
  assert.equal(answered.kind, 'envelope_refused');
  if (answered.kind !== 'envelope_refused') return;
  assert.equal(answered.code, 'callback_envelope_too_large');
  assert.equal(await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01'), null);
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  const decisions = guard.decisions();
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]?.reasonCodes, ['callback_envelope_too_large']);
  assert.equal(decisions[0]?.channel, 'voice');
  // The refusal names the code and the scoped references only: no caller, no body.
  assert.equal(JSON.stringify(decisions).includes(FIXTURE_CALLER), false);

  // A disconnect for the same call is refused the same way, and still writes nothing.
  const disconnected = await channel.adapter.acceptCallback(await callback(disconnectedEvent()));
  assert.equal(disconnected.kind, 'envelope_refused');
  assert.equal(await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01'), null);
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
});

test('a recording past the tenant envelope cap is refused before any speech-to-text', async () => {
  const guard = createFixtureChannelGuard({ now: () => FIXTURE_NOW, revision: cappedRevision(64) });
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');

  const outcome = await channel.adapter.acceptCallback(await callback(spokenAudio(KNOWN_RECORDING)));

  assert.equal(outcome.kind, 'envelope_refused');
  if (outcome.kind !== 'envelope_refused') return;
  assert.equal(outcome.code, 'callback_envelope_too_large');
  // Nothing read the recording: the authorizer was not asked and no vendor saw the audio.
  assert.equal(channel.speechAudio.requests.length, 0);
  assert.equal(channel.speechToText.requests.length, 0);
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  assert.deepEqual(guard.decisions()[0]?.reasonCodes, ['callback_envelope_too_large']);
});

test('a resumed turn is applied under the consent evidence the checkpoint holds', async () => {
  const guard = createFixtureChannelGuard();
  const channel = channelWith({ guard, recordings: [KNOWN_RECORDING] });
  queueSpokenTurn(channel, KNOWN_RECORDING, 'I need to move my booking to Friday');
  const admittedConsent = {
    status: 'granted' as const,
    consentId: '33333333-0000-4000-8000-000000000001',
    capturedAt: '2026-03-04T02:10:00.000Z',
  };

  const first = { ...spokenAudio(KNOWN_RECORDING), consent: admittedConsent } as VoiceProviderEvent;
  // The completion cannot be written, so the checkpoint stays pending with the recording
  // transcribed exactly once.
  guard.faults.failAfter(3, new Error('the decision ledger is down'));
  const interrupted = await channel.adapter.acceptCallback(await callback(first));
  assert.equal(interrupted.kind, 'guard_unavailable');
  guard.faults.clear();

  // The retry presents the same consent status but different evidence. The witness proves the
  // same original, so the turn is resumed — under the evidence the checkpoint recorded, not the
  // evidence this attempt carried. A later SMS authorisation is therefore supported by the
  // consent the customer actually gave.
  const retried = await channel.adapter.acceptCallback(
    await callback({
      ...first,
      consent: {
        status: 'granted',
        consentId: '33333333-0000-4000-8000-000000000009',
        capturedAt: '2026-03-04T02:59:00.000Z',
      },
    } as VoiceProviderEvent),
  );
  assert.equal(retried.kind, 'message_accepted');
  if (retried.kind !== 'message_accepted') return;
  assert.deepEqual(retried.inbound.consent, admittedConsent);

  const session = await channel.sessions.findById(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.deepEqual(session?.reportedConsent, admittedConsent);
  assert.equal(channel.speechToText.requests.length, 1, 'the recording is not transcribed again');
});
