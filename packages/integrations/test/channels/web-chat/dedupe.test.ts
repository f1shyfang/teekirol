import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inboundMessageBatchSchema } from '@teekirol/shared-types';

import { acceptChatMessage, type InboundChatDependencies } from '../../../src/channels/web-chat/inbound.js';
import {
  InMemoryChatSessionStore,
  InMemoryDeliveryRepository,
  RecordingChatIntake,
} from '../../../src/channels/web-chat/fakes.js';
import { createChatSession } from '../../../src/channels/web-chat/session.js';
import { fixtures } from './fixtures.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const RECEIVED_AT = '2026-03-04T02:15:00.000Z';

async function buildDependencies() {
  const sessions = new InMemoryChatSessionStore();
  const deliveries = new InMemoryDeliveryRepository();
  const intake = new RecordingChatIntake();
  const session = await sessions.create(
    createChatSession({
      companyId: COMPANY_ID,
      createdAt: RECEIVED_AT,
      sessionId: 'chatSession8f21a0bbccddeeff0011',
    }),
  );
  const dependencies: InboundChatDependencies = { sessions, deliveries, intake };
  return { dependencies, sessions, deliveries, intake, session };
}

test('a repeated delivery is deduplicated and never reaches the case twice', async () => {
  const { dependencies, deliveries, intake, session } = await buildDependencies();
  const submission = {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'I need to move my booking to Friday.' },
  };

  const first = await acceptChatMessage(dependencies, submission);
  const second = await acceptChatMessage(dependencies, {
    ...submission,
    receivedAt: '2026-03-04T02:15:02.000Z',
  });

  assert.equal(first.kind, 'accepted');
  assert.equal(second.kind, 'duplicate');
  if (first.kind !== 'accepted' || second.kind !== 'duplicate') return;

  assert.equal(second.messageId, first.messageId, 'a duplicate reports the message already recorded');
  assert.equal(second.firstReceivedAt, RECEIVED_AT);
  assert.equal(intake.accepted.length, 1);
  assert.equal(deliveries.size, 1);
});

test('a distinct delivery from the same session is accepted', async () => {
  const { dependencies, intake, session } = await buildDependencies();
  await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'Friday' },
  });
  const second = await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0002', text: 'At 10 if possible' },
  });
  assert.equal(second.kind, 'accepted');
  assert.equal(intake.accepted.length, 2);
});

test('an unknown session and a rejected submission write nothing', async () => {
  const { dependencies, deliveries, intake, session } = await buildDependencies();

  const unknown = await acceptChatMessage(dependencies, {
    sessionId: 'chatSession000000000000000000000',
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'hello' },
  });
  assert.equal(unknown.kind, 'unknown_session');

  const rejected = await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0002', text: '   ' },
  });
  assert.equal(rejected.kind, 'rejected');
  assert.equal(intake.accepted.length, 0);
  assert.equal(deliveries.size, 0);
});

test('the shared duplicate-delivery fixture is caught by the delivery ledger', async () => {
  const unique = fixtures.inboundBatchUnique;
  const keys = unique.messages.map(
    (message) => `${message.delivery.channel}:${message.from.address}:${message.delivery.deliveryId}`,
  );
  assert.equal(new Set(keys).size, keys.length, 'the unique batch has no repeats');
  assert.equal(inboundMessageBatchSchema.safeParse(fixtures.inboundBatchUnique).success, true);

  // The duplicate batch is valid against the message schema but repeats a delivery key;
  // deduplication is the delivery record's job, so the second delivery is refused there.
  assert.equal(inboundMessageBatchSchema.safeParse(fixtures.inboundBatchDuplicate).success, true);
  const duplicateBatch = inboundMessageBatchSchema.parse(fixtures.inboundBatchDuplicate);
  const ledger = new InMemoryDeliveryRepository();
  const outcomes = [];
  for (const message of duplicateBatch.messages) {
    outcomes.push(
      await ledger.recordDelivery({
        companyId: message.companyId,
        messageId: message.messageId,
        subscription: {
          channel: message.delivery.channel,
          address: message.from.address,
          deliveryId: message.delivery.deliveryId,
          receivedAt: message.delivery.receivedAt,
        },
      }),
    );
  }
  assert.equal(outcomes[0]?.kind, 'accepted');
  assert.equal(outcomes[1]?.kind, 'duplicate');
  assert.equal(ledger.size, 1);
});
