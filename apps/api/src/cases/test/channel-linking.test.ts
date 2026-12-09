import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BOOKING,
  CASE_ID,
  CHAT_SESSION,
  COMPANY,
  EXPIRES,
  OTHER_BOOKING,
  OTHER_COMPANY,
  OTHER_SUBJECT,
  REGISTERED_VOICE,
  SECOND_CASE_ID,
  SHARED_VOICE,
  SUBJECT,
} from './support/documents.js';
import { createHarness, type Harness } from './support/harness.js';

function resume(harness: Harness, overrides: Record<string, unknown> = {}) {
  return harness.service.resumeCase({
    companyId: COMPANY,
    caseId: CASE_ID,
    resourceType: 'booking',
    resourceId: BOOKING,
    action: 'booking.update',
    presentedAddress: CHAT_SESSION,
    ...overrides,
  });
}

test('the verified conversation resumes the case at its last confirmed step', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION);

  const outcome = await resume(harness, { verificationId });
  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.subjectActorId, SUBJECT);
  assert.equal(outcome.caseState.caseId, CASE_ID);
  assert.equal(outcome.verification.status, 'succeeded');
  assert.equal(outcome.channelLink.kind, 'already_linked');
});

test('a second channel continues a confirmed step after verifying there, without regressing it', async () => {
  const harness = createHarness();

  const blocked = await resume(harness);
  assert.equal(blocked.kind, 'verification_required');

  const { verificationId } = await harness.verifyBooking(CHAT_SESSION, { caseId: SECOND_CASE_ID });

  const serviceCase = harness.cases.get(COMPANY, SECOND_CASE_ID);
  assert.equal(serviceCase?.lastConfirmedStep.step, 'outcome_confirmed');
  assert.equal(serviceCase?.linkedChannels.length, 1);
  assert.equal(serviceCase?.linkedChannels[0]?.verificationId, verificationId);

  const resumed = await resume(harness, { caseId: SECOND_CASE_ID, verificationId });
  assert.equal(resumed.kind, 'resumed');
  if (resumed.kind !== 'resumed') return;
  assert.equal(resumed.caseState.lastConfirmedStep.step, 'outcome_confirmed');
  assert.equal(resumed.caseState.pendingActions.length, 1);
  assert.equal(resumed.caseState.pendingActions[0]?.requiresReconciliation, true);
  assert.equal(resumed.channelLink.kind, 'already_linked');
});

test('a shared phone cannot link to the case or resume it', async () => {
  const harness = createHarness();
  harness.resources.setContact(COMPANY, SHARED_VOICE, [SUBJECT, OTHER_SUBJECT]);

  const started = await harness.startBookingVerification(SHARED_VOICE);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;
  harness.provider.expect(started.verification.verificationId, '482913');
  const submitted = await harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId: started.verification.verificationId,
    response: '482913',
    presentedAddress: SHARED_VOICE,
    correlationId: 'correlation-shared',
  });
  assert.equal(submitted.kind, 'verified');
  if (submitted.kind !== 'verified') return;
  assert.equal(submitted.channelLink.kind, 'withheld');
  if (submitted.channelLink.kind !== 'withheld') return;
  assert.equal(submitted.channelLink.reason, 'shared_contact');
  assert.equal(harness.cases.get(COMPANY, CASE_ID)?.linkedChannels.length, 0);

  const denied = await resume(harness, {
    verificationId: started.verification.verificationId,
    presentedAddress: SHARED_VOICE,
  });
  assert.equal(denied.kind, 'denied');
  if (denied.kind !== 'denied') return;
  assert.equal(denied.reason, 'shared_contact');
});

test('contact details alone return no case contents', async () => {
  const harness = createHarness();
  const outcome = await resume(harness);
  assert.equal(outcome.kind, 'verification_required');
  if (outcome.kind !== 'verification_required') return;
  assert.equal(outcome.caseId, CASE_ID);

  const serialised = JSON.stringify(outcome);
  assert.ok(!serialised.includes('BK-88213'));
  assert.ok(!serialised.includes('pendingActions'));
  assert.ok(!serialised.includes('participants'));
  assert.ok(!serialised.includes(SUBJECT));
});

test('a verification issued for another case cannot resume this one', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION, { caseId: SECOND_CASE_ID });
  const outcome = await resume(harness, { verificationId });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'case_mismatch');
});

test('a verification for a sibling booking cannot resume it', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION);
  const outcome = await resume(harness, { resourceId: OTHER_BOOKING, verificationId });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'resource_mismatch');
});

test('a case from another company is not found', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION);
  const outcome = await resume(harness, { companyId: OTHER_COMPANY, verificationId });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'case_not_found');
});

test('an expired verification cannot resume a case', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION);
  harness.clock.advanceTo(EXPIRES);
  const outcome = await resume(harness, { verificationId });
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
});

test('a verification cannot be used from a conversation that did not establish it', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking(CHAT_SESSION);
  const outcome = await resume(harness, { verificationId, presentedAddress: REGISTERED_VOICE });
  assert.equal(outcome.kind, 'verification_required');
});
