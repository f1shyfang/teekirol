import assert from 'node:assert/strict';
import test from 'node:test';

import { inboundMessageSchema } from '@teekirol/shared-types';

import { toSmsCallbackAck } from '../ack.js';
import {
  FIXTURE_ENDPOINT,
  FIXTURE_SIGNATURE_HEADERS,
  createFixtureSmsChannel,
  fixtureInboundPayload,
  type FixtureSmsChannel,
} from '../fixture.js';
import type { SmsCallbackEnvelope, SmsConversationPort, SmsInboundTurn, SmsReplyInstruction } from '../index.js';
import { standInMac } from './support/stand-in-mac.js';

const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const VERIFICATION_ID = '55555555-0000-4000-8000-000000000001';

interface ConversationFake extends SmsConversationPort {
  readonly turns: SmsInboundTurn[];
  readonly outbound: unknown[];
  readonly receipts: unknown[];
}

function conversation(instructionFor: (turn: SmsInboundTurn) => SmsReplyInstruction): ConversationFake {
  const turns: SmsInboundTurn[] = [];
  const outbound: unknown[] = [];
  const receipts: unknown[] = [];
  return {
    turns,
    outbound,
    receipts,
    async respond(turn) {
      turns.push(turn);
      return instructionFor(turn);
    },
    async recordOutbound(_turn, record) {
      outbound.push(record);
    },
    async recordReceipt(notice) {
      receipts.push(notice);
    },
  };
}

function moveBookingReply(): SmsReplyInstruction {
  return {
    kind: 'reply',
    caseId: CASE_ID,
    content: { kind: 'readback', text: 'Your booking is moved to Friday 6 March at 10:00. Reference BK-1042.' },
    resolutionClaim: { kind: 'action_confirmed', operationId: '77777777-0000-4000-8000-000000000001', externalReference: 'BK-1042' },
    identity: { assurance: 'challenge_verified', verificationId: VERIFICATION_ID },
    purpose: 'transactional_reply',
  };
}

function channelWith(
  conversationPort: SmsConversationPort,
  options: { responses?: ('throw' | { status: number; body?: unknown; observedAt: string })[]; maxReplySegments?: number } = {},
): FixtureSmsChannel {
  return createFixtureSmsChannel({
    conversation: conversationPort,
    hmac: standInMac,
    responses: options.responses,
    maxReplySegments: options.maxReplySegments,
  });
}

async function envelopeFor(
  channel: FixtureSmsChannel,
  payload: unknown,
  options: { nonce?: string; endpointId?: string; signed?: boolean } = {},
): Promise<SmsCallbackEnvelope> {
  const rawBody = JSON.stringify(payload);
  const headers = await channel.sign(rawBody, { nonce: options.nonce ?? 'nonce-1' });
  return {
    endpointId: options.endpointId ?? FIXTURE_ENDPOINT.endpointId,
    headers: options.signed === false ? { ...headers, [FIXTURE_SIGNATURE_HEADERS.signature]: 'v1=00' } : headers,
    rawBody,
    receivedAt: channel.clock.now(),
  };
}

function inboundPayload(overrides: { id?: string; text?: string; attempt?: number } = {}) {
  return fixtureInboundPayload({
    id: overrides.id ?? 'sms-2026-03-04-8891',
    from: '+61412345678',
    text: overrides.text ?? 'Thanks, the new time works.',
    sentAt: '2026-03-04T02:21:00.000Z',
    attempt: overrides.attempt ?? 1,
    segments: 1,
  });
}

test('an inbound SMS is answered on the originating channel', async () => {
  const conversationPort = conversation(moveBookingReply);
  const channel = channelWith(conversationPort);

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload()));

  assert.equal(result.kind, 'replied');
  if (result.kind !== 'replied') return;

  assert.equal(inboundMessageSchema.safeParse(result.inbound).success, true);
  assert.equal(result.outbound.to.channel, 'sms');
  assert.equal(result.outbound.to.address, '+61412345678', 'the reply goes back to the number that wrote to us');
  assert.equal(result.outbound.status, 'sent');
  assert.equal(result.outbound.resolutionClaim.kind, 'action_confirmed');

  assert.equal(channel.transport.sent.length, 1);
  const send = channel.transport.sent[0];
  assert.equal(send.endpoint.address, FIXTURE_ENDPOINT.address);
  const sentBody = JSON.parse(send.request.body) as Record<string, unknown>;
  assert.equal(sentBody.to, '+61412345678');
  assert.equal(sentBody.from, FIXTURE_ENDPOINT.address);
  assert.equal(sentBody.text, 'Your booking is moved to Friday 6 March at 10:00. Reference BK-1042.');
  assert.equal(
    send.request.idempotencyKey,
    result.outbound.messageId,
    'a repeated send of the same reply carries the same idempotency key',
  );

  assert.equal(conversationPort.turns.length, 1);
  assert.equal(conversationPort.turns[0].deliveryKey, 'sms:+61412345678:sms-2026-03-04-8891');
  assert.equal(conversationPort.outbound.length, 1);
});

