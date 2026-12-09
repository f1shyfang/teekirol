import assert from 'node:assert/strict';
import test from 'node:test';

import { findVerificationSecrets } from '@teekirol/shared-types';

import {
  BOOKING,
  CASE_ID,
  CHAT_SESSION,
  COMPANY,
  EXPIRES,
  FIXTURE_RESPONSE,
  REGISTERED_VOICE,
  START,
  SUBJECT,
  bookingCase,
} from './support/documents.js';
import { FakeClock } from './support/fakes.js';
import { createHarness } from './support/harness.js';

test('a challenge is delivered to the registered contact, and the start result carries no secret', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;

  assert.equal(harness.provider.calls[0]?.deliveryAddress?.address, REGISTERED_VOICE.address);
  assert.equal(started.verification.status, 'pending');
  assert.equal(started.verification.attemptsRemaining, 3);
  assert.deepEqual(started.verification.scope, {
    resourceType: 'booking',
    resourceId: BOOKING,
    actions: ['booking.update'],
  });
  assert.deepEqual(findVerificationSecrets(started), []);
  assert.ok(!JSON.stringify(started).includes(FIXTURE_RESPONSE));
});

test('a wrong answer spends one attempt and the right answer verifies the subject', async () => {
  const opened = bookingCase({
    participants: [{
      participantId: '77777777-0000-4000-8000-000000000002',
      role: 'customer',
      channelAddress: CHAT_SESSION,
    }],
    lastConfirmedStep: { stepId: 'case-opened', step: 'request_opened', recordedAt: START },
  });
  const harness = createHarness({ cases: [opened] });
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);
  assert.deepEqual(harness.cases.get(COMPANY, CASE_ID)?.lastConfirmedStep, opened.lastConfirmedStep);

  const wrong = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: 'nope-8c2f1b',
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-wrong',
  });
  assert.equal(wrong.kind, 'incorrect_response');
  if (wrong.kind !== 'incorrect_response') return;
  assert.equal(wrong.attemptsRemaining, 2);
  assert.equal(wrong.verification.status, 'pending');
  assert.deepEqual(harness.cases.get(COMPANY, CASE_ID)?.lastConfirmedStep, opened.lastConfirmedStep);
  assert.ok(!JSON.stringify(wrong).includes('nope-8c2f1b'));

  const right = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-right',
  });
  assert.equal(right.kind, 'verified');
  if (right.kind !== 'verified') return;

  assert.equal(right.actor.actorId, SUBJECT);
  assert.equal(right.actor.identityAssurance, 'challenge_verified');
  assert.equal(right.actor.verificationId, started.verification.verificationId);
  assert.deepEqual(right.actor.authorities, [
    { resourceType: 'booking', resourceId: BOOKING, permissions: ['read', 'write'] },
  ]);
  assert.equal(right.verification.status, 'succeeded');
  assert.deepEqual(harness.cases.get(COMPANY, CASE_ID)?.lastConfirmedStep, {
    stepId: `identity-verified:${started.verification.verificationId}`,
    step: 'identity_verified',
    recordedAt: START,
  });
  assert.equal(right.channelLink.kind, 'linked');
  assert.deepEqual(findVerificationSecrets(right), []);
  assert.ok(!JSON.stringify(right).includes(FIXTURE_RESPONSE));
});

test('the persisted attempt limit locks the verification and stops calling the provider', async () => {
  const harness = createHarness({ attemptLimit: 3 });
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);

  const outcomes = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    outcomes.push(
      await harness.service.submitVerificationResult({
        companyId: COMPANY,
        verificationId: started.verification.verificationId,
        response: `bad-${attempt}`,
        presentedAddress: CHAT_SESSION,
        correlationId: `correlation-bad-${attempt}`,
      }),
    );
  }
  assert.deepEqual(
    outcomes.map((outcome) => outcome.kind),
    ['incorrect_response', 'incorrect_response', 'incorrect_response'],
  );
  const last = outcomes[2];
  assert.equal(last.kind, 'incorrect_response');
  if (last.kind !== 'incorrect_response') return;
  assert.equal(last.attemptsRemaining, 0);
  assert.equal(last.verification.status, 'locked');
  assert.equal(last.verification.failureReason, 'attempts_exhausted');

  const afterLock = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-after-lock',
  });
  assert.equal(afterLock.kind, 'denied');
  if (afterLock.kind !== 'denied') return;
  assert.equal(afterLock.reason, 'attempts_exhausted');
  assert.equal(harness.provider.checksFor(started.verification.verificationId), 3);

  const stored = await harness.verifications.find(COMPANY, started.verification.verificationId);
  assert.equal(stored?.verification.attempts.used, 3);
  assert.ok((stored?.verification.attempts.used ?? 0) <= (stored?.verification.attempts.limit ?? 0));
});

