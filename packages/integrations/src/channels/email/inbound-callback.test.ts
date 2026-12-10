import assert from 'node:assert/strict';
import test from 'node:test';

import type { EmailInboundResult } from './ports.js';
import {
  FIXTURE_COMPANY_ID,
  FIXTURE_INBOUND_BOOKING_CHANGE,
  FIXTURE_INBOUND_REPLY,
  FIXTURE_MAILBOX,
  FIXTURE_NOW,
  FIXTURE_OTHER_COMPANY_ID,
  FIXTURE_OTHER_MAILBOX,
  createFixtureAdapter,
} from './fixtures.js';

/**
 * Inbound email: an authenticated provider callback becomes one shared `InboundMessage`.
 *
 * The provider is a fixture. Every rejection below is a callback the adapter must refuse
 * before any case, message or reply is written.
 */

function accepted(result: EmailInboundResult): Extract<EmailInboundResult, { kind: 'accepted' }> {
  if (result.kind !== 'accepted') assert.fail(`expected an accepted callback, got ${result.kind}`);
  return result;
}

function rejected(result: EmailInboundResult): Exclude<EmailInboundResult, { kind: 'accepted' }> {
  if (result.kind === 'accepted') assert.fail('expected the callback to be refused');
  return result;
}

test('an authenticated callback becomes a normalised inbound email message', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  const result = accepted(await bundle.adapter.receive(callback));

  assert.equal(result.message.contractVersion, '1.0');
  assert.equal(result.message.companyId, FIXTURE_COMPANY_ID);
  assert.equal(result.message.delivery.channel, 'email');
  assert.equal(result.message.delivery.authenticated, true);
  assert.equal(result.message.delivery.provider, 'fixture-email');
  assert.equal(result.message.delivery.deliveryId.length >= 6, true);
  assert.equal(result.message.delivery.receivedAt, FIXTURE_INBOUND_BOOKING_CHANGE.receivedAt);
  assert.equal(result.message.from.channel, 'email');
  assert.equal(result.message.from.address, 'priya@example.test');
  assert.equal(result.message.contentType, 'text');
  assert.equal(result.message.text, FIXTURE_INBOUND_BOOKING_CHANGE.text);
  assert.deepEqual(result.message.consent, { status: 'not_requested' });
  assert.equal(result.mailboxId, FIXTURE_MAILBOX.mailboxId);
  assert.equal(result.truncated, false);
  assert.match(result.message.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // A channel never attaches itself to a case: identity decides that, not an email address.
  assert.equal(result.message.caseId, undefined);
  assert.equal(result.message.senderActorId, undefined);
});

test('a reply reports the thread it answers without linking a case', async () => {
  const bundle = createFixtureAdapter({ now: () => FIXTURE_INBOUND_REPLY.receivedAt });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_REPLY);

  const result = accepted(await bundle.adapter.receive(callback));

  assert.equal(result.threading.inReplyTo, '<out-0001@fixture.email.test>');
  assert.deepEqual(result.threading.references, ['<out-0001@fixture.email.test>']);
  assert.equal(result.threading.rejectedCount, 0);
  assert.equal(result.message.caseId, undefined);
});

test('a callback without a signature header is not authenticated', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    omitSignature: true,
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'unauthenticated');
  if (result.kind !== 'unauthenticated') return;
  assert.equal(result.code, 'signature_missing');
  assert.equal(bundle.deliveryRepository.size, 0);
});

test('a callback signed with the wrong secret is refused', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  const tampered = {
    ...callback,
    headers: { ...callback.headers, 'x-teekirol-signature': `sha256=${'a'.repeat(64)}` },
  };

  const result = rejected(await bundle.adapter.receive(tampered));

  assert.equal(result.kind, 'unauthenticated');
  if (result.kind !== 'unauthenticated') return;
  assert.equal(result.code, 'signature_mismatch');
});

test('a replayed callback outside the replay window is refused', async () => {
  const bundle = createFixtureAdapter();
  const stale = Math.floor(Date.parse(FIXTURE_NOW) / 1000) - 3600;
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    signedAtSeconds: stale,
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'unauthenticated');
  if (result.kind !== 'unauthenticated') return;
  assert.equal(result.code, 'timestamp_stale');
});

test('a callback with no timestamp header is refused before the signature is computed', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    omitTimestamp: true,
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'unauthenticated');
  if (result.kind !== 'unauthenticated') return;
  assert.equal(result.code, 'timestamp_missing');
});

test('a signed callback with a body that is not JSON is invalid, not unauthenticated', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    rawBodyOverride: '{"provider": "fixture-email",',
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'malformed_body');
});

test('a signed callback that omits a required field is invalid', async () => {
  const bundle = createFixtureAdapter();
  const { sender: _sender, ...withoutSender } = FIXTURE_INBOUND_BOOKING_CHANGE;
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    rawBodyOverride: JSON.stringify(withoutSender),
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'missing_field');
  assert.match(result.detail, /sender/);
});

test('a callback for an address that is not a company mailbox is refused', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    recipient: 'hello@not-configured.example.test',
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'unknown_mailbox');
});

test('a callback whose sender is not an email address is refused', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    sender: 'priya at example',
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'address_not_email');
});

test('a callback that claims another provider is refused', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    provider: 'some-other-provider',
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'provider_mismatch');
});

test('a callback whose message id would inject a header is refused', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<a@b>\r\nBcc: attacker@example.test',
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'unsafe_header');
});

test('an oversized callback is refused before authentication', async () => {
  const bundle = createFixtureAdapter({ maxBodyBytes: 64 });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'invalid');
  if (result.kind !== 'invalid') return;
  assert.equal(result.code, 'oversized_body');
});

test('a body over the platform ceiling is refused before truncation and before the ledger', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: 'x'.repeat(9000),
  });

  const result = rejected(await bundle.adapter.receive(callback));

  assert.equal(result.kind, 'guard_refused');
  if (result.kind !== 'guard_refused') return;
  assert.equal(result.code, 'body_too_large');
  // Nothing was admitted: no delivery claim, no checkpoint, one block decision.
  assert.equal(bundle.deliveryRepository.size, 0);
  assert.equal(bundle.guard.checkpoints().length, 0);
  assert.equal(bundle.guard.decisions().length, 1);
  assert.equal(bundle.guard.decisions()[0]?.outcome, 'block');
});

test('a body exactly at the platform ceiling is admitted without truncation', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    text: 'x'.repeat(8000),
  });

  const result = accepted(await bundle.adapter.receive(callback));

  assert.equal(result.truncated, false);
  assert.equal(result.message.text.length, 8000);
});

test('the receiving mailbox decides the company, so a second company stays separate', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    providerMessageId: '<CAF1a2b3c4d5e6f9@mail.example.test>',
    recipient: FIXTURE_OTHER_MAILBOX.address,
  });

  const result = accepted(await bundle.adapter.receive(callback));

  assert.equal(result.message.companyId, FIXTURE_OTHER_COMPANY_ID);
  assert.equal(result.mailboxId, FIXTURE_OTHER_MAILBOX.mailboxId);
});
