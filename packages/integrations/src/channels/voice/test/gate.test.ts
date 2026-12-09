import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIXTURE_COMPANY_ID,
  FIXTURE_KEY_ID,
  FIXTURE_NOW,
  FIXTURE_SECRET,
  FixtureVoiceCodec,
  createFixtureVoiceChannel,
  fixtureIdGenerator,
  fixtureProvisionedNumber,
} from '../fixtures.js';
import { signCallbackBody } from '../signature.js';
import type { ProvisionedVoiceNumber, VoiceCallbackRequest, VoiceProviderEvent } from '../types.js';
import { answeredEvent, loadOutboundFixture, segment, transcriptEvent } from './support/harness.js';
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
  } = {},
) {
  return createFixtureVoiceChannel({
    clock: () => FIXTURE_NOW,
    ids: fixtureIdGenerator(),
    ...(options.guard === undefined ? {} : { guard: options.guard }),
    ...(options.numbers === undefined ? {} : { numbers: options.numbers }),
    ...(options.maxAudioDurationMs === undefined ? {} : { maxAudioDurationMs: options.maxAudioDurationMs }),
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

test('an over-long recording is refused before speech-to-text is called', async () => {
  const channel = channelWith({ maxAudioDurationMs: 1_000 });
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

test('the exact spoken reply is decided, and only its projection is synthesised', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const reply = {
    ...pendingUpdateReply(),
    content: { kind: 'text' as const, text: `We have moved your booking. Call ${PHONE_SENTINEL} to change it.` },
  };
  const receipt = await channel.adapter.sendReply(reply, 'voice-call-fixture01');

  assert.equal(receipt.status, 'spoken');
  const [request] = channel.speechOutput.requests;
  assert.ok(request);
  assert.equal(request.text.includes(PHONE_SENTINEL), false);
  assert.match(request.text, /\[phone\]/);
  assert.equal(channel.gateway.spoken[0]?.text.includes(PHONE_SENTINEL), false);
  assert.equal(channel.guard.intents().length, 1);
  assert.equal(channel.guard.intents()[0]?.status, 'claimed');
});

test('a reply carrying a card number is withheld before synthesis', async () => {
  const channel = channelWith();
  await channel.adapter.acceptCallback(await callback(answeredEvent()));

  const reply = {
    ...pendingUpdateReply(),
    content: { kind: 'text' as const, text: `We charged ${CARD_SENTINEL} for the change.` },
  };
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
