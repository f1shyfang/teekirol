// @ts-nocheck
// The integrations package has no `@types/node` or test runner wiring yet: assignment J
// owns package manifests and devDependencies. The test body is plain JavaScript, and the
// runtime types for `node:test` arrive with that manifest change, so type checking is
// disabled here rather than duplicating node types. Remove this directive once
// `@types/node` is a devDependency of @teekirol/integrations.
import assert from 'node:assert/strict';
import test from 'node:test';

import { findVerificationSecrets } from '@teekirol/shared-types';

import {
  FIXTURE_CHALLENGES,
  FIXTURE_COMPANY,
  FIXTURE_OTHER_COMPANY,
  FIXTURE_VERIFICATION_BLOCKED,
  FIXTURE_VERIFICATION_SUCCESS,
  createScenarioAdapter,
} from './scenarios.js';
import { createFixtureVerificationAdapter } from './fixture-adapter.js';
import { maskChannelAddress } from './masking.js';

const at = () => '2026-03-04T02:15:00.000Z';

function context(overrides = {}) {
  const verificationId = overrides.verificationId ?? FIXTURE_VERIFICATION_SUCCESS;
  const challenge = FIXTURE_CHALLENGES.find((entry) => entry.verificationId === verificationId);
  return {
    companyId: overrides.companyId ?? FIXTURE_COMPANY,
    caseId: challenge.caseId,
    verificationId,
    correlationId: 'fixture-correlation-1',
  };
}

function startCommand(overrides = {}) {
  const verificationId = overrides.verificationId ?? FIXTURE_VERIFICATION_SUCCESS;
  const challenge = FIXTURE_CHALLENGES.find((entry) => entry.verificationId === verificationId);
  return {
    companyId: challenge.companyId,
    caseId: challenge.caseId,
    verificationId,
    subjectActorId: challenge.subjectActorId,
    workflow: 'update_booking',
    level: 'challenge',
    factor: 'voice_otp',
    scope: {
      resourceType: 'booking',
      resourceId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051',
      actions: ['booking.update'],
    },
    deliveryAddress: challenge.deliveryAddress,
    expiresAt: '2026-03-04T03:15:00.000Z',
  };
}

function checkCommand(overrides = {}) {
  const verificationId = overrides.verificationId ?? FIXTURE_VERIFICATION_SUCCESS;
  const challenge = FIXTURE_CHALLENGES.find((entry) => entry.verificationId === verificationId);
  return {
    companyId: challenge.companyId,
    caseId: challenge.caseId,
    verificationId,
    challengeHandle: `fixture-handle:${verificationId}`,
    response: overrides.response ?? challenge.expectedResponse,
    attemptedAt: at(),
  };
}

test('the adapter announces itself as fixture-only and names no live provider', () => {
  const adapter = createScenarioAdapter(at);
  assert.equal(adapter.adapter, 'fixture');
  assert.equal(adapter.connectorId, 'verification-fixture');
  assert.ok(!JSON.stringify(adapter.connectorId).includes('live'));
});

test('a successful flow starts a challenge and matches the recorded response', async () => {
  const adapter = createScenarioAdapter(at);
  const started = await adapter.startChallenge(startCommand(), context());
  assert.equal(started.status, 'started');
  assert.equal(started.challengeHandle, `fixture-handle:${FIXTURE_VERIFICATION_SUCCESS}`);
  assert.equal(started.deliveryHint, maskChannelAddress(FIXTURE_CHALLENGES[0].deliveryAddress));

  const checked = await adapter.checkChallenge(checkCommand(), context());
  assert.deepEqual(checked, { status: 'matched', observedAt: at() });

  const secret = FIXTURE_CHALLENGES[0].expectedResponse;
  assert.deepEqual(findVerificationSecrets(started), []);
  assert.deepEqual(findVerificationSecrets(checked), []);
  assert.ok(!JSON.stringify(started).includes(secret));
  assert.ok(!JSON.stringify(checked).includes(secret));
});

test('a blocked flow reports a mismatch, never a match', async () => {
  const adapter = createScenarioAdapter(at);
  const started = await adapter.startChallenge(
    startCommand({ verificationId: FIXTURE_VERIFICATION_BLOCKED }),
    context({ verificationId: FIXTURE_VERIFICATION_BLOCKED }),
  );
  assert.equal(started.status, 'started');

  const checked = await adapter.checkChallenge(
    checkCommand({ verificationId: FIXTURE_VERIFICATION_BLOCKED }),
    context({ verificationId: FIXTURE_VERIFICATION_BLOCKED }),
  );
  assert.equal(checked.status, 'mismatched');
});

test('a challenge is delivered to the recorded contact, not the presented address', async () => {
  const adapter = createScenarioAdapter(at);
  const command = startCommand();
  const delivered = await adapter.startChallenge(
    { ...command, deliveryAddress: { channel: 'voice', address: '+61400999888' } },
    context(),
  );
  assert.equal(delivered.status, 'rejected');
  assert.equal(delivered.error.code, 'delivery_failed');
});

test('provider unavailability and timeouts authorise nothing', async () => {
  const timeoutAdapter = createFixtureVerificationAdapter({
    challenges: [{ ...FIXTURE_CHALLENGES[0], forcedOutcome: 'timeout' }],
    now: at,
  });
  const timedOut = await timeoutAdapter.checkChallenge(checkCommand(), context());
  assert.deepEqual(timedOut, { status: 'unknown', reason: 'timeout', observedAt: at() });

  const unavailableAdapter = createFixtureVerificationAdapter({
    challenges: [{ ...FIXTURE_CHALLENGES[0], forcedOutcome: 'unavailable' }],
    now: at,
  });
  const unavailable = await unavailableAdapter.checkChallenge(checkCommand(), context());
  assert.equal(unavailable.status, 'unavailable');
});

test('an unknown verification or another company cannot start a challenge', async () => {
  const adapter = createScenarioAdapter(at);
  const unknownId = 'bbbbbbbb-0000-4000-8000-0000000000ff';
  const unknown = await adapter.startChallenge(
    { ...startCommand(), verificationId: unknownId },
    { ...context(), verificationId: unknownId },
  );
  assert.equal(unknown.status, 'rejected');
  assert.equal(unknown.error.code, 'invalid_request');

  const otherCompany = await adapter.startChallenge(
    startCommand(),
    context({ companyId: FIXTURE_OTHER_COMPANY }),
  );
  assert.equal(otherCompany.status, 'rejected');
});

test('masked hints keep the channel recognisable without the full address', () => {
  assert.equal(maskChannelAddress({ channel: 'voice', address: '+61412345678' }), '+61*****78');
  assert.equal(maskChannelAddress({ channel: 'email', address: 'sam.rivera@example.com.au' }), 's*****@example.com.au');
  assert.ok(!maskChannelAddress({ channel: 'voice', address: '+61412345678' }).includes('412345'));
});
