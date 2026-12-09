import assert from 'node:assert/strict';
import test from 'node:test';

import { toSmsCallbackAck } from '../ack.js';
import {
  FIXTURE_ENDPOINT,
  FIXTURE_SECRET,
  createFixtureSmsChannel,
  fixtureInboundPayload,
  type FixtureSmsChannel,
} from '../fixture.js';
import type { SmsConversationPort } from '../ports.js';
import type { SmsCallbackEnvelope, SmsInboundTurn, SmsReplyInstruction } from '../types.js';
import { standInMac } from './support/stand-in-mac.js';
import { createFixtureChannelGuard } from '../../../testing/guard.js';

/**
 * The platform guard at the SMS workflow's two public surfaces.
 *
 * The inbound text is decided before the delivery ledger and before the conversation layer,
 * and the reply is decided on the exact rendered text with `measureSmsBody` against the
 * smallest of the code, tenant and endpoint limits. Every sentinel is unique so a leak into a
 * decision, a checkpoint, a DTO or a transport request is detectable.
 */

const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const VERIFICATION_ID = '55555555-0000-4000-8000-000000000001';
const EMAIL_SENTINEL = 'sentinel.person@reserved-sentinel.example';
const CARD_SENTINEL = '4111 1111 1111 1111';
const SECOND_ENDPOINT = {
  ...FIXTURE_ENDPOINT,
  endpointId: 'au-sms-second',
  companyId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  address: '+61370000001',
  secretId: 'fixture-signing-secret-second',
};

function conversation(instruction: SmsReplyInstruction): SmsConversationPort & {
  readonly turns: SmsInboundTurn[];
} {
  const turns: SmsInboundTurn[] = [];
  return {
    turns,
    async respond(turn) {
      turns.push(turn);
      return instruction;
    },
  };
}

function replyWith(text: string): SmsReplyInstruction {
  return {
    kind: 'reply',
    caseId: CASE_ID,
    content: { kind: 'readback', text },
    resolutionClaim: {
      kind: 'action_confirmed',
      operationId: '77777777-0000-4000-8000-000000000001',
      externalReference: 'BK-1042',
    },
    identity: { assurance: 'challenge_verified', verificationId: VERIFICATION_ID },
    purpose: 'transactional_reply',
  };
}

async function envelopeFor(
  channel: FixtureSmsChannel,
  payload: unknown,
  options: { readonly nonce: string; readonly endpointId?: string },
): Promise<SmsCallbackEnvelope> {
  const rawBody = JSON.stringify(payload);
  const headers = await channel.sign(rawBody, {
    nonce: options.nonce,
    ...(options.endpointId === undefined ? {} : { endpointId: options.endpointId }),
  });
  return {
    endpointId: options.endpointId ?? FIXTURE_ENDPOINT.endpointId,
    headers,
    rawBody,
    receivedAt: '2026-03-04T02:21:30.000Z',
  };
}

function channelWith(
  instruction: SmsReplyInstruction,
  options: { readonly guard?: ReturnType<typeof createFixtureChannelGuard>; readonly withoutGuard?: boolean } = {},
): { channel: FixtureSmsChannel; turns: SmsInboundTurn[] } {
  const port = conversation(instruction);
  const channel = createFixtureSmsChannel({
    conversation: port,
    hmac: standInMac,
    ...(options.guard === undefined ? {} : { guard: options.guard }),
    ...(options.withoutGuard === true ? { withoutGuard: true } : {}),
  });
  return { channel, turns: port.turns };
}

function inbound(text: string, id = 'sms-in-0001', to = FIXTURE_ENDPOINT.address): unknown {
  return fixtureInboundPayload({
    id,
    from: '+61400000001',
    to,
    text,
    sentAt: '2026-03-04T02:21:00.000Z',
  });
}

test('the original inbound text is redacted before the ledger and the conversation', async () => {
  const { channel, turns } = channelWith(replyWith('We moved your booking.'));
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound(`Email ${EMAIL_SENTINEL} about it`), { nonce: 'nonce-a' }),
  );

  assert.equal(result.kind, 'replied');
  if (result.kind !== 'replied') return;
  assert.equal(result.inbound.text.includes(EMAIL_SENTINEL), false);
  assert.match(result.inbound.text, /\[email\]/);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.message.text.includes(EMAIL_SENTINEL), false);
  assert.equal(channel.ledger.records.length, 1);
  assert.equal(channel.guard.checkpoints().length, 1);
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(EMAIL_SENTINEL), false);
  assert.deepEqual(channel.guard.decisions()[0]?.reasonCodes, ['pii_email']);
});