test('a duplicate delivery is acknowledged without a second case event or a second SMS', async () => {
  const conversationPort = conversation(moveBookingReply);
  const channel = channelWith(conversationPort);

  const first = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload(), { nonce: 'nonce-1' }));
  assert.equal(first.kind, 'replied');

  // The provider retries: same delivery, new signature nonce, one second later.
  channel.clock.set('2026-03-04T02:21:31.000Z');
  const retry = await channel.workflow.handleCallback(
    await envelopeFor(channel, inboundPayload({ attempt: 2 }), { nonce: 'nonce-2' }),
  );

  assert.equal(retry.kind, 'duplicate');
  if (retry.kind !== 'duplicate') return;
  assert.equal(retry.firstReceivedAt, '2026-03-04T02:21:30.000Z');
  assert.equal(conversationPort.turns.length, 1, 'the conversation layer runs exactly once per delivery');
  assert.equal(channel.transport.sent.length, 1, 'one delivery produces at most one reply');
  assert.equal(channel.ledger.records.length, 1);

  const ack = toSmsCallbackAck(retry);
  assert.equal(ack.status, 200, 'a duplicate must be acknowledged, or the retry is what becomes a duplicate');
  assert.equal(ack.body.delivery, 'duplicate');
});

test('a duplicate is refused even when the first delivery produced no reply', async () => {
  const conversationPort = conversation(() => ({ kind: 'no_reply', reason: 'nothing to add yet' }));
  const channel = channelWith(conversationPort);

  await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload(), { nonce: 'nonce-1' }));
  const retry = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload(), { nonce: 'nonce-2' }));

  assert.equal(retry.kind, 'duplicate');
  assert.equal(conversationPort.turns.length, 1);
  assert.equal(channel.transport.sent.length, 0);
});

test('a callback with a bad signature is refused and nothing is processed', async () => {
  const conversationPort = conversation(moveBookingReply);
  const channel = channelWith(conversationPort);

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload(), { signed: false }));

  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.equal(result.reason, 'signature_mismatch');
  assert.equal(conversationPort.turns.length, 0);
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(channel.ledger.records.length, 0);
  assert.equal(toSmsCallbackAck(result).status, 401);
});

test('a replayed callback is refused even though its signature is valid', async () => {
  const channel = channelWith(conversation(moveBookingReply));
  const envelope = await envelopeFor(channel, inboundPayload());

  assert.equal((await channel.workflow.handleCallback(envelope)).kind, 'replied');
  const replayed = await channel.workflow.handleCallback(envelope);

  assert.equal(replayed.kind, 'rejected');
  if (replayed.kind === 'rejected') assert.equal(replayed.reason, 'replayed_delivery');
  assert.equal(toSmsCallbackAck(replayed).status, 401);
});

test('an unreadable body, an unknown endpoint and an unsupported payload are refused distinctly', async () => {
  const channel = channelWith(conversation(moveBookingReply));

  const rawBody = 'not json';
  const headers = await channel.sign(rawBody);
  const malformed = await channel.workflow.handleCallback({
    endpointId: FIXTURE_ENDPOINT.endpointId,
    headers,
    rawBody,
    receivedAt: channel.clock.now(),
  });
  assert.equal(malformed.kind, 'rejected');
  if (malformed.kind === 'rejected') assert.equal(malformed.reason, 'malformed_payload');
  assert.equal(toSmsCallbackAck(malformed).status, 400);

  const unknownEndpoint = await envelopeFor(channel, inboundPayload(), { endpointId: 'au-sms-unknown' });
  const refused = await channel.workflow.handleCallback(unknownEndpoint);
  assert.equal(refused.kind, 'rejected');
  if (refused.kind === 'rejected') assert.equal(refused.reason, 'unknown_endpoint');
  assert.equal(toSmsCallbackAck(refused).status, 404);

  const unsupported = await envelopeFor(channel, { type: 'sms.voice', call: {} });
  const ignored = await channel.workflow.handleCallback(unsupported);
  assert.equal(ignored.kind, 'rejected');
  if (ignored.kind === 'rejected') assert.equal(ignored.reason, 'unsupported_payload');
  assert.equal(toSmsCallbackAck(ignored).status, 400);
});

test('a delivery receipt settles the outbound message and sends nothing', async () => {
  const conversationPort = conversation(moveBookingReply);
  const channel = channelWith(conversationPort);

  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, {
      type: 'sms.receipt',
      receipt: { messageId: 'sms-out-fixture-1', status: 'delivered', at: '2026-03-04T02:22:00.000Z' },
    }),
  );

  assert.equal(result.kind, 'receipt_recorded');
  assert.equal(conversationPort.receipts.length, 1);
  assert.equal(conversationPort.turns.length, 0);
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(toSmsCallbackAck(result).status, 200);
});

