import assert from 'node:assert/strict';
import test from 'node:test';

import { deterministicGuardId } from '@teekirol/guardrails';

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
  // The provider answered definitively, so the effect is recorded as sent against its own claim
  // rather than left looking like an unknown outcome.
  assert.equal(channel.guard.intents()[0]?.status, 'sent');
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

test('the complete reply is decided before trimming, so padding cannot slip past a limit', async () => {
  const guard = createFixtureChannelGuard();
  guard.store.seedRevision({
    contractVersion: '1.0',
    companyId: FIXTURE_ENDPOINT.companyId,
    revision: 2,
    publishedAt: '2026-03-04T02:15:00.000Z',
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    // 40 code units: the reply below is 15 once trimmed and 45 as rendered.
    limits: { messageBodyCodeUnits: 40 },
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
  const padded = `${' '.repeat(15)}Moved to Friday.${' '.repeat(15)}`;
  const { channel } = channelWith(replyWith(padded), { guard });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking to Friday'), { nonce: 'nonce-pad' }),
  );

  assert.equal(result.kind, 'blocked');
  if (result.kind !== 'blocked') return;
  assert.equal(result.block.reason, 'content_refused');
  assert.equal(result.block.reason === 'content_refused' ? result.block.code : '', 'body_too_large');
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(channel.guard.intents().length, 0);
});

test('a downstream exception leaves the delivery pending and the retry resumes it once', async () => {
  const instruction = replyWith('We moved your booking.');
  const turns: SmsInboundTurn[] = [];
  let failing = true;
  const conversation: SmsConversationPort = {
    async respond(turn) {
      turns.push(turn);
      if (failing) throw new Error('the case store is down');
      return instruction;
    },
  };
  const channel = createFixtureSmsChannel({ conversation, hmac: standInMac });

  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9001'), { nonce: 'nonce-r1' }),
  );

  // No durable outcome: the provider retries, and nothing from the exception travels.
  assert.equal(first.kind, 'retry');
  if (first.kind !== 'retry') return;
  assert.equal(first.reason, 'conversation_unavailable');
  assert.equal(channel.ledger.records.length, 1);
  assert.equal(channel.guard.checkpoints().length, 1);
  assert.equal(channel.guard.checkpoints()[0]?.status, 'pending');
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(toSmsCallbackAck(first).status, 503);

  // The retry presents the same stable delivery identity, so the idempotent responder sees a
  // retry rather than a second message, and the reply is sent once.
  failing = false;
  const retried = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9001'), { nonce: 'nonce-r2' }),
  );

  assert.equal(retried.kind, 'replied');
  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.deliveryKey, turns[1]?.deliveryKey);
  assert.equal(turns[0]?.message.messageId, turns[1]?.message.messageId);
  assert.equal(channel.ledger.records.length, 1);
  assert.equal(channel.transport.sent.length, 1);
  assert.equal(channel.guard.checkpoints()[0]?.status, 'completed');
  // The one dispatch carries the effect identity the retry resumed with, and the definitive
  // provider answer is recorded against that claim instead of leaving it looking unknown.
  assert.equal(channel.transport.sent[0]?.request.idempotencyKey, retried.outbound.messageId);
  assert.equal(channel.guard.intents().length, 1);
  assert.equal(channel.guard.intents()[0]?.status, 'sent');

  // And now the delivery is finished: a third callback is a duplicate, with no third respond
  // and no second SMS.
  const settled = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9001'), { nonce: 'nonce-r3' }),
  );
  assert.equal(settled.kind, 'duplicate');
  assert.equal(turns.length, 2);
  assert.equal(channel.transport.sent.length, 1);
});

