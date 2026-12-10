import assert from 'node:assert/strict';
import test from 'node:test';

import { deterministicGuardId } from '@teekirol/guardrails';
import { findVerificationSecrets, inboundMessageSchema } from '@teekirol/shared-types';
import type { Consent } from '@teekirol/shared-types';

import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  fixtureChannel,
  loadVoiceTranscriptFixture,
  numberWithRevokedCredential,
  segment,
  signedCallback,
  transcriptEvent,
} from './support/harness.js';
import { fixtureProvisionedNumber } from '../fixtures.js';

/**
 * Inbound callbacks through the fixture transport.
 *
 * The first test reproduces the checked-in contract example byte for byte, so the
 * channel cannot drift from what A published.
 */

test('normalises a fixture call into the shared voice contract', async () => {
  const fixture = loadVoiceTranscriptFixture();
  const channel = fixtureChannel({
    ids: () => fixture.messageId,
    clock: () => fixture.delivery.receivedAt,
  });

  const callback = await channel.transport.callback({
    ...transcriptEvent({
      eventId: fixture.delivery.deliveryId,
      sequence: 1,
      occurredAt: fixture.delivery.receivedAt,
      fromNumber: fixture.from.address,
      segments: [segment(fixture.text)],
      companyId: fixture.companyId,
    }),
    consent: {
      status: 'granted',
      capturedAt: fixture.consent?.capturedAt,
      consentId: fixture.consent?.consentId,
    } as Consent,
  });

  const outcome = await channel.adapter.acceptCallback(callback);
  assert.equal(outcome.kind, 'message_accepted');
  if (outcome.kind !== 'message_accepted') return;

  // The message identity is derived from the authenticated scope and the provider event rather
  // than generated per attempt, so a resumed callback names the same turn. Everything else is the
  // published example byte for byte.
  const number = fixtureProvisionedNumber();
  assert.equal(
    outcome.inbound.messageId,
    deterministicGuardId('voice-inbound-message', [
      fixture.companyId,
      number.numberId,
      fixture.delivery.deliveryId,
    ]),
  );
  assert.deepEqual(
    { ...outcome.inbound, messageId: fixture.messageId },
    fixture,
    'the normalised message must equal the published fixture',
  );
  assert.equal(inboundMessageSchema.safeParse(outcome.inbound).success, true);
  assert.deepEqual(findVerificationSecrets(outcome.inbound), [], 'no verification secret may be recorded');
  assert.equal(outcome.session.state, 'active');
  assert.equal(outcome.session.callerNumber, FIXTURE_CALLER);
  assert.equal(outcome.session.caseId, null, 'a phone number must not attach a case');
  assert.equal(channel.deliveries.acceptedDeliveries, 1);
});

test('acknowledges a repeated delivery once and never re-processes it', async () => {
  const channel = fixtureChannel();
  const callback = await channel.transport.callback(transcriptEvent());

  const first = await channel.adapter.acceptCallback(callback);
  const second = await channel.adapter.acceptCallback(callback);

  assert.equal(first.kind, 'message_accepted');
  assert.equal(second.kind, 'duplicate');
  if (second.kind !== 'duplicate') return;
  assert.equal(second.firstReceivedAt, callback.receivedAt);
  assert.equal(channel.deliveries.acceptedDeliveries, 1);
  assert.equal(channel.sessions.sessionCount, 1);

  const session = await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 1, 'the transcript must be recorded exactly once');
});

test('rejects unsigned callbacks and writes nothing', async () => {
  const channel = fixtureChannel();
  const unsigned = await signedCallback(transcriptEvent(), {
    omitSignature: true,
    omitKeyId: true,
    omitTimestamp: true,
  });

  const outcome = await channel.adapter.acceptCallback(unsigned);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'missing_signature_headers');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  assert.equal(channel.sessions.sessionCount, 0);
});

test('rejects a callback signed with another secret', async () => {
  const channel = fixtureChannel();
  const forged = await signedCallback(transcriptEvent(), { secret: 'not-the-provisioned-secret' });

  const outcome = await channel.adapter.acceptCallback(forged);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'signature_mismatch');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  assert.equal(channel.sessions.sessionCount, 0);
});

test('rejects a body that was changed after it was signed', async () => {
  const channel = fixtureChannel();
  const callback = await channel.transport.callback(transcriptEvent());
  const tampered = { ...callback, rawBody: callback.rawBody.replace('Friday', 'Saturday') };

  const outcome = await channel.adapter.acceptCallback(tampered);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'signature_mismatch');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
});

