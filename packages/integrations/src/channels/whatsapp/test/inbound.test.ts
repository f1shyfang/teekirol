import assert from 'node:assert/strict';
import test from 'node:test';

import { deliveryKey, inboundMessageSchema } from '@teekirol/shared-types';

import {
  BUSINESS_NUMBER,
  CALLBACK_RECEIVED_AT,
  COMPANY_ID,
  CUSTOMER_ADDRESS,
  MESSAGE_RECEIVED_AT,
  PROVIDER_MESSAGE_ID,
  buildCallback,
  callbackRequest,
  createContinuitySpy,
  createInboundHarness,
} from './support/harness.js';

const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const ACTOR_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const VERIFICATION_ID = '99999999-0000-4000-8000-000000000001';

test('an authenticated callback normalises into the shared inbound-message contract', async () => {
  const continuity = createContinuitySpy();
  const harness = createInboundHarness({ continuity });
  const outcome = await harness.accept(buildCallback());

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.authentication.authenticated, true);
  assert.equal(outcome.accepted.length, 1);
  assert.equal(outcome.duplicates.length, 0);
  assert.equal(outcome.rejected.length, 0);

  const accepted = outcome.accepted[0];
  assert.equal(inboundMessageSchema.safeParse(accepted.message).success, true);
  assert.equal(accepted.message.delivery.channel, 'whatsapp');
  assert.equal(accepted.message.delivery.authenticated, true);
  assert.equal(accepted.message.delivery.deliveryId, PROVIDER_MESSAGE_ID);
  assert.equal(accepted.message.delivery.receivedAt, MESSAGE_RECEIVED_AT);
  assert.equal(accepted.message.from.address, CUSTOMER_ADDRESS.address);
  assert.equal(accepted.message.companyId, COMPANY_ID);
  assert.equal(accepted.message.contentType, 'text');
  assert.equal(accepted.message.text, 'I need to move my booking to Friday.');
  assert.equal(accepted.message.caseId, undefined);
  assert.equal(accepted.deliveryKey, deliveryKey(accepted.message));
  assert.equal(accepted.number.phoneNumberId, BUSINESS_NUMBER.phoneNumberId);
  assert.equal(accepted.requiresVerification, false);
  assert.equal(accepted.continuity.kind, 'new_request');
  assert.equal(harness.deliveries.records.length, 1);
  assert.equal(continuity.requests.length, 1);
});

test('an unsigned callback is rejected before any delivery is recorded', async () => {
  const continuity = createContinuitySpy();
  const harness = createInboundHarness({ continuity });
  const outcome = await harness.accept(buildCallback(), { signature: '' });

  assert.equal(outcome.kind, 'callback_rejected');
  assert.equal(outcome.kind === 'callback_rejected' && outcome.reason, 'unauthenticated');
  assert.equal(harness.deliveries.records.length, 0);
  assert.equal(continuity.requests.length, 0);
});

test('a callback that was altered in transit is rejected', async () => {
  const continuity = createContinuitySpy();
  const harness = createInboundHarness({ continuity });
  const signed = callbackRequest(buildCallback());
  const tampered = { ...signed, rawBody: signed.rawBody.replace('Friday', 'Saturday') };

  const outcome = await harness.service.acceptCallback(tampered);
  assert.equal(outcome.kind === 'callback_rejected' && outcome.reason, 'unauthenticated');
  assert.equal(harness.deliveries.records.length, 0);
  assert.equal(continuity.requests.length, 0);
});

test('a deployment without an app secret cannot authenticate any callback', async () => {
  const harness = createInboundHarness({ appSecret: undefined });
  const outcome = await harness.accept(buildCallback());
  assert.equal(outcome.kind === 'callback_rejected' && outcome.reason, 'unauthenticated');
  assert.equal(harness.deliveries.records.length, 0);
});

test('a repeated delivery is reported once and creates one case event', async () => {
  const continuity = createContinuitySpy();
  const harness = createInboundHarness({ continuity });

  const first = await harness.accept(buildCallback());
  const second = await harness.accept(buildCallback());

  assert.equal(first.kind, 'processed');
  assert.equal(second.kind, 'processed');
  if (second.kind !== 'processed') return;
  assert.equal(second.accepted.length, 0);
  assert.equal(second.duplicates.length, 1);
  assert.equal(second.duplicates[0].source, 'delivery_repository');
  assert.equal(second.duplicates[0].firstReceivedAt, MESSAGE_RECEIVED_AT);
  assert.equal(harness.deliveries.records.length, 1);
  assert.equal(continuity.requests.length, 1);
});

test('a callback holding the same delivery twice is deduplicated before any write', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({ messages: [{ text: 'first copy' }, { text: 'second copy' }] }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  assert.equal(outcome.duplicates.length, 1);
  assert.equal(outcome.duplicates[0].source, 'batch');
  assert.equal(harness.deliveries.records.length, 1);
});

