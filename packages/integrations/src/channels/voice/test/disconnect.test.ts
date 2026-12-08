import assert from 'node:assert/strict';
import test from 'node:test';

import type { OutboundMessage } from '@teekirol/shared-types';

import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  FIXTURE_NUMBER,
  answeredEvent,
  disconnectedEvent,
  fixtureChannel,
  segment,
  transcriptEvent,
} from './support/harness.js';

/**
 * Persisted disconnect semantics and recovery.
 *
 * A dropped call must leave a record that survives the process: the customer's last
 * spoken turn, the consent already captured and the fact that the call ended. A later
 * webhook — a retry, a reordered segment — may not undo that, and a returning caller
 * learns nothing about the case before they are verified again.
 */

test('persists a disconnect and refuses to speak into the ended call', async () => {
  const channel = fixtureChannel();

  const answered = await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  assert.equal(answered.kind, 'lifecycle_recorded');

  const spoken = await channel.adapter.acceptCallback(
    await channel.transport.callback(
      transcriptEvent({
        sequence: 2,
        segments: [segment('Please move my booking to Friday 6 March at 10:00')],
      }),
    ),
  );
  assert.equal(spoken.kind, 'message_accepted');

  const dropped = await channel.adapter.acceptCallback(
    await channel.transport.callback(disconnectedEvent({ sequence: 3, reason: 'network_drop' })),
  );
  assert.equal(dropped.kind, 'lifecycle_recorded');
  if (dropped.kind !== 'lifecycle_recorded') return;
  assert.equal(dropped.session.state, 'disconnected');
  assert.equal(dropped.session.disconnect?.reason, 'network_drop');
  assert.equal(dropped.session.disconnect?.lastSequence, 3);
  assert.equal(dropped.session.transcript.length, 1, 'the spoken request survives the drop');
  assert.equal(dropped.session.transcript[0]?.text, 'Please move my booking to Friday 6 March at 10:00');

  const reply = await channel.adapter.sendReply(voiceReplyMessage(), 'voice-call-fixture01');
  assert.equal(reply.status, 'call_ended');
  assert.equal(channel.speechOutput.requests.length, 0, 'an ended call is not synthesised');
  assert.equal(channel.gateway.spoken.length, 0);
});

test('a repeated disconnect is acknowledged once and late speech cannot revive the call', async () => {
  const channel = fixtureChannel();
  const disconnect = await channel.transport.callback(disconnectedEvent({ sequence: 5, reason: 'caller_hangup' }));

  assert.equal((await channel.adapter.acceptCallback(disconnect)).kind, 'lifecycle_recorded');
  const repeat = await channel.adapter.acceptCallback(disconnect);
  assert.equal(repeat.kind, 'duplicate');

  const lateSpeech = await channel.adapter.acceptCallback(
    await channel.transport.callback(
      transcriptEvent({ eventId: 'voice-event-0021', sequence: 6, segments: [segment('are you still there?')] }),
    ),
  );
  assert.equal(lateSpeech.kind, 'ignored');
  if (lateSpeech.kind !== 'ignored') return;
  assert.equal(lateSpeech.reason, 'stale_after_disconnect');
  assert.equal(lateSpeech.session.state, 'disconnected');

  const session = await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.state, 'disconnected');
  assert.equal(session?.transcript.length, 0, 'speech after the end of the call is not recorded');
});

test('an out-of-order segment is dropped while the call is still active', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(
    await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0003', sequence: 3 })),
  );

  const reordered = await channel.adapter.acceptCallback(
    await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0002', sequence: 2 })),
  );
  assert.equal(reordered.kind, 'ignored');
  if (reordered.kind !== 'ignored') return;
  assert.equal(reordered.reason, 'out_of_order');
  assert.equal(reordered.session.lastSequence, 3);
  assert.equal(reordered.session.transcript.length, 1);
});