test('a duplicate delivery returns the sanitized shape and records nothing again', async () => {
  const { channel } = channelWith(replyWith('We moved your booking.'));
  const payload = inbound(`Email ${EMAIL_SENTINEL} about it`);
  const envelope = await envelopeFor(channel, payload, { nonce: 'nonce-b' });

  await channel.workflow.handleCallback(envelope);
  const repeat = await channel.workflow.handleCallback({
    ...envelope,
    headers: await channel.sign(envelope.rawBody, { nonce: 'nonce-c' }),
  });

  assert.equal(repeat.kind, 'duplicate');
  if (repeat.kind !== 'duplicate') return;
  assert.equal(repeat.inbound.text.includes(EMAIL_SENTINEL), false);
  assert.equal(channel.ledger.records.length, 1);
  assert.equal(channel.guard.checkpoints().length, 1);
});

test('a card number blocks the delivery before the ledger and the conversation', async () => {
  const { channel, turns } = channelWith(replyWith('We moved your booking.'));
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound(`My card is ${CARD_SENTINEL}`), { nonce: 'nonce-d' }),
  );

  assert.equal(result.kind, 'guard_blocked');
  if (result.kind !== 'guard_blocked') return;
  assert.equal(result.code, 'payment_credential');
  assert.equal(channel.ledger.records.length, 0);
  assert.equal(turns.length, 0);
  // A durable scoped refusal is acknowledged, so the provider stops retrying it.
  assert.equal(toSmsCallbackAck(result).status, 200);
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(CARD_SENTINEL), false);
  // The refusal names the delivery it belongs to and nothing from the refused message.
  assert.equal(result.delivery.deliveryId, 'sms-in-0001');
  assert.equal(JSON.stringify(result).includes(CARD_SENTINEL), false);
  assert.equal(JSON.stringify(toSmsCallbackAck(result)).includes(CARD_SENTINEL), false);
});

test('a body above the code ceiling is refused on the record, not dropped as unreadable', async () => {
  const { channel, turns } = channelWith(replyWith('We moved your booking.'));
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking. '.repeat(600)), { nonce: 'nonce-d2' }),
  );

  // Normalisation would have rejected this as an unsupported payload before the guard ever
  // saw it, leaving no durable decision and no record that the message was refused.
  assert.equal(result.kind, 'guard_blocked');
  if (result.kind !== 'guard_blocked') return;
  assert.equal(result.code, 'body_too_large');
  assert.equal(channel.guard.decisions().length, 1);
  assert.equal(channel.ledger.records.length, 0);
  assert.equal(turns.length, 0);
});

test('the guard decides the body as delivered, before normalisation trims it', async () => {
  const { channel, turns } = channelWith(replyWith('We moved your booking.'));
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('   Move my booking   '), { nonce: 'nonce-d3' }),
  );

  assert.equal(result.kind, 'replied');
  if (result.kind !== 'replied') return;
  // The decision covered the delivered text, and the message carries exactly that projection.
  const decision = channel.guard.decisions()[0];
  assert.equal(decision?.outcome, 'allow');
  assert.equal(channel.guard.checkpoints()[0]?.fields.text, '   Move my booking   ');
  assert.equal(turns.length, 1);
});

test('the exact rendered reply is what the transport carries, and it is measured', async () => {
  const { channel } = channelWith(replyWith(`Moved. Call ${'+61412345678'} if it is wrong.`));
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking to Friday'), { nonce: 'nonce-e' }),
  );

  assert.equal(result.kind, 'replied');
  const [request] = channel.transport.sent;
  assert.ok(request);
  assert.equal(request.request.body.includes('+61412345678'), false);
  assert.match(request.request.body, /\[phone\]/);
  const outbound = channel.guard.decisions().find((decision) => decision.direction === 'outbound');
  assert.equal(outbound?.outcome, 'redact');
  assert.equal(channel.guard.intents().length, 1);
  assert.equal(channel.guard.intents()[0]?.status, 'claimed');
});

test('a tenant segment limit blocks a reply that renders above it, without a send', async () => {
  const guard = createFixtureChannelGuard();
  guard.store.seedRevision({
    contractVersion: '1.0',
    companyId: FIXTURE_ENDPOINT.companyId,
    revision: 1,
    publishedAt: '2026-03-04T02:15:00.000Z',
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { smsSegments: 1 },
    pii: [
      { direction: 'inbound', piiClass: 'email', handling: 'redact' },
      { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
      { direction: 'outbound', piiClass: 'email', handling: 'redact' },
      { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
    ],
    detectorRelease: 'detectors.v1',
  });
  const { channel } = channelWith(replyWith(`Your booking is moved to Friday 6 March at 10:00. Reference BK-1042. ${'Thank you. '.repeat(20)}`), { guard });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking to Friday'), { nonce: 'nonce-f' }),
  );

  assert.equal(result.kind, 'blocked');
  if (result.kind !== 'blocked') return;
  assert.equal(result.block.reason, 'content_refused');
  assert.equal(result.block.reason === 'content_refused' ? result.block.code : '', 'sms_segments_exceeded');
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(channel.guard.intents().length, 0);
});

test('a free-text handoff summary is decided, and a refused one is withheld', async () => {
  const handoff: SmsReplyInstruction = {
    kind: 'handoff',
    reason: 'customer_request',
    summary: `Customer asked to be called back on ${EMAIL_SENTINEL}`,
  };
  const { channel } = channelWith(handoff);
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Please call me'), { nonce: 'nonce-g' }),
  );

  assert.equal(result.kind, 'handoff');
  if (result.kind !== 'handoff') return;
  assert.equal(result.summary.includes(EMAIL_SENTINEL), false);
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(EMAIL_SENTINEL), false);
});