test('a reply that needs consent the conversation did not capture is withheld', async () => {
  const channel = channelWith(
    conversation(() => ({
      kind: 'reply',
      caseId: CASE_ID,
      content: { kind: 'template', text: 'Your booking reference is BK-1042.', templateId: 'booking-reference' },
      resolutionClaim: { kind: 'none' },
      identity: { assurance: 'contact_evidence' },
      purpose: 'sms_confirmation',
    })),
  );

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload()));

  assert.equal(result.kind, 'blocked');
  if (result.kind !== 'blocked') return;
  assert.equal(result.block.reason, 'consent_required');
  assert.equal(channel.transport.sent.length, 0, 'no message leaves without consent');
  assert.equal(toSmsCallbackAck(result).status, 200, 'the delivery itself is still acknowledged');
});

test('a confirmation is withheld when the phone number is all the identity we have', async () => {
  const channel = channelWith(
    conversation(() => ({
      kind: 'reply',
      caseId: CASE_ID,
      content: { kind: 'text', text: 'Your refund of $40.00 has been submitted.' },
      resolutionClaim: { kind: 'pending_update', operationId: '77777777-0000-4000-8000-000000000001', reason: 'backend_pending' },
      identity: { assurance: 'contact_evidence' },
      purpose: 'transactional_reply',
    })),
  );

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload()));
  assert.equal(result.kind, 'blocked');
  if (result.kind !== 'blocked') return;
  assert.equal(result.block.reason, 'identity_insufficient');
  assert.equal(channel.transport.sent.length, 0);
});

test('an opted-out number receives nothing, not even an acknowledgement reply', async () => {
  const conversationPort = conversation(() => ({
    kind: 'reply',
    caseId: CASE_ID,
    content: { kind: 'text', text: 'You have been unsubscribed.' },
    resolutionClaim: { kind: 'none' },
    identity: { assurance: 'contact_evidence' },
    purpose: 'transactional_reply',
  }));
  const channel = channelWith(conversationPort);

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload({ text: 'STOP' })));
  assert.equal(result.kind, 'blocked');
  if (result.kind !== 'blocked') return;
  assert.equal(result.block.reason, 'consent_withheld');
  assert.equal(channel.transport.sent.length, 0);
});

test('handoff and no-reply outcomes send nothing', async () => {
  const handoffChannel = channelWith(
    conversation(() => ({ kind: 'handoff', reason: 'identity_unresolved', summary: 'the customer could not complete verification' })),
  );
  const handoff = await handoffChannel.workflow.handleCallback(await envelopeFor(handoffChannel, inboundPayload()));
  assert.equal(handoff.kind, 'handoff');
  assert.equal(handoffChannel.transport.sent.length, 0);

  const quietChannel = channelWith(conversation(() => ({ kind: 'no_reply', reason: 'duplicate text within the conversation' })));
  const quiet = await quietChannel.workflow.handleCallback(await envelopeFor(quietChannel, inboundPayload()));
  assert.equal(quiet.kind, 'no_reply');
  assert.equal(quietChannel.transport.sent.length, 0);
});

test('an indeterminate send is reported as queued, never as sent or failed', async () => {
  const channel = channelWith(conversation(moveBookingReply), { responses: ['throw'] });

  const result = await channel.workflow.handleCallback(await envelopeFor(channel, inboundPayload()));
  assert.equal(result.kind, 'reply_unknown');
  if (result.kind !== 'reply_unknown') return;
  assert.equal(result.reason, 'transport');
  assert.equal(result.outbound.status, 'queued');
  assert.equal(toSmsCallbackAck(result).status, 200);
});

test('a provider rejection and a provider failure are distinguishable', async () => {
  const rejected = channelWith(conversation(moveBookingReply), {
    responses: [{ status: 422, observedAt: '2026-03-04T02:22:00.000Z', body: { error: 'recipient_blocked' } }],
  });
  const rejectedResult = await rejected.workflow.handleCallback(await envelopeFor(rejected, inboundPayload()));
  assert.equal(rejectedResult.kind, 'reply_failed');
  if (rejectedResult.kind === 'reply_failed') {
    assert.equal(rejectedResult.failure.retryable, false);
    assert.equal(rejectedResult.failure.reason, 'recipient_blocked');
    assert.equal(rejectedResult.outbound.status, 'failed');
  }

  const failed = channelWith(conversation(moveBookingReply), {
    responses: [{ status: 503, observedAt: '2026-03-04T02:22:00.000Z' }],
  });
  const failedResult = await failed.workflow.handleCallback(await envelopeFor(failed, inboundPayload()));
  assert.equal(failedResult.kind, 'reply_failed');
  if (failedResult.kind === 'reply_failed') assert.equal(failedResult.failure.retryable, true);
});
