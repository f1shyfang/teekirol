import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateChannelConsent } from '../consent.js';
import { DEFAULT_REPLY_WINDOW_HOURS, evaluateReplyWindow } from '../outbound.js';
import { CUSTOMER_ADDRESS, CALLBACK_RECEIVED_AT } from './support/harness.js';

test('replying in the same conversation needs no separate consent', () => {
  const decision = evaluateChannelConsent({ originating: CUSTOMER_ADDRESS, target: CUSTOMER_ADDRESS });
  assert.deepEqual(decision, { allowed: true, basis: 'same_conversation' });
});

test('another address or channel needs explicit consent with evidence', () => {
  const otherAddress = { channel: 'whatsapp' as const, address: '+61400000000' };
  const smsTarget = { channel: 'sms' as const, address: CUSTOMER_ADDRESS.address };

  const notAsked = evaluateChannelConsent({ originating: CUSTOMER_ADDRESS, target: otherAddress });
  assert.equal(notAsked.allowed === false && notAsked.reason, 'consent_not_requested');

  const withheld = evaluateChannelConsent({
    originating: CUSTOMER_ADDRESS,
    target: smsTarget,
    consent: { status: 'withheld' },
  });
  assert.equal(withheld.allowed === false && withheld.reason, 'consent_withheld');

  const unevidenced = evaluateChannelConsent({
    originating: CUSTOMER_ADDRESS,
    target: smsTarget,
    consent: { status: 'granted' },
  });
  assert.equal(unevidenced.allowed === false && unevidenced.reason, 'consent_evidence_missing');

  const granted = evaluateChannelConsent({
    originating: CUSTOMER_ADDRESS,
    target: smsTarget,
    consent: {
      status: 'granted',
      consentId: '33333333-0000-4000-8000-000000000001',
      capturedAt: '2026-03-04T02:17:00.000Z',
    },
  });
  assert.deepEqual(granted, { allowed: true, basis: 'granted_consent' });
});

test('the reply window allows free-form text inside the customer service window only', () => {
  const withinWindow = evaluateReplyWindow({
    now: CALLBACK_RECEIVED_AT,
    lastInboundAt: '2026-03-03T02:21:00.000Z',
    contentKind: 'text',
  });
  assert.deepEqual(withinWindow, { allowed: true });

  const afterWindow = evaluateReplyWindow({
    now: CALLBACK_RECEIVED_AT,
    lastInboundAt: '2026-03-03T02:20:59.000Z',
    contentKind: 'readback',
  });
  assert.equal(afterWindow.allowed, false);
  assert.match(
    afterWindow.allowed === false ? afterWindow.detail : '',
    new RegExp(String(DEFAULT_REPLY_WINDOW_HOURS)),
  );

  const noInbound = evaluateReplyWindow({ now: CALLBACK_RECEIVED_AT, contentKind: 'text' });
  assert.equal(noInbound.allowed === false && noInbound.reason, 'template_required');
});

test('a template reply is allowed outside the window, but must name the template', () => {
  const approved = evaluateReplyWindow({
    now: CALLBACK_RECEIVED_AT,
    lastInboundAt: '2026-02-01T00:00:00.000Z',
    contentKind: 'template',
    templateId: 'booking_update_v1',
  });
  assert.deepEqual(approved, { allowed: true });

  const unnamed = evaluateReplyWindow({
    now: CALLBACK_RECEIVED_AT,
    contentKind: 'template',
  });
  assert.equal(unnamed.allowed === false && unnamed.reason, 'template_id_missing');
});