test('a receipt is a typed delivery state and its provider detail is dropped', async () => {
  const { channel } = channelWith(replyWith('Moved.'));
  const payload = {
    type: 'sms.receipt',
    receipt: {
      messageId: 'sms-out-fixture-99',
      status: 'failed',
      at: '2026-03-04T02:25:00.000Z',
      detail: `provider says ${EMAIL_SENTINEL} bounced`,
    },
  };
  const records: unknown[] = [];
  const channelWithReceipts = createFixtureSmsChannel({
    conversation: {
      async respond() {
        return { kind: 'no_reply', reason: 'receipt_only' };
      },
      async recordReceipt(notice) {
        records.push(notice);
      },
    },
    hmac: standInMac,
  });

  const result = await channelWithReceipts.workflow.handleCallback(
    await envelopeFor(channelWithReceipts, payload, { nonce: 'nonce-h' }),
  );

  assert.equal(result.kind, 'receipt_recorded');
  assert.equal(JSON.stringify(records).includes(EMAIL_SENTINEL), false);
  assert.equal(JSON.stringify(result).includes(EMAIL_SENTINEL), false);
  void channel;
});

test('two endpoints of two companies keep separate decisions for the same delivery id', async () => {
  const guard = createFixtureChannelGuard();
  const port = conversation(replyWith('Moved.'));
  const channel = createFixtureSmsChannel({
    conversation: port,
    hmac: standInMac,
    guard,
    endpoints: [FIXTURE_ENDPOINT, SECOND_ENDPOINT],
    secrets: { [FIXTURE_ENDPOINT.secretId]: FIXTURE_SECRET, [SECOND_ENDPOINT.secretId]: FIXTURE_SECRET },
  });

  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'shared-delivery-1'), { nonce: 'nonce-i' }),
  );
  const second = await channel.workflow.handleCallback(
    await envelopeFor(
      channel,
      inbound('Move my booking', 'shared-delivery-1', SECOND_ENDPOINT.address),
      { nonce: 'nonce-j', endpointId: SECOND_ENDPOINT.endpointId },
    ),
  );

  assert.equal(first.kind, 'replied');
  assert.equal(second.kind, 'replied');
  const decisions = guard.decisions();
  assert.deepEqual(
    [...new Set(decisions.map((decision) => decision.companyId))].sort(),
    [FIXTURE_ENDPOINT.companyId, SECOND_ENDPOINT.companyId].sort(),
  );
  assert.equal(guard.checkpoints().length, 2);
});

test('an unavailable guard is a retryable failure and processes nothing', async () => {
  const guard = createFixtureChannelGuard();
  const { channel, turns } = channelWith(replyWith('Moved.'), { guard });
  const envelope = await envelopeFor(channel, inbound('Move my booking'), { nonce: 'nonce-k' });
  guard.faults.fail(new Error('the decision ledger is down'));

  const result = await channel.workflow.handleCallback(envelope);

  assert.equal(result.kind, 'guard_unavailable');
  assert.equal(toSmsCallbackAck(result).status, 503);
  assert.equal(channel.ledger.records.length, 0);
  assert.equal(turns.length, 0);
});

test('a workflow without a guard processes nothing and sends nothing', async () => {
  const { channel, turns } = channelWith(replyWith('Moved.'), { withoutGuard: true });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking'), { nonce: 'nonce-l' }),
  );

  assert.equal(result.kind, 'guard_blocked');
  if (result.kind !== 'guard_blocked') return;
  assert.equal(result.code, 'guard_scope_missing');
  assert.equal(channel.ledger.records.length, 0);
  assert.equal(turns.length, 0);
  assert.equal(channel.transport.sent.length, 0);
});

test('an oversize callback is refused before authentication or parsing', async () => {
  const port = conversation(replyWith('Moved.'));
  const channel = createFixtureSmsChannel({
    conversation: port,
    hmac: standInMac,
    maxCallbackBytes: 64,
  });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking'), { nonce: 'nonce-m' }),
  );

  assert.equal(result.kind, 'rejected');
  if (result.kind !== 'rejected') return;
  assert.equal(result.reason, 'oversized_callback');
  assert.equal(toSmsCallbackAck(result).status, 400);
});