test('rejects a signature header that is not a v1 digest', async () => {
  const channel = fixtureChannel();
  const callback = await channel.transport.callback(transcriptEvent());
  const malformed = {
    ...callback,
    headers: { ...callback.headers, 'x-voice-signature': 'v2=not-a-digest' },
  };

  const outcome = await channel.adapter.acceptCallback(malformed);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'malformed_signature');
});

test('rejects a replayed callback outside the freshness window', async () => {
  const channel = fixtureChannel();
  const stale = await signedCallback(transcriptEvent(), {
    timestamp: Math.floor(Date.parse('2026-03-04T02:15:00.000Z') / 1000) - 900,
  });

  const outcome = await channel.adapter.acceptCallback(stale);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'stale_timestamp');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
});

test('rejects a callback for a number that is not provisioned here', async () => {
  const channel = fixtureChannel();
  const unknownNumber = await signedCallback(transcriptEvent({ toNumber: '+61255509999' }));

  const outcome = await channel.adapter.acceptCallback(unknownNumber);
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;
  assert.equal(outcome.reason, 'unknown_number');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
});

test('rejects an unknown key id, a revoked credential and a foreign company', async () => {
  const unknownKey = fixtureChannel();
  const unknownKeyOutcome = await unknownKey.adapter.acceptCallback(
    await signedCallback(transcriptEvent(), { keyId: 'au-voice-key-retired' }),
  );
  assert.equal(unknownKeyOutcome.kind, 'rejected');
  if (unknownKeyOutcome.kind === 'rejected') assert.equal(unknownKeyOutcome.reason, 'unknown_credential');

  const revoked = fixtureChannel({ numbers: [numberWithRevokedCredential()] });
  const revokedOutcome = await revoked.adapter.acceptCallback(await signedCallback(transcriptEvent()));
  assert.equal(revokedOutcome.kind, 'rejected');
  if (revokedOutcome.kind === 'rejected') assert.equal(revokedOutcome.reason, 'credential_inactive');

  const foreign = fixtureChannel();
  const foreignOutcome = await foreign.adapter.acceptCallback(
    await signedCallback(transcriptEvent({ companyId: '11111111-1111-4111-8111-111111111111' })),
  );
  assert.equal(foreignOutcome.kind, 'rejected');
  if (foreignOutcome.kind === 'rejected') assert.equal(foreignOutcome.reason, 'company_mismatch');

  for (const channel of [unknownKey, revoked, foreign]) {
    assert.equal(channel.deliveries.acceptedDeliveries, 0);
    assert.equal(channel.sessions.sessionCount, 0);
  }
});

test('rejects an authenticated event whose caller number is not E.164', async () => {
  const channel = fixtureChannel();
  const callback = await signedCallback(transcriptEvent({ fromNumber: '+61 412 345 678' }));

  const outcome = await channel.adapter.acceptCallback(callback);
  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'invalid_call_reference');
  assert.equal(channel.sessions.sessionCount, 0);
});

test('refuses an unparsable provider body without touching the directory', async () => {
  const channel = fixtureChannel();
  const outcome = await channel.adapter.acceptCallback({
    rawBody: 'this is not json',
    headers: { 'x-voice-signature': `v1=${'a'.repeat(64)}`, 'x-voice-key-id': 'k', 'x-voice-timestamp': '1' },
    receivedAt: '2026-03-04T02:15:00.000Z',
  });

  assert.equal(outcome.kind, 'invalid_event');
  if (outcome.kind !== 'invalid_event') return;
  assert.equal(outcome.reason, 'unparsable_payload');
  assert.equal(channel.sessions.sessionCount, 0);
});

test('accepts two distinct events on one call and records both deliveries', async () => {
  const channel = fixtureChannel();
  const first = await channel.transport.callback(
    transcriptEvent({ eventId: 'voice-event-0101', sequence: 2 }),
  );
  const second = await channel.transport.callback(
    transcriptEvent({ eventId: 'voice-event-0102', sequence: 3 }),
  );

  assert.equal((await channel.adapter.acceptCallback(first)).kind, 'message_accepted');
  assert.equal((await channel.adapter.acceptCallback(second)).kind, 'message_accepted');
  assert.equal(channel.deliveries.acceptedDeliveries, 2);
  const session = await channel.adapter.getCallSession(FIXTURE_COMPANY_ID, 'voice-call-fixture01');
  assert.equal(session?.transcript.length, 2);
});
