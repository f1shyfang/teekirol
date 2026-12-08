import assert from 'node:assert/strict';
import test from 'node:test';

import { findVerificationSecrets } from '@teekirol/shared-types';

import { describeAttempt, describeRecordForLog, guardSecretFree, redactSecrets } from '../hygiene.js';
import { COMPANY } from './support/documents.js';
import { createHarness } from './support/harness.js';

test('redaction drops secret-bearing keys at any depth', () => {
  const payload = {
    verificationId: 'b',
    otp: '482913',
    nested: { pin: '1234', oneTimeCode: '999111', note: 'kept' },
    list: [{ password: 'hunter2' }, { fullCardNumber: '4111111111111111' }],
  };
  const redacted = redactSecrets(payload);
  assert.deepEqual(findVerificationSecrets(redacted), []);
  assert.ok(!JSON.stringify(redacted).includes('482913'));
  assert.ok(!JSON.stringify(redacted).includes('hunter2'));
  assert.equal((redacted as { nested: { note: string } }).nested.note, 'kept');
});

test('the runtime refuses to return a value carrying a secret', () => {
  assert.throws(() => guardSecretFree({ verificationSecret: 'abc' }, 'result'), TypeError);
  const clean = guardSecretFree({ verificationId: 'b', status: 'succeeded' }, 'result');
  assert.equal(clean.status, 'succeeded');
});

test('an attempt descriptor names the verdict and never the answer', () => {
  const descriptor = describeAttempt({
    verificationId: 'b',
    attemptNumber: 2,
    outcome: 'mismatched',
    at: '2026-03-04T02:15:30.000Z',
  });
  assert.deepEqual(Object.keys(descriptor).sort(), ['at', 'attemptNumber', 'outcome', 'verificationId']);
  assert.deepEqual(findVerificationSecrets(descriptor), []);
});

test('a stored record can be logged without exposing a secret', async () => {
  const harness = createHarness();
  const started = await harness.startBookingVerification();
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') return;

  const record = await harness.verifications.find(COMPANY, started.verification.verificationId);
  assert.ok(record);
  const line = describeRecordForLog(record);
  assert.equal(line.status, 'pending');
  assert.deepEqual(findVerificationSecrets(line), []);
  assert.ok(!JSON.stringify(line).includes('482913'));
});