test('two answers arriving together spend one attempt and never verify twice', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);

  const [first, second] = await Promise.all([
    harness.service.submitVerificationResult({
      companyId: COMPANY,
      verificationId: started.verification.verificationId,
      response: FIXTURE_RESPONSE,
      presentedAddress: CHAT_SESSION,
      correlationId: 'correlation-a',
    }),
    harness.service.submitVerificationResult({
      companyId: COMPANY,
      verificationId: started.verification.verificationId,
      response: FIXTURE_RESPONSE,
      presentedAddress: CHAT_SESSION,
      correlationId: 'correlation-b',
    }),
  ]);

  const kinds = [first.kind, second.kind].sort();
  assert.deepEqual(kinds, ['retry', 'verified']);
  const stored = await harness.verifications.find(COMPANY, started.verification.verificationId);
  assert.equal(stored?.verification.attempts.used, 1);
  assert.equal(harness.audit.events.length, 1);
  assert.equal(harness.cases.get(COMPANY, CASE_ID)?.linkedChannels.length, 1);
});

test('an expired verification is refused at the expiry instant and is marked expired', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);

  harness.clock.advanceTo(EXPIRES);
  const outcome = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-expired',
  });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
  assert.equal(outcome.verification?.status, 'expired');
  assert.equal(harness.provider.checksFor(started.verification.verificationId), 0);
});

test('the expiry sweeper marks due verifications once', async () => {
  const harness = createHarness();
  const first = await harness.startBookingVerification(CHAT_SESSION);
  const second = await harness.startBookingVerification(REGISTERED_VOICE);
  assert.equal(first.kind, 'started');
  assert.equal(second.kind, 'started');

  assert.deepEqual(await harness.service.expireDueVerifications(COMPANY, START), { checked: 0, expired: 0 });
  assert.deepEqual(await harness.service.expireDueVerifications(COMPANY, EXPIRES), { checked: 2, expired: 2 });
  assert.deepEqual(await harness.service.expireDueVerifications(COMPANY, EXPIRES), { checked: 0, expired: 0 });
});

test('a provider outage never verifies, and the slot it reserved stays spent', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);
  harness.provider.scriptNext(started.verification.verificationId, 'unavailable');
  harness.provider.scriptNext(started.verification.verificationId, 'timeout');

  const unavailable = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-unavailable',
  });
  assert.equal(unavailable.kind, 'retry');
  if (unavailable.kind !== 'retry') return;
  assert.equal(unavailable.reason, 'provider_unavailable');

  const unknown = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-unknown',
  });
  assert.equal(unknown.kind, 'retry');
  if (unknown.kind !== 'retry') return;
  assert.equal(unknown.reason, 'outcome_unknown');

  // The provider was asked twice, so two slots were reserved before those calls and both stay
  // spent: an outage can never raise the number of answers a challenge will consider.
  const stored = await harness.verifications.find(COMPANY, started.verification.verificationId);
  assert.equal(stored?.verification.status, 'pending');
  assert.equal(stored?.verification.attempts.used, 2);
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, started.verification.verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'unknown'],
    ],
  );

  const recovered = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-recovered',
  });
  assert.equal(recovered.kind, 'verified');
  if (recovered.kind !== 'verified') return;
  assert.equal(recovered.verification.attemptsUsed, 3);
});

test('an answer on another conversation is refused rather than treated as continuity', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(REGISTERED_VOICE);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);

  const outcome = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-cross',
  });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'channel_mismatch');
  assert.equal(harness.provider.checksFor(started.verification.verificationId), 0);
});

test('the audit record and the stored verification carry no response value', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);

  await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: FIXTURE_RESPONSE,
    presentedAddress: CHAT_SESSION,
    correlationId: 'correlation-audit',
  });

  assert.equal(harness.audit.events.length, 1);
  const event = harness.audit.events[0];
  assert.equal(event.kind, 'identity_verified');
  assert.equal(event.actorId, SUBJECT);
  assert.deepEqual(findVerificationSecrets(harness.audit.events), []);
  assert.ok(!JSON.stringify(harness.audit.events).includes(FIXTURE_RESPONSE));

  const stored = await harness.verifications.find(COMPANY, started.verification.verificationId);
  const serialised = JSON.stringify(stored);
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));
  assert.ok(!serialised.includes('response'));
  assert.equal(stored?.verification.secretsRecorded, false);
  assert.equal(stored?.challengeHandle, `fake-handle:${started.verification.verificationId}`);
});

test('the runtime builds with a validated configuration and no environment switch', async () => {
  assert.throws(() => createHarness({ attemptLimit: 0 }), TypeError);
  const clock = new FakeClock(START);
  assert.equal(clock.now(), START);
});
