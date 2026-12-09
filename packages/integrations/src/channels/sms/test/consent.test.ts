import assert from 'node:assert/strict';
import test from 'node:test';

import { consentFromKeyword, evaluateSmsConsent, interpretSmsConsentKeyword } from '../consent.js';

const CONVERSATION = '+61412345678';
const ELSEWHERE = '+61400000000';
const CAPTURED_AT = '2026-03-04T02:20:00.000Z';
const CONSENT_ID = '33333333-0000-4000-8000-000000000001';

test('replying on the number that wrote to us needs no new consent', () => {
  const decision = evaluateSmsConsent({
    purpose: 'transactional_reply',
    recipient: CONVERSATION,
    conversationAddress: CONVERSATION,
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.basis, 'customer_initiated');
});

test('a plain reply to a different number is refused', () => {
  const decision = evaluateSmsConsent({
    purpose: 'transactional_reply',
    recipient: ELSEWHERE,
    conversationAddress: CONVERSATION,
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'recipient_outside_conversation');
});

test('sending a confirmation, switching channel or marketing needs captured consent', () => {
  for (const purpose of ['sms_confirmation', 'channel_switch', 'marketing'] as const) {
    const without = evaluateSmsConsent({ purpose, recipient: CONVERSATION, conversationAddress: CONVERSATION });
    assert.equal(without.allowed, false, `${purpose} must not be assumed`);
    assert.equal(without.reason, 'consent_required');

    const partial = evaluateSmsConsent({
      purpose,
      consent: { status: 'granted' },
      recipient: CONVERSATION,
      conversationAddress: CONVERSATION,
    });
    assert.equal(partial.allowed, false, `${purpose} needs a capture time and id, not just a flag`);

    const recorded = evaluateSmsConsent({
      purpose,
      consent: { status: 'granted', capturedAt: CAPTURED_AT, consentId: CONSENT_ID },
      recipient: CONVERSATION,
      conversationAddress: CONVERSATION,
    });
    assert.equal(recorded.allowed, true, `${purpose} is allowed with recorded consent`);
    assert.equal(recorded.basis, 'recorded_consent');
    assert.equal(recorded.consentId, CONSENT_ID);
  }
});

test('a withheld consent stops every purpose, including a plain reply', () => {
  const reply = evaluateSmsConsent({
    purpose: 'transactional_reply',
    inboundConsent: { status: 'withheld', capturedAt: CAPTURED_AT },
    recipient: CONVERSATION,
    conversationAddress: CONVERSATION,
  });
  assert.equal(reply.allowed, false);
  assert.equal(reply.reason, 'consent_withheld');

  const confirmation = evaluateSmsConsent({
    purpose: 'sms_confirmation',
    consent: { status: 'granted', capturedAt: CAPTURED_AT, consentId: CONSENT_ID },
    inboundConsent: { status: 'withheld', capturedAt: CAPTURED_AT },
    recipient: CONVERSATION,
    conversationAddress: CONVERSATION,
  });
  assert.equal(confirmation.allowed, false);
  assert.equal(confirmation.reason, 'consent_withheld');
});

test('carrier consent keywords are recognised, case and spacing included', () => {
  assert.equal(interpretSmsConsentKeyword('STOP'), 'opt_out');
  assert.equal(interpretSmsConsentKeyword('  unsubscribe '), 'opt_out');
  assert.equal(interpretSmsConsentKeyword('Opt Out'), 'opt_out');
  assert.equal(interpretSmsConsentKeyword('start'), 'opt_in');
  assert.equal(interpretSmsConsentKeyword('unstop'), 'opt_in');
  assert.equal(interpretSmsConsentKeyword('help'), 'help');
  assert.equal(interpretSmsConsentKeyword('stop the booking'), 'none');
  assert.equal(interpretSmsConsentKeyword('yes'), 'none', 'a plain answer is not an opt-in');
});

test('a keyword becomes a consent document with the time it was captured', () => {
  assert.deepEqual(consentFromKeyword('opt_out', CAPTURED_AT), { status: 'withheld', capturedAt: CAPTURED_AT });
  assert.deepEqual(consentFromKeyword('opt_in', CAPTURED_AT), { status: 'granted', capturedAt: CAPTURED_AT });
  assert.deepEqual(consentFromKeyword('none', CAPTURED_AT), { status: 'not_requested' });
});
