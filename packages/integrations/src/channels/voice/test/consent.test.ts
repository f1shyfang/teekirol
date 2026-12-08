import assert from 'node:assert/strict';
import test from 'node:test';

import { VoiceConsentError } from '../types.js';
import {
  FIXTURE_CALLER,
  FIXTURE_COMPANY_ID,
  answeredEvent,
  disconnectedEvent,
  fixtureChannel,
  transcriptEvent,
} from './support/harness.js';

/**
 * Explicit SMS consent.
 *
 * Calling a company is not consent to be texted. These tests pin the rule that an SMS
 * confirmation needs a grant captured with its evidence and the destination the
 * customer agreed to — including the case where the call drops after the customer said
 * yes, because the record carries the consent.
 */

async function channelWithAnsweredCall() {
  const channel = fixtureChannel();
  const answered = await channel.adapter.acceptCallback(await channel.transport.callback(answeredEvent()));
  assert.equal(answered.kind, 'lifecycle_recorded');
  return channel;
}

test('sends an SMS confirmation only after explicit consent was captured', async () => {
  const channel = await channelWithAnsweredCall();

  const beforeConsent = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
  });
  assert.equal(beforeConsent.allowed, false);
  if (beforeConsent.allowed) return;
  assert.equal(beforeConsent.reason, 'consent_not_requested');

  const captured = await channel.adapter.captureSmsConsent({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    status: 'granted',
    consentId: '33333333-0000-4000-8000-000000000001',
    capturedAt: '2026-03-04T02:17:00.000Z',
    evidence: 'explicit_verbal_confirmation',
    to: FIXTURE_CALLER,
  });
  assert.equal(captured.kind, 'applied');

  const allowed = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
  });
  assert.equal(allowed.allowed, true);
  if (!allowed.allowed) return;
  assert.equal(allowed.to, FIXTURE_CALLER);
  assert.equal(allowed.consentId, '33333333-0000-4000-8000-000000000001');
});

test('a grant without explicit evidence or without a destination is refused', async () => {
  const channel = await channelWithAnsweredCall();

  await assert.rejects(
    channel.adapter.captureSmsConsent({
      companyId: FIXTURE_COMPANY_ID,
      callId: 'voice-call-fixture01',
      status: 'granted',
      consentId: '33333333-0000-4000-8000-000000000002',
      capturedAt: '2026-03-04T02:17:00.000Z',
      evidence: 'not_asked',
      to: FIXTURE_CALLER,
    }),
    (error: unknown) =>
      error instanceof VoiceConsentError && error.reason === 'granted_without_explicit_evidence',
  );

  await assert.rejects(
    channel.adapter.captureSmsConsent({
      companyId: FIXTURE_COMPANY_ID,
      callId: 'voice-call-fixture01',
      status: 'granted',
      consentId: '33333333-0000-4000-8000-000000000003',
      capturedAt: '2026-03-04T02:17:00.000Z',
      evidence: 'explicit_verbal_confirmation',
    }),
    (error: unknown) =>
      error instanceof VoiceConsentError && error.reason === 'granted_without_destination',
  );

  const allowed = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
  });
  assert.equal(allowed.allowed, false);
});

test('a declined SMS request is recorded and never overridden by the provider', async () => {
  const channel = await channelWithAnsweredCall();

  await channel.adapter.captureSmsConsent({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    status: 'withheld',
    consentId: '33333333-0000-4000-8000-000000000004',
    capturedAt: '2026-03-04T02:17:00.000Z',
    evidence: 'customer_declined',
  });

  // The provider reports a granted consent on the next transcript; it is informational.
  const outcome = await channel.adapter.acceptCallback(
    await channel.transport.callback({
      ...transcriptEvent({ sequence: 2 }),
      consent: {
        status: 'granted',
        capturedAt: '2026-03-04T02:18:00.000Z',
        consentId: '33333333-0000-4000-8000-000000000005',
      },
    }),
  );
  assert.equal(outcome.kind, 'message_accepted');

  const authorisation = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
  });
  assert.equal(authorisation.allowed, false);
  if (authorisation.allowed) return;
  assert.equal(authorisation.reason, 'consent_withheld');
});

test('consent captured before a dropped call still allows the confirmation afterwards', async () => {
  const channel = await channelWithAnsweredCall();
  await channel.adapter.captureSmsConsent({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    status: 'granted',
    consentId: '33333333-0000-4000-8000-000000000006',
    capturedAt: '2026-03-04T02:17:00.000Z',
    evidence: 'explicit_verbal_confirmation',
    to: FIXTURE_CALLER,
  });

  await channel.adapter.acceptCallback(
    await channel.transport.callback(disconnectedEvent({ sequence: 3, reason: 'network_drop' })),
  );

  const allowed = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
  });
  assert.equal(allowed.allowed, true);
  if (!allowed.allowed) return;
  assert.equal(allowed.to, FIXTURE_CALLER);
});

test('a call that was never recorded cannot authorise an SMS', async () => {
  const channel = fixtureChannel();
  const authorisation = await channel.adapter.authoriseSmsConfirmation({
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-unknown',
  });
  assert.equal(authorisation.allowed, false);
  if (authorisation.allowed) return;
  assert.equal(authorisation.reason, 'no_call_session');
});

test('recording the same consent twice is idempotent', async () => {
  const channel = await channelWithAnsweredCall();
  const capture = {
    companyId: FIXTURE_COMPANY_ID,
    callId: 'voice-call-fixture01',
    status: 'granted' as const,
    consentId: '33333333-0000-4000-8000-000000000007',
    capturedAt: '2026-03-04T02:17:00.000Z',
    evidence: 'explicit_verbal_confirmation' as const,
    to: FIXTURE_CALLER,
  };

  assert.equal((await channel.adapter.captureSmsConsent(capture)).kind, 'applied');
  assert.equal((await channel.adapter.captureSmsConsent(capture)).kind, 'duplicate');
});