test('a recovered process resumes the same delivery and dispatches the same effect once', async () => {
  // One conversation store, idempotent for the delivery identity it is handed, and one guard
  // store: both outlive the workflow object that talks to them.
  const instruction = replyWith('We moved your booking.');
  const turns: SmsInboundTurn[] = [];
  let available = false;
  const store: SmsConversationPort = {
    async respond(turn) {
      turns.push(turn);
      if (!available) throw new Error('the case store is down');
      return instruction;
    },
  };
  const guard = createFixtureChannelGuard();
  const first = createFixtureSmsChannel({ conversation: store, hmac: standInMac, guard });

  const failed = await first.workflow.handleCallback(
    await envelopeFor(first, inbound('Move my booking', 'sms-in-9100'), { nonce: 'nonce-x1' }),
  );
  assert.equal(failed.kind, 'retry');
  assert.equal(first.guard.checkpoints()[0]?.status, 'pending');
  assert.equal(first.transport.sent.length, 0);
  assert.equal(first.guard.intents().length, 0);

  // The process is reconstructed around the same guard, ledger and provider transport: nothing
  // about the delivery is remembered in the workflow object that failed.
  available = true;
  const recovered = createFixtureSmsChannel({
    conversation: store,
    hmac: standInMac,
    guard: first.guard,
    transport: first.transport,
    ledger: first.ledger,
  });
  const resumed = await recovered.workflow.handleCallback(
    await envelopeFor(recovered, inbound('Move my booking', 'sms-in-9100'), { nonce: 'nonce-x2' }),
  );

  assert.equal(resumed.kind, 'replied');
  if (resumed.kind !== 'replied') return;
  // One dispatch, and it carries the identity the delivery derives rather than a fresh value: the
  // same canonical message, the same conversation turn and the same outbound effect.
  assert.equal(recovered.transport.sent.length, 1);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.deliveryKey, turns[1]?.deliveryKey);
  assert.equal(turns[0]?.message.messageId, turns[1]?.message.messageId);
  assert.equal(resumed.outbound.messageId, deterministicGuardId('sms-outbound-message', [
    FIXTURE_ENDPOINT.companyId,
    FIXTURE_ENDPOINT.endpointId,
    turns[1]?.deliveryKey ?? '',
  ]));
  assert.equal(recovered.transport.sent[0]?.request.idempotencyKey, resumed.outbound.messageId);
  assert.equal(recovered.guard.checkpoints()[0]?.status, 'completed');
  // The single intent is the effect tracker: one logical effect, settled as sent against its own
  // claim rather than left looking unknown.
  assert.equal(recovered.guard.intents().length, 1);
  assert.equal(recovered.guard.intents()[0]?.status, 'sent');

  // A further reconstruction sees a finished delivery: no second conversation turn, no second SMS.
  const later = createFixtureSmsChannel({
    conversation: store,
    hmac: standInMac,
    guard: first.guard,
    transport: first.transport,
    ledger: first.ledger,
  });
  const repeat = await later.workflow.handleCallback(
    await envelopeFor(later, inbound('Move my booking', 'sms-in-9100'), { nonce: 'nonce-x3' }),
  );
  assert.equal(repeat.kind, 'duplicate');
  assert.equal(later.transport.sent.length, 1);
  assert.equal(turns.length, 2);
  assert.equal(later.guard.intents().length, 1);
});

test('an uncertain send is parked for review and never resent', async () => {
  const channel = createFixtureSmsChannel({
    conversation: conversation(replyWith('We moved your booking.')),
    hmac: standInMac,
    responses: ['throw'],
  });

  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9002'), { nonce: 'nonce-u1' }),
  );

  // The provider outcome is unknown: the reply is reported as such, not as sent or rejected.
  assert.equal(first.kind, 'reply_unknown');
  if (first.kind !== 'reply_unknown') return;
  assert.equal(channel.transport.sent.length, 1);
  assert.equal(channel.guard.checkpoints()[0]?.status, 'completed');

  // The one-attempt claim is parked, and the operator view names it with safe references only.
  const parked = await channel.guard.guard.listParkedOutbound({
    companyId: FIXTURE_ENDPOINT.companyId,
    channel: 'sms',
    endpointRef: FIXTURE_ENDPOINT.endpointId,
  });
  assert.equal(parked.kind, 'listed');
  if (parked.kind !== 'listed') return;
  assert.equal(parked.dispatches.length, 1);
  assert.equal(parked.dispatches[0]?.intentId, channel.guard.intents()[0]?.intentId);
  assert.equal(parked.dispatches[0]?.status, 'claimed');
  assert.equal(parked.dispatches[0]?.needsReview, true);
  assert.equal(parked.dispatches[0]?.reason, 'unknown_outcome');
  const dump = JSON.stringify(parked);
  assert.equal(dump.includes('+61412345678'), false);
  assert.equal(dump.includes('We moved your booking.'), false);
  assert.equal(dump.includes('"recipient"'), false);

  // An ordinary retry is answered from the durable outcome: no second send, no blind resend.
  const retried = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9002'), { nonce: 'nonce-u2' }),
  );
  assert.equal(retried.kind, 'duplicate');
  assert.equal(channel.transport.sent.length, 1);
});