test('a provider message id outside the contract pattern is mapped to a stable delivery id', async () => {
  const continuity = createContinuitySpy();
  const harness = createInboundHarness({ continuity });
  const providerId = 'wamid.HBgM+azQvYmFzZTY0Lw==';

  const first = await harness.accept(buildCallback({ messages: [{ id: providerId }] }));
  const second = await harness.accept(buildCallback({ messages: [{ id: providerId }] }));

  assert.equal(first.kind, 'processed');
  if (first.kind !== 'processed') return;
  const mapped = first.accepted[0].message.delivery.deliveryId;
  assert.notEqual(mapped, providerId);
  assert.match(mapped, /^wa-[a-f0-9]{48}$/);
  assert.equal(second.kind === 'processed' && second.duplicates.length, 1);
});

test('delivery receipts and message types without text are ignored, not treated as customer requests', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({
      messages: [{}, { id: 'wamid.AUDIO0001', type: 'audio' }],
      statuses: [{ id: 'wamid.FIXTURE0001', status: 'delivered' }],
    }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 1);
  const reasons = outcome.ignored.map((event) => event.reason);
  assert.ok(reasons.includes('status_update'));
  assert.ok(reasons.includes('unsupported_message_type'));
  assert.equal(harness.deliveries.records.length, 1);
});

test('a callback for a business number no company owns is rejected', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(buildCallback({ phoneNumberId: '999999999999999' }));

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  assert.equal(outcome.rejected.length, 1);
  assert.equal(outcome.rejected[0].reason, 'unknown_number');
  assert.equal(harness.deliveries.records.length, 0);
});

test('a body that is not JSON is rejected without writing', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(buildCallback(), { rawBody: '{not json' });
  assert.equal(outcome.kind === 'callback_rejected' && outcome.reason, 'invalid_payload');
  assert.equal(harness.deliveries.records.length, 0);
});

test('the payload timestamp is used, and the callback arrival time when it is absent', async () => {
  const harness = createInboundHarness();
  const withoutTimestamp = await harness.accept(
    buildCallback({ messages: [{ id: 'wamid.NOTIMESTAMP01', epochSeconds: '' }] }),
  );
  assert.equal(withoutTimestamp.kind, 'processed');
  if (withoutTimestamp.kind !== 'processed') return;
  assert.equal(withoutTimestamp.accepted[0].message.delivery.receivedAt, CALLBACK_RECEIVED_AT);
});

test('a case is linked only when the continuity port cites a completed verification', async () => {
  const continuity = createContinuitySpy(() => ({
    kind: 'linked',
    caseId: CASE_ID,
    senderActorId: ACTOR_ID,
    verificationId: VERIFICATION_ID,
  }));
  const harness = createInboundHarness({ continuity });
  const outcome = await harness.accept(buildCallback({ messages: [{ text: 'Thanks, the new time works.' }] }));

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  const accepted = outcome.accepted[0];
  assert.equal(accepted.continuity.kind, 'linked');
  assert.equal(accepted.message.caseId, CASE_ID);
  assert.equal(accepted.message.senderActorId, ACTOR_ID);
  assert.equal(accepted.requiresVerification, false);
  assert.equal(continuity.requests[0].channelAddress.address, CUSTOMER_ADDRESS.address);
});

test('a link without a usable verification is withheld and the identity flow is required', async () => {
  const continuity = createContinuitySpy(() => ({
    kind: 'linked',
    caseId: CASE_ID,
    senderActorId: ACTOR_ID,
    verificationId: 'not-a-uuid',
  }));
  const harness = createInboundHarness({ continuity });
  const outcome = await harness.accept(buildCallback());

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  const accepted = outcome.accepted[0];
  assert.equal(accepted.message.caseId, undefined);
  assert.equal(accepted.message.senderActorId, undefined);
  assert.equal(accepted.requiresVerification, true);
  assert.equal(accepted.continuity.kind === 'verification_required' && accepted.continuity.reason, 'unverified');
});

test('an unavailable continuity service fails closed and links no case', async () => {
  const continuity = createContinuitySpy(() => {
    throw new Error('identity service unavailable');
  });
  const harness = createInboundHarness({ continuity });
  const outcome = await harness.accept(buildCallback());

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  const accepted = outcome.accepted[0];
  assert.equal(accepted.message.caseId, undefined);
  assert.equal(accepted.continuityFailed, true);
  assert.equal(accepted.requiresVerification, false);
  assert.equal(accepted.continuity.kind, 'new_request');
});

test('the subscription handshake is answered from the adapter, not the case pipeline', () => {
  const harness = createInboundHarness();
  const request = callbackRequest(
    {},
    {
      method: 'GET',
      rawBody: '',
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'fixture-verify-token', 'hub.challenge': '42' },
    },
  );
  const result = harness.service.handshake(request);
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.challenge, '42');
});

test('a message with no usable text or sender is reported rather than interpreted', async () => {
  const harness = createInboundHarness();
  const outcome = await harness.accept(
    buildCallback({
      messages: [
        { id: 'wamid.EMPTY00001', text: '   ' },
        { id: 'wamid.BADSENDER1', from: '' },
      ],
    }),
  );

  assert.equal(outcome.kind, 'processed');
  if (outcome.kind !== 'processed') return;
  assert.equal(outcome.accepted.length, 0);
  const reasons = outcome.rejected.map((entry) => entry.reason);
  assert.ok(reasons.includes('empty_text'));
  assert.ok(reasons.includes('invalid_sender'));
  assert.equal(harness.deliveries.records.length, 0);
});
