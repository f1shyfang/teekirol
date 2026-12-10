import assert from 'node:assert/strict';
import test from 'node:test';

import type { OutboundMessage } from '@teekirol/shared-types';

import { VoiceChannelScopeError } from '../types.js';
import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  FIXTURE_NOW,
  answeredEvent,
  disconnectedEvent,
  fixtureChannel,
  loadOutboundFixture,
} from './support/harness.js';

/**
 * Outbound replies through the fixture transport.
 *
 * The published `outbound-message.pending-update.json` example is spoken back on the
 * call, and a reply is never played into a call that has ended or belongs to another
 * company or channel.
 */

/** The published voice-addressed outbound message. */
function pendingUpdateReply(): OutboundMessage {
  return loadOutboundFixture('outbound-message.pending-update.json') as unknown as OutboundMessage;
}

function replyFor(address: string, companyId = FIXTURE_COMPANY_ID): OutboundMessage {
  return {
    contractVersion: '1.0',
    messageId: '44444444-0000-4000-8000-000000000011',
    companyId,
    caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928',
    to: { channel: 'voice', address },
    createdAt: '2026-03-04T02:19:00.000Z',
    status: 'queued',
    content: { kind: 'text', text: 'We have submitted your refund. Settlement is still pending.' },
    resolutionClaim: {
      kind: 'pending_update',
      operationId: 'ffffffff-0000-4000-8000-000000000011',
      reason: 'backend_pending',
    },
  };
}

/**
 * Links the answered call to the published case the way C's verification does.
 *
 * A case reply is only spoken to a call whose case and verification were established by
 * verification, so the fixture writes that pair before the reply is attempted.
 */
async function linkFixtureReplyCase(channel: ReturnType<typeof fixtureChannel>): Promise<void> {
  await channel.sessions.linkVerifiedCase({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    caseId: pendingUpdateReply().caseId,
    verificationId: '11111111-1111-4111-8111-000000000001',
    linkedAt: FIXTURE_NOW,
  });
}

test('speaks a published voice reply and reports what was played', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await linkFixtureReplyCase(channel);

  const receipt = await channel.adapter.sendReply(pendingUpdateReply(), 'voice-call-fixture01');
  assert.equal(receipt.status, 'spoken');
  if (receipt.status !== 'spoken') return;
  assert.equal(receipt.callId, 'voice-call-fixture01');
  assert.equal(receipt.resolutionClaim, 'pending_update');
  assert.equal(receipt.audio.assetId, 'fixture-speech-1');

  assert.equal(channel.speechOutput.requests.length, 1);
  assert.equal(
    channel.speechOutput.requests[0]?.text,
    'We have submitted your refund of AUD 480.00. Settlement is still pending with the processor.',
  );
  assert.equal(channel.speechOutput.requests[0]?.language, 'en-AU');
  assert.equal(channel.gateway.spoken.length, 1);
  assert.equal(channel.gateway.spoken[0]?.callId, 'voice-call-fixture01');
});

test('reports the call as ended instead of claiming the customer heard the reply', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await linkFixtureReplyCase(channel);
  await channel.adapter.acceptCallback(
    await channel.transport.callback(disconnectedEvent({ sequence: 2, reason: 'caller_hangup' })),
  );

  const receipt = await channel.adapter.sendReply(pendingUpdateReply(), 'voice-call-fixture01');
  assert.equal(receipt.status, 'call_ended');
  assert.equal(channel.speechOutput.requests.length, 0);
  assert.equal(channel.gateway.spoken.length, 0);
});

test('reports the call as ended when the transport says the caller hung up', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await linkFixtureReplyCase(channel);
  channel.gateway.markEnded('voice-call-fixture01');

  const receipt = await channel.adapter.sendReply(pendingUpdateReply(), 'voice-call-fixture01');
  assert.equal(receipt.status, 'call_ended');
  assert.equal(channel.gateway.spoken.length, 0);
});

test('refuses to speak a reply for another company, channel or number', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await linkFixtureReplyCase(channel);

  const otherCompany = replyFor(FIXTURE_CALLER, '11111111-1111-4111-8111-111111111111');
  const unknown = await channel.adapter.sendReply(otherCompany, 'voice-call-fixture01');
  assert.equal(unknown.status, 'unknown_call', 'the company boundary hides the other company call');

  await assert.rejects(
    channel.adapter.sendReply(replyFor('+61400000000'), 'voice-call-fixture01'),
    (error: unknown) => error instanceof VoiceChannelScopeError,
  );

  const smsReply: OutboundMessage = {
    ...replyFor(FIXTURE_CALLER),
    to: { channel: 'sms', address: FIXTURE_CALLER },
  };
  await assert.rejects(
    channel.adapter.sendReply(smsReply, 'voice-call-fixture01'),
    (error: unknown) => error instanceof VoiceChannelScopeError,
  );
  assert.equal(channel.gateway.spoken.length, 0);
});

test('reports a speech synthesis or transport failure as a failure', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await linkFixtureReplyCase(channel);

  channel.speechOutput.failWith('speech vendor unavailable');
  const synthesisFailed = await channel.adapter.sendReply(pendingUpdateReply(), 'voice-call-fixture01');
  assert.equal(synthesisFailed.status, 'synthesis_failed');
  if (synthesisFailed.status !== 'synthesis_failed') return;
  assert.match(synthesisFailed.detail, /speech vendor unavailable/);

  channel.speechOutput.failWith(null);
  channel.gateway.failWith('telephony rejected the audio');
  // A second attempt is a second logical effect, so it needs its own message id.
  const retry: OutboundMessage = {
    ...pendingUpdateReply(),
    messageId: '44444444-0000-4000-8000-000000000012',
  };
  const speakFailed = await channel.adapter.sendReply(retry, 'voice-call-fixture01');
  assert.equal(speakFailed.status, 'speak_failed');
  if (speakFailed.status !== 'speak_failed') return;
  assert.match(speakFailed.detail, /telephony rejected/);
});

test('reports an unknown call rather than guessing a session', async () => {
  const channel = fixtureChannel();
  const receipt = await channel.adapter.sendReply(pendingUpdateReply(), 'voice-call-missing');
  assert.equal(receipt.status, 'unknown_call');
});