test('a refusal that cannot be recorded is retryable and is recorded once on the retry', async () => {
  const guard = createFixtureChannelGuard();
  // The reply needs more segments than the channel sends, so it is refused on its size before
  // any provider call. The first guard transaction after the intake decision is the refusal
  // read, and it fails.
  const oversize = 'A'.repeat(1_000);
  const channel = createFixtureSmsChannel({
    conversation: conversation(replyWith(oversize)),
    hmac: standInMac,
    guard,
  });

  guard.faults.failAfter(1, new Error('the decision ledger is down'));
  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9003'), { nonce: 'nonce-b1' }),
  );

  assert.equal(first.kind, 'retry');
  if (first.kind !== 'retry') return;
  assert.equal(first.reason, 'refusal_unavailable');
  assert.equal(toSmsCallbackAck(first).status, 503);
  assert.equal(channel.transport.sent.length, 0);
  assert.equal(channel.guard.decisions().filter((decision) => decision.direction === 'outbound').length, 0);

  guard.faults.clear();
  const retried = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9003'), { nonce: 'nonce-b2' }),
  );

  assert.equal(retried.kind, 'blocked');
  if (retried.kind !== 'blocked') return;
  assert.equal(channel.transport.sent.length, 0);
  const outbound = channel.guard.decisions().filter((decision) => decision.direction === 'outbound');
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0]?.outcome, 'block');
  assert.equal(JSON.stringify(outbound).includes(oversize), false);
  assert.equal(channel.guard.checkpoints()[0]?.status, 'completed');

  // A third callback is answered from the durable outcome rather than re-deciding the reply.
  const settled = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking', 'sms-in-9003'), { nonce: 'nonce-b3' }),
  );
  assert.equal(settled.kind, 'duplicate');
  assert.equal(channel.guard.decisions().filter((decision) => decision.direction === 'outbound').length, 1);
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

test('the complete handoff summary is measured before trimming, and a refused one is withheld', async () => {
  // Padding is part of what would be handed over, so it is the measured candidate: a summary
  // reviewed only after a trim would hide everything the trim removed.
  const padded = `${' '.repeat(20)}Customer asked to be called back on ${EMAIL_SENTINEL}`;
  const { channel } = channelWith({ kind: 'handoff', reason: 'customer_request', summary: padded });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Please call me', 'sms-in-h1'), { nonce: 'nonce-h1' }),
  );

  assert.equal(result.kind, 'handoff');
  if (result.kind !== 'handoff') return;
  // The address is withheld by the review, and the handed-over summary carries nothing of it.
  assert.equal(result.summary.includes(EMAIL_SENTINEL), false);
  assert.equal(JSON.stringify(channel.guard.decisions()).includes(EMAIL_SENTINEL), false);

  // A summary past the body ceiling is refused on the raw text rather than accepted trimmed.
  const oversize = `Call back ${'now '.repeat(2_100)}`;
  const blocked = channelWith({ kind: 'handoff', reason: 'customer_request', summary: oversize });
  const refused = await blocked.channel.workflow.handleCallback(
    await envelopeFor(blocked.channel, inbound('Please call me', 'sms-in-h2'), { nonce: 'nonce-h2' }),
  );
  assert.equal(refused.kind, 'handoff');
  if (refused.kind !== 'handoff') return;
  assert.equal(refused.summary.includes('now now now'), false);
  const handoffDecision = blocked.channel.guard
    .decisions()
    .find((decision) => decision.direction === 'outbound');
  assert.equal(handoffDecision?.outcome, 'block');
  assert.equal(handoffDecision?.winningRule, 'body_too_large');
  // The handoff itself still happens: the operator needs to know the customer needs a person.
  assert.equal(blocked.channel.guard.checkpoints()[0]?.status, 'completed');
});

