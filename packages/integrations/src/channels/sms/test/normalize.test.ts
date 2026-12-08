import assert from 'node:assert/strict';
import test from 'node:test';

import { inboundMessageSchema } from '@teekirol/shared-types';

import { FIXTURE_ENDPOINT } from '../fixture.js';
import { normalizeSmsInbound, parseSmsBody } from '../normalize.js';
import type { SmsProviderMessage } from '../types.js';
import { loadSharedFixture } from './support/shared-fixtures.js';

const message: SmsProviderMessage = {
  kind: 'message',
  providerMessageId: 'sms-2026-03-04-8891',
  from: '+61412345678',
  to: FIXTURE_ENDPOINT.address,
  text: 'Thanks, the new time works.',
  sentAt: '2026-03-04T02:21:00.000Z',
  contentType: 'text',
  attempt: 1,
  segments: 1,
};

const RECEIVED_AT = '2026-03-04T02:21:00.500Z';

function normalise(overrides: Partial<typeof message> = {}, messageId = '22222222-0000-4000-8000-0000000000a1') {
  return normalizeSmsInbound({
    delivery: { ...message, ...overrides },
    endpoint: FIXTURE_ENDPOINT,
    messageId,
    receivedAt: RECEIVED_AT,
  });
}

test('a delivered SMS normalises to the v1 inbound-message contract', () => {
  const result = normalise();
  assert.equal(result.kind, 'normalised');
  if (result.kind !== 'normalised') return;

  const { message: inbound } = result;
  assert.equal(inboundMessageSchema.safeParse(inbound).success, true, 'the normalised message must validate');
  assert.equal(inbound.companyId, FIXTURE_ENDPOINT.companyId, 'the company comes from the endpoint, never the sender');
  assert.equal(inbound.delivery.channel, 'sms');
  assert.equal(inbound.delivery.deliveryId, message.providerMessageId);
  assert.equal(inbound.delivery.authenticated, true, 'the callback signature was verified before normalisation');
  assert.equal(inbound.delivery.provider, FIXTURE_ENDPOINT.providerId);
  assert.deepEqual(inbound.from, { channel: 'sms', address: '+61412345678' });
  assert.equal(inbound.text, message.text);
  assert.equal(inbound.contentType, 'text');
  assert.equal(inbound.consent?.status, 'not_requested');
});

test('a phone number is contact evidence, so the message carries no case or actor', () => {
  const result = normalise();
  assert.equal(result.kind, 'normalised');
  if (result.kind !== 'normalised') return;

  assert.equal(result.message.caseId, undefined, 'a case is linked only after identity is established');
  assert.equal(result.message.senderActorId, undefined, 'the sender is not an authenticated actor');
});

test('the adapter owns the fields assignment A pins for SMS', () => {
  const batch = loadSharedFixture('valid/inbound-message-batch.unique-deliveries.json');
  const messages = (batch.messages ?? []) as Record<string, unknown>[];
  const published = messages.find((entry) => (entry.delivery as Record<string, unknown>).channel === 'sms');
  assert.ok(published, 'the shared batch contains an SMS example');

  const sharedDelivery = published.delivery as Record<string, unknown>;
  const result = normalise({
    providerMessageId: String(sharedDelivery.deliveryId),
    text: String(published.text),
  });
  assert.equal(result.kind, 'normalised');
  if (result.kind !== 'normalised') return;

  assert.equal(result.message.delivery.channel, sharedDelivery.channel);
  assert.equal(result.message.delivery.deliveryId, sharedDelivery.deliveryId);
  // The provider name is ours, taken from the endpoint, so it is compared by shape rather
  // than by the example's value; the field is present and non-empty either way.
  assert.equal(result.message.delivery.provider, FIXTURE_ENDPOINT.providerId);
  assert.equal(typeof sharedDelivery.provider, 'string');
  assert.equal(result.message.from.address, (published.from as Record<string, unknown>).address);
  assert.equal(result.message.text, published.text);
  assert.equal(result.message.contentType, published.contentType);
  // The published example is already past the identity step; the adapter must not be.
  assert.equal(result.message.caseId, undefined);
  assert.equal(result.message.senderActorId, undefined);
});

test('opt-out and opt-in keywords are recorded as consent, not as ordinary text', () => {
  const optedOut = normalise({ text: 'STOP' });
  assert.equal(optedOut.kind, 'normalised');
  if (optedOut.kind !== 'normalised') return;
  assert.deepEqual(optedOut.message.consent, { status: 'withheld', capturedAt: RECEIVED_AT });

  const optedIn = normalise({ text: 'Start' });
  assert.equal(optedIn.kind, 'normalised');
  if (optedIn.kind !== 'normalised') return;
  assert.equal(optedIn.message.consent?.status, 'granted');
});

test('a delivery for another number, an unreadable sender and an empty body are refused', () => {
  const wrongNumber = normalise({ to: '+61370009999' });
  assert.equal(wrongNumber.kind, 'rejected');
  if (wrongNumber.kind === 'rejected') assert.equal(wrongNumber.rejection.reason, 'endpoint_address_mismatch');

  const badSender = normalise({ from: '0412 345 678' });
  assert.equal(badSender.kind, 'rejected');
  if (badSender.kind === 'rejected') assert.equal(badSender.rejection.reason, 'invalid_sender_address');

  const blank = normalise({ text: '   ' });
  assert.equal(blank.kind, 'rejected');
  if (blank.kind === 'rejected') assert.equal(blank.rejection.reason, 'empty_message_body');
});

test('a delivery attempt is carried through so a retry is recognisable', () => {
  const retried = normalise({ attempt: 3 });
  assert.equal(retried.kind, 'normalised');
  if (retried.kind !== 'normalised') return;
  assert.equal(retried.message.delivery.attempts, 3);
});

test('a body that is not JSON is reported rather than parsed loosely', () => {
  assert.equal(parseSmsBody('{"type":"sms.message"}').ok, true);
  assert.equal(parseSmsBody('not json').ok, false);
});
