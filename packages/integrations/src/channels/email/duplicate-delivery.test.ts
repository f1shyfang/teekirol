import assert from 'node:assert/strict';
import test from 'node:test';

import { deliveryKey } from '@teekirol/shared-types';

import { deriveDeliveryIdentity } from './identifiers.js';
import type { EmailInboundResult } from './ports.js';
import {
  FIXTURE_COMPANY_ID,
  FIXTURE_INBOUND_BOOKING_CHANGE,
  FIXTURE_MAILBOX,
  FIXTURE_NOW,
  createFixtureAdapter,
} from './fixtures.js';

/**
 * Duplicate delivery.
 *
 * Providers retry. A retry carries the same provider message identity, so it must produce the
 * same ids and be refused by the delivery repository: one case event, one reply, at most one
 * write.
 */

function accepted(result: EmailInboundResult): Extract<EmailInboundResult, { kind: 'accepted' }> {
  if (result.kind !== 'accepted') assert.fail(`expected an accepted callback, got ${result.kind}`);
  return result;
}

test('a second delivery of the same provider message is a duplicate, not a second message', async () => {
  const bundle = createFixtureAdapter();
  const first = accepted(
    await bundle.adapter.receive(await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE)),
  );

  const retry = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    signedAtSeconds: Math.floor(Date.parse(FIXTURE_NOW) / 1000) - 60,
  });
  const second = await bundle.adapter.receive(retry);

  assert.equal(second.kind, 'duplicate');
  if (second.kind !== 'duplicate') return;
  assert.equal(second.messageId, first.message.messageId);
  assert.equal(second.firstReceivedAt, FIXTURE_INBOUND_BOOKING_CHANGE.receivedAt);
  assert.equal(second.deliveryKey, deliveryKey(first.message));
  assert.match(second.deliveryKey, /^email:priya@example\.test:/);
  assert.equal(bundle.deliveryRepository.size, 1);
});

test('a provider retry counter does not create a second message', async () => {
  const bundle = createFixtureAdapter();
  const first = accepted(
    await bundle.adapter.receive(await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE)),
  );
  assert.equal(first.message.delivery.attempts, 1);

  const retried = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    deliveryAttempt: 2,
  });
  const second = await bundle.adapter.receive(retried);

  assert.equal(second.kind, 'duplicate');
  if (second.kind !== 'duplicate') return;
  assert.equal(second.messageId, first.message.messageId);
  assert.equal(bundle.deliveryRepository.size, 1);
});

test('two different provider messages from one sender are two messages', async () => {
  const bundle = createFixtureAdapter();
  const first = accepted(
    await bundle.adapter.receive(await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE)),
  );
  const second = accepted(
    await bundle.adapter.receive(
      await bundle.provider.createCallback({
        ...FIXTURE_INBOUND_BOOKING_CHANGE,
        providerMessageId: '<CAF1a2b3c4d5f000@mail.example.test>',
        text: 'Also, can I add a second guest?',
      }),
    ),
  );

  assert.notEqual(second.message.messageId, first.message.messageId);
  assert.notEqual(second.message.delivery.deliveryId, first.message.delivery.deliveryId);
  assert.equal(bundle.deliveryRepository.size, 2);
});

test('derived ids are stable for one provider message and distinct across messages', async () => {
  const scope = { companyId: FIXTURE_COMPANY_ID, mailboxId: FIXTURE_MAILBOX.mailboxId };
  const first = await deriveDeliveryIdentity({ ...scope, providerMessageId: '<CAF1a2b3c4d5e6f7@mail.example.test>' });
  const repeat = await deriveDeliveryIdentity({ ...scope, providerMessageId: '<CAF1a2b3c4d5e6f7@mail.example.test>' });
  const other = await deriveDeliveryIdentity({ ...scope, providerMessageId: '<CAF1a2b3c4d5e6f8@mail.example.test>' });

  assert.deepEqual(first, repeat);
  assert.notEqual(first.messageId, other.messageId);
  // The readable part keeps the delivery traceable back to the provider.
  assert.match(first.deliveryId, /^CAF1a2b3c4d5e6f7-mail\.example\.test-/);
  assert.match(first.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('one company cannot claim a delivery key that belongs to another', async () => {
  const bundle = createFixtureAdapter();
  await bundle.adapter.receive(await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE));

  const subscription = {
    channel: 'email' as const,
    address: 'priya@example.test',
    deliveryId: (
      await deriveDeliveryIdentity({
        companyId: FIXTURE_COMPANY_ID,
        mailboxId: FIXTURE_MAILBOX.mailboxId,
        providerMessageId: FIXTURE_INBOUND_BOOKING_CHANGE.providerMessageId,
      })
    ).deliveryId,
    receivedAt: FIXTURE_NOW,
  };
  const sameCompany = await bundle.deliveryRepository.recordDelivery({
    companyId: FIXTURE_COMPANY_ID,
    messageId: '11111111-0000-4000-8000-000000000001',
    subscription,
  });
  const otherCompany = await bundle.deliveryRepository.recordDelivery({
    companyId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    messageId: '11111111-0000-4000-8000-000000000002',
    subscription,
  });

  assert.equal(sameCompany.kind, 'duplicate');
  assert.equal(otherCompany.kind, 'accepted');
});