test('a handoff summary review that cannot be taken is retried instead of acknowledged', async () => {
  const guard = createFixtureChannelGuard();
  const handoff: SmsReplyInstruction = {
    kind: 'handoff',
    reason: 'customer_request',
    summary: `Customer asked to be called back on ${EMAIL_SENTINEL}`,
  };
  const channel = createFixtureSmsChannel({
    conversation: conversation(handoff),
    hmac: standInMac,
    guard,
  });

  // The intake decision succeeds, then the summary review cannot be written: the delivery is
  // not acknowledged and the intake is left pending, so the retry finishes the same handoff.
  guard.faults.failAfter(1, new Error('the decision ledger is down'));
  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Please call me', 'sms-in-h3'), { nonce: 'nonce-h3' }),
  );
  assert.equal(first.kind, 'retry');
  if (first.kind !== 'retry') return;
  assert.equal(first.reason, 'handoff_unavailable');
  assert.equal(toSmsCallbackAck(first).status, 503);
  assert.equal(guard.checkpoints()[0]?.status, 'pending');
  assert.equal(guard.decisions().filter((decision) => decision.direction === 'outbound').length, 0);

  guard.faults.clear();
  const retried = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Please call me', 'sms-in-h3'), { nonce: 'nonce-h4' }),
  );
  assert.equal(retried.kind, 'handoff');
  if (retried.kind !== 'handoff') return;
  assert.equal(retried.summary.includes(EMAIL_SENTINEL), false);
  assert.equal(guard.checkpoints()[0]?.status, 'completed');
  assert.equal(guard.decisions().filter((decision) => decision.direction === 'outbound').length, 1);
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

test('a workflow without a guard processes nothing, sends nothing and stays retryable', async () => {
  const { channel, turns } = channelWith(replyWith('Moved.'), { withoutGuard: true });
  const result = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('Move my booking'), { nonce: 'nonce-l' }),
  );

  // An authenticated callback with no guard is a service fault, not a refusal: nothing was
  // decided and no checkpoint exists, so the provider must retry rather than stop.
  assert.equal(result.kind, 'guard_unavailable');
  assert.equal(toSmsCallbackAck(result).status, 503);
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

test('the consent a text declares is bound with the delivery and resumed, not re-read', async () => {
  // A STOP is a consent declaration carried by the text itself. It is read from the complete
  // body the decision covers and bound with the delivery, so the retry that finishes this
  // delivery acts on the declaration that was admitted.
  const instruction = replyWith('We moved your booking.');
  const turns: SmsInboundTurn[] = [];
  let failing = true;
  const conversationPort: SmsConversationPort = {
    async respond(turn) {
      turns.push(turn);
      if (failing) throw new Error('the case store is down');
      return instruction;
    },
  };
  const channel = createFixtureSmsChannel({ conversation: conversationPort, hmac: standInMac });

  const first = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('STOP', 'sms-in-9101'), { nonce: 'nonce-s1' }),
  );
  assert.equal(first.kind, 'retry');
  const [checkpoint] = channel.guard.checkpoints();
  assert.equal(checkpoint?.status, 'pending');
  // The declaration is bound as its status only: the capture instant a keyword carries is this
  // callback's own arrival time, so it is not part of the delivery's identity.
  assert.deepEqual(checkpoint?.deliveryFacts?.consent, { status: 'withheld' });

  // The retry resumes the same pending intake and reaches the consent rules with the admitted
  // declaration: a withheld consent stops every purpose, including a plain reply.
  failing = false;
  const retried = await channel.workflow.handleCallback(
    await envelopeFor(channel, inbound('STOP', 'sms-in-9101'), { nonce: 'nonce-s2' }),
  );
  assert.equal(retried.kind, 'blocked');
  if (retried.kind !== 'blocked') return;
  assert.equal(retried.block.reason, 'consent_withheld');
  assert.equal(retried.inbound.consent?.status, 'withheld');
  assert.equal(turns.length, 2, 'the retry resumes the same delivery rather than a second one');
  assert.deepEqual(turns[1]?.message.consent, turns[0]?.message.consent);
  assert.equal(channel.ledger.records.length, 1);
  assert.equal(channel.transport.sent.length, 0);
});
