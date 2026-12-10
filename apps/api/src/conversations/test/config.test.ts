import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConversationFixtureConfigError, loadConversationFixtureConfig } from '../config.js';
import { COMPANY_A, ENDPOINT, fixtureConfig, fixtureEnvironment, secretBytes, testKeyrings } from './support.js';

test('a complete fixture environment loads once, with independent keyrings', () => {
  const config = fixtureConfig();
  assert.equal(config.posture, 'local_fixture');
  assert.equal(config.companyId, COMPANY_A);
  assert.equal(config.endpoint, ENDPOINT);
  assert.deepEqual(config.scopeCeiling, [
    'conversations_start',
    'conversations_send',
    'conversations_read',
    'conversations_verify',
  ]);
  assert.equal(config.credentialKeys.current, 'v2');
  assert.deepEqual(config.credentialKeys.versions, ['v2', 'v1']);
  assert.equal(config.subjectKeys.current, 's2');
  assert.deepEqual(config.subjectKeys.versions, ['s2', 's1']);
  assert.equal(config.provisioningFile, null);
  assert.equal(config.startRetryLimit, 3);

  // The rings carry the same material the fixture wrote, and never a literal string.
  assert.deepEqual(testKeyrings().credentialKeys.versions, config.credentialKeys.versions);
});

test('the posture must be explicit and fixture-only', () => {
  const missing = fixtureEnvironment();
  delete missing.CONVERSATIONS_FIXTURE_POSTURE;
  assert.throws(() => loadConversationFixtureConfig(missing), ConversationFixtureConfigError);

  const wrong = fixtureEnvironment({ CONVERSATIONS_FIXTURE_POSTURE: 'production' });
  assert.throws(() => loadConversationFixtureConfig(wrong), ConversationFixtureConfigError);
  try {
    loadConversationFixtureConfig(wrong);
  } catch (error) {
    assert.equal(error instanceof ConversationFixtureConfigError, true);
    assert.equal(
      (error as ConversationFixtureConfigError).issues.some((issue) => issue.includes('CONVERSATIONS_FIXTURE_POSTURE')),
      true,
    );
  }
});

test('the company, endpoint and ceiling are all required', () => {
  const refusals: readonly Record<string, string>[] = [
    { CONVERSATIONS_FIXTURE_COMPANY_ID: '' },
    { CONVERSATIONS_FIXTURE_COMPANY_ID: 'not-a-uuid' },
    { CONVERSATIONS_FIXTURE_ENDPOINT: '' },
    { CONVERSATIONS_FIXTURE_SCOPE_CEILING: '' },
    { CONVERSATIONS_FIXTURE_SCOPE_CEILING: 'conversations:delete' },
  ];
  for (const overrides of refusals) {
    assert.throws(() => fixtureConfig(overrides), ConversationFixtureConfigError, JSON.stringify(overrides));
  }
});

test('a keyring is required, unshared and made of 32-byte canonical material', () => {
  const valid = Buffer.from(secretBytes('credential-key-v1')).toString('base64url');
  const refusals: readonly Record<string, string>[] = [
    { CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: '' },
    { CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${valid}=` },
    { CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${valid}` },
    { CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: '' },
    { CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v9' },
    // The two rings must not share material.
    { CONVERSATIONS_SUBJECT_KEYS: `s1=${valid}` },
  ];
  for (const overrides of refusals) {
    assert.throws(() => fixtureConfig(overrides), ConversationFixtureConfigError, JSON.stringify(overrides));
  }
});

test('the key version bound and the retry bounds are enforced', () => {
  const tooMany = Array.from({ length: 5 }, (_, index) => {
    const secret = Buffer.from(secretBytes(`extra-key-${index}`)).toString('base64url');
    return `v${index}=${secret}`;
  }).join(',');
  assert.throws(
    () =>
      fixtureConfig({
        CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: tooMany,
        CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v0',
      }),
    ConversationFixtureConfigError,
  );
  // The retry bound is 1–5: the inclusive ends load and both outsides are refused by name.
  assert.equal(fixtureConfig({ CONVERSATIONS_START_RETRY_LIMIT: '1' }).startRetryLimit, 1);
  assert.equal(fixtureConfig({ CONVERSATIONS_START_RETRY_LIMIT: '5' }).startRetryLimit, 5);
  for (const refused of ['0', '6', 'lots', '2.5']) {
    assert.throws(() => fixtureConfig({ CONVERSATIONS_START_RETRY_LIMIT: refused }), ConversationFixtureConfigError);
  }
});

test('retention is the published 30 UTC days, never an environment value', () => {
  // The start service owns the one published deadline, so no variable can shorten or lengthen it
  // and a stray one neither configures the composition nor fails the load.
  assert.equal('startRetentionDays' in fixtureConfig(), false);
  assert.equal('startRetentionDays' in fixtureConfig({ CONVERSATIONS_START_RETENTION_DAYS: '1' }), false);
});

test('a configuration failure never repeats key material', () => {
  const secret = Buffer.from(secretBytes('credential-key-v1')).toString('base64url');
  try {
    fixtureConfig({ CONVERSATIONS_SUBJECT_KEYS: `s1=${secret}` });
    assert.fail('the shared material must be refused');
  } catch (error) {
    assert.equal(error instanceof ConversationFixtureConfigError, true);
    assert.equal((error as Error).message.includes(secret), false);
  }
});
