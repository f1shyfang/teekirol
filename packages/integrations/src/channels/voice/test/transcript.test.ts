import assert from 'node:assert/strict';
import test from 'node:test';

import { findVerificationSecrets } from '@teekirol/shared-types';

import { REDACTED_SPEECH } from '../transcript.js';
import {
  FIXTURE_COMPANY_ID,
  FIXTURE_NUMBER,
  FIXTURE_CALLER,
  fixtureChannel,
  segment,
  transcriptEvent,
} from './support/harness.js';

/**
 * Speech in, speech out, and keeping verification secrets out of both.
 *
 * A one-time code spoken during a challenge must not appear in the message, the call
 * record or a trace. The channel replaces the span rather than dropping the turn, so
 * the conversation can still see that the customer answered.
 */

test('withholds a spoken verification response from the message and the call record', async () => {
  const channel = fixtureChannel();
  const outcome = await channel.adapter.acceptCallback(
    await channel.transport.callback(
      transcriptEvent({
        segments: [
          segment('I need to move my booking to Friday'),
          segment('four one two nine zero three', { offsetMs: 1600, sensitivity: 'verification_response' }),
          segment('my code is 8842', { offsetMs: 3200 }),
        ],
      }),
    ),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;

  assert.equal(outcome.withheldSpans, 2);
  assert.equal(
    outcome.inbound.text,
    `I need to move my booking to Friday ${REDACTED_SPEECH} ${REDACTED_SPEECH}`,
  );
  assert.equal(outcome.inbound.text.includes('412903'), false);
  assert.equal(outcome.inbound.text.includes('8842'), false);
  assert.deepEqual(findVerificationSecrets(outcome.inbound), []);

  const session = await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 3, 'the turn is kept, with its offsets');
  const persisted = JSON.stringify(session?.transcript ?? []);
  assert.equal(persisted.includes('412903'), false);
  assert.equal(persisted.includes('8842'), false);
  assert.equal(persisted.includes(REDACTED_SPEECH), true);
});

test('never hands a verification-only turn to the assistant, and records the transform', async () => {
  const channel = fixtureChannel();
  const outcome = await channel.adapter.acceptCallback(
    await channel.transport.callback(
      transcriptEvent({ segments: [segment('123456', { sensitivity: 'verification_response' })] }),
    ),
  );

  // Nothing but the marker survived, so there is no customer intent to act on: the turn is
  // withheld rather than handed to the assistant.
  assert.equal(outcome.kind, 'withheld');
  if (outcome.kind !== 'withheld') return;
  assert.equal(outcome.code, 'verification_secret');
  // The transform is still recorded, and the call record keeps only the marker.
  assert.equal(outcome.session.transcript.length, 1);
  assert.equal(outcome.session.transcript[0]?.text, REDACTED_SPEECH);
  assert.ok(
    channel.guard.decisions().some((decision) => decision.reasonCodes.includes('verification_secret')),
  );
});

test('transcribes a recording the provider did not transcribe itself', async () => {
  const channel = fixtureChannel({
    recordings: [{ assetId: 'rec-fixture-0001', durationMs: 4_200, format: 'audio/wav' }],
  });
  channel.speechToText.queueTranscript('rec-fixture-0001', {
    status: 'ok',
    text: 'I need to move my booking to Friday please',
    isFinal: true,
    confidence: 0.94,
    languageVariant: 'en-AU',
    observedAt: '2026-03-04T02:15:00.000Z',
  });

  const outcome = await channel.adapter.acceptCallback(
    await channel.transport.callback({
      kind: 'speech_audio',
      eventId: 'voice-event-0040',
      sequence: 2,
      occurredAt: '2026-03-04T02:15:00.000Z',
      call: { callId: 'voice-call-fixture01', fromNumber: FIXTURE_CALLER, toNumber: FIXTURE_NUMBER },
      audio: { assetId: 'rec-fixture-0001', durationMs: 4200 },
      offsetMs: 0,
    }),
  );

  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;
  assert.equal(outcome.inbound.text, 'I need to move my booking to Friday please');
  assert.equal(channel.speechToText.requests.length, 1);
  assert.equal(channel.speechToText.requests[0]?.language, 'en-AU');
  assert.equal(channel.speechToText.requests[0]?.companyId, FIXTURE_COMPANY_ID);
});

test('reports an unheard recording instead of inventing text', async () => {
  const channel = fixtureChannel({
    recordings: [{ assetId: 'rec-fixture-0002', durationMs: 3_100, format: 'audio/wav' }],
  });
  const outcome = await channel.adapter.acceptCallback(
    await channel.transport.callback({
      kind: 'speech_audio',
      eventId: 'voice-event-0041',
      sequence: 2,
      occurredAt: '2026-03-04T02:15:00.000Z',
      call: { callId: 'voice-call-fixture01', fromNumber: FIXTURE_CALLER, toNumber: FIXTURE_NUMBER },
      audio: { assetId: 'rec-fixture-0002', durationMs: 3100 },
      offsetMs: 0,
    }),
  );

  assert.equal(outcome.kind, 'transcription_failed');
  if (outcome.kind !== 'transcription_failed') return;
  assert.match(outcome.detail, /no transcript is queued/);
  const session = await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 0);
});