test('a returning caller is offered a resume only after verification', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await channel.adapter.acceptCallback(
    await channel.transport.callback(transcriptEvent({ sequence: 2, segments: [segment('move it to Friday')] })),
  );
  await channel.adapter.acceptCallback(
    await channel.transport.callback(disconnectedEvent({ sequence: 3, reason: 'network_drop' })),
  );

  const reconnect = await channel.adapter.resolveReconnect({
    companyId: FIXTURE_COMPANY_ID,
    callerNumber: FIXTURE_CALLER,
  });
  assert.equal(reconnect.kind, 'prior_call');
  if (reconnect.kind !== 'prior_call') return;
  assert.equal(reconnect.callerNumber, FIXTURE_CALLER);
  assert.equal(reconnect.state, 'disconnected');
  assert.equal(reconnect.disconnectedAt, '2026-03-04T02:15:00.000Z');
  assert.equal(reconnect.hasLinkedCase, false);
  assert.equal(reconnect.requiresVerification, true);
  assert.equal('caseId' in reconnect, false, 'the case id is never disclosed from a phone number');

  const linked = await channel.sessions.linkVerifiedCase({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928',
    verificationId: '77777777-0000-4000-8000-000000000001',
    linkedAt: '2026-03-04T02:30:00.000Z',
  });
  assert.equal(linked?.caseId, '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928');

  const afterLink = await channel.adapter.resolveReconnect({
    companyId: FIXTURE_COMPANY_ID,
    callerNumber: FIXTURE_CALLER,
  });
  assert.equal(afterLink.kind, 'prior_call');
  if (afterLink.kind !== 'prior_call') return;
  assert.equal(afterLink.hasLinkedCase, true);
  assert.equal('caseId' in afterLink, false, 'a linked case is still not disclosed from contact details');
});

test('a second call from the same phone is a new session, not a continuation', async () => {
  const channel = fixtureChannel();
  await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  await channel.adapter.acceptCallback(
    await channel.transport.callback(disconnectedEvent({ sequence: 2, reason: 'caller_hangup' })),
  );

  const secondCall = await channel.adapter.acceptCallback(
    await channel.transport.callback(
      answeredEvent({ callId: 'voice-call-fixture02', sequence: 1, eventId: 'voice-event-0100' }),
    ),
  );
  assert.equal(secondCall.kind, 'lifecycle_recorded');
  if (secondCall.kind !== 'lifecycle_recorded') return;
  assert.equal(secondCall.session.callId, 'voice-call-fixture02');
  assert.equal(secondCall.session.state, 'active');
  assert.equal(secondCall.session.transcript.length, 0);
  assert.equal(channel.sessions.sessionCount, 2);
});

test('a provider failure is recorded as a failed call with its reason', async () => {
  const channel = fixtureChannel();
  const failed = await channel.adapter.acceptCallback(
    await channel.transport.callback({
      kind: 'call_failed',
      eventId: 'voice-event-0030',
      sequence: 4,
      occurredAt: '2026-03-04T02:15:00.000Z',
      call: { callId: 'voice-call-fixture01', fromNumber: FIXTURE_CALLER, toNumber: FIXTURE_NUMBER },
      reason: 'provider_timeout',
    }),
  );
  assert.equal(failed.kind, 'lifecycle_recorded');
  if (failed.kind !== 'lifecycle_recorded') return;
  assert.equal(failed.session.state, 'failed');
  assert.equal(failed.session.disconnect?.reason, 'provider_timeout');
});

/** A voice reply, as the case pipeline would hand it to the channel. */
function voiceReplyMessage(): OutboundMessage {
  return {
    contractVersion: '1.0',
    messageId: '44444444-0000-4000-8000-000000000002',
    companyId: FIXTURE_COMPANY_ID,
    caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928',
    to: { channel: 'voice', address: FIXTURE_CALLER },
    createdAt: '2026-03-04T02:15:00.000Z',
    status: 'queued',
    content: { kind: 'text', text: 'Your booking is moved to Friday 6 March at 10:00. Reference BK-88213.' },
    resolutionClaim: {
      kind: 'action_confirmed',
      operationId: 'ffffffff-0000-4000-8000-000000000001',
      externalReference: 'BK-88213',
    },
  };
}
