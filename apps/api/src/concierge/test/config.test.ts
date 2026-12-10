import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { ConciergeConfigError, loadConciergeConfig } from '../config.js';

/**
 * What `loadConciergeConfig` decides at boot, without a database, a listener or a file.
 *
 * These tests pin the ordinary deployment's defaults, the identity rules an enabled Coach
 * session must satisfy, and the fact that the Coach-only settings are inert while the option
 * is off: a stray variable must neither grant a session nor point a reader at a file. Every
 * environment here is a literal.
 */

const OPERATOR_TOKEN = 'config-test-operator-token-0000000003';
const READER_TOKEN = 'config-test-reader-token-000000000001';
const REVIEWER_TOKEN = 'config-test-reviewer-token-0000000002';
const READER_ACTOR = '0be984f1-d20c-4fb9-9e92-b88b5d7e7925';
const REVIEWER_ACTOR = '6bcc94ba-e06f-4cc8-ac4e-004f3824ffa5';
const CASE_ID = '33333333-3333-4333-8333-333333333301';
const DEFAULT_OPERATOR_ACTOR = 'eeeeeeee-0000-4000-8000-000000000001';

function ordinaryEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:5432/coach_config_test',
    CONCIERGE_VERIFICATION_CODE: '123456',
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    ...extra,
  };
}

/** The same deployment with the fixture analytics option on and both sessions configured. */
function coachEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return ordinaryEnv({
    CONCIERGE_ANALYTICS_ENABLED: '1',
    CONCIERGE_ANALYTICS_READER_TOKEN: READER_TOKEN,
    CONCIERGE_ANALYTICS_READER_ID: READER_ACTOR,
    CONCIERGE_ANALYTICS_READER_CAPABILITIES: 'aggregate_read,provisional_evidence',
    CONCIERGE_ANALYTICS_READER_CASES: CASE_ID,
    CONCIERGE_ANALYTICS_REVIEWER_TOKEN: REVIEWER_TOKEN,
    CONCIERGE_ANALYTICS_REVIEWER_ID: REVIEWER_ACTOR,
    CONCIERGE_ANALYTICS_REVIEWER_CAPABILITIES: 'aggregate_read,coaching_review',
    CONCIERGE_ANALYTICS_REVIEWER_CASES: CASE_ID,
    ...extra,
  });
}

function reported(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConciergeConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConciergeConfigError, String(error));
    return error.issues;
  }
  assert.fail('the configuration was accepted, but was expected to be refused');
}

function refused(env: NodeJS.ProcessEnv, ...fragments: string[]): void {
  const issues = reported(env);
  for (const fragment of fragments) {
    assert.ok(
      issues.some((issue) => issue.includes(fragment)),
      `no issue mentions ${JSON.stringify(fragment)}: ${issues.join(' | ')}`,
    );
  }
}

test('an ordinary deployment keeps the inert defaults and a loopback listener', () => {
  const config = loadConciergeConfig(ordinaryEnv());

  assert.equal(config.listenerHost, '127.0.0.1');
  assert.equal(config.operator.actorId, DEFAULT_OPERATOR_ACTOR);
  assert.equal(config.analytics.enabled, false);
  assert.deepEqual(config.analytics.sessions, []);
  assert.equal(config.analytics.worker.leaseMs, 60_000);
  assert.equal(config.files.feeProofFixture, join(config.files.directory, 'fee-proof-fixture.json'));
});

test('a Coach session may not alias the ordinary operator, whatever the spelling', () => {
  refused(
    coachEnv({
      CONCIERGE_OPERATOR_ID: DEFAULT_OPERATOR_ACTOR.toUpperCase(),
      CONCIERGE_ANALYTICS_REVIEWER_ID: DEFAULT_OPERATOR_ACTOR,
    }),
    'must differ from CONCIERGE_OPERATOR_ID',
  );
  refused(
    coachEnv({ CONCIERGE_ANALYTICS_READER_ID: ` ${DEFAULT_OPERATOR_ACTOR.toUpperCase()} ` }),
    'must differ from CONCIERGE_OPERATOR_ID',
  );

  // A differently cased operator id is still an operator id the deployment meant to use.
  const explicit = loadConciergeConfig(
    coachEnv({ CONCIERGE_OPERATOR_ID: 'EEEEEEEE-0000-4000-8000-000000000002' }),
  );
  assert.equal(explicit.operator.actorId, 'EEEEEEEE-0000-4000-8000-000000000002');
});

test('an enabled session keeps its own bearer, actor and grants', () => {
  const config = loadConciergeConfig(coachEnv());
  const [reader, reviewer] = config.analytics.sessions;

  assert.equal(config.analytics.enabled, true);
  assert.equal(reader?.actorId, READER_ACTOR);
  assert.deepEqual(reader?.capabilities, ['aggregate_read', 'provisional_evidence']);
  assert.deepEqual(reader?.caseIds, [CASE_ID]);
  assert.equal(reviewer?.actorId, REVIEWER_ACTOR);
  assert.deepEqual(reviewer?.capabilities, ['aggregate_read', 'coaching_review']);

  refused(coachEnv({ CONCIERGE_ANALYTICS_READER_TOKEN: OPERATOR_TOKEN }), 'CONCIERGE_OPERATOR_TOKEN');
  refused(coachEnv({ CONCIERGE_ANALYTICS_REVIEWER_ID: READER_ACTOR }), 'must name different actors');
  refused(coachEnv({ CONCIERGE_ANALYTICS_REVIEWER_TOKEN: READER_TOKEN }), 'different tokens');
  refused(coachEnv({ CONCIERGE_ANALYTICS_REVIEWER_ID: 'not-a-uuid' }), 'must be a uuid');
  refused(
    coachEnv({ CONCIERGE_ANALYTICS_REVIEWER_CAPABILITIES: 'read_everything' }),
    'which is not one of',
  );
});

test('Coach-only settings are inert while the option is off', () => {
  const env = ordinaryEnv({
    CONCIERGE_ANALYTICS_ENABLED: '0',
    CONCIERGE_ANALYTICS_WORKER_LEASE_MS: 'soon',
    CONCIERGE_ANALYTICS_READER_TOKEN: 'short',
    CONCIERGE_ANALYTICS_READER_ID: 'not-a-uuid',
    CONCIERGE_ANALYTICS_READER_CAPABILITIES: 'read_everything',
    CONCIERGE_ANALYTICS_READER_CASES: 'not-a-uuid',
    CONCIERGE_ANALYTICS_FEE_PROOF_FILE: '/nonexistent/fee-proof.json',
  });
  const config = loadConciergeConfig(env);

  assert.equal(config.analytics.enabled, false);
  assert.deepEqual(config.analytics.sessions, []);
  assert.equal(config.analytics.worker.leaseMs, 60_000);
  assert.equal(config.files.feeProofFixture, join(config.files.directory, 'fee-proof-fixture.json'));

  // The same settings are still refused once the deployment opts in.
  refused(
    coachEnv({
      CONCIERGE_ANALYTICS_WORKER_LEASE_MS: 'soon',
      CONCIERGE_ANALYTICS_READER_ID: 'not-a-uuid',
      CONCIERGE_ANALYTICS_READER_CAPABILITIES: 'read_everything',
    }),
    'CONCIERGE_ANALYTICS_WORKER_LEASE_MS must be a positive integer',
    'must be a uuid',
    'which is not one of',
  );
});

test('one effective listener host is resolved, validated and reported', () => {
  assert.equal(loadConciergeConfig(ordinaryEnv({ CONCIERGE_HOST: '' })).listenerHost, '127.0.0.1');
  assert.equal(
    loadConciergeConfig(ordinaryEnv({ CONCIERGE_HOST: '   ' })).listenerHost,
    '127.0.0.1',
  );
  assert.equal(
    loadConciergeConfig(ordinaryEnv({ CONCIERGE_HOST: ' 127.0.0.1 ' })).listenerHost,
    '127.0.0.1',
  );

  // A deliberate non-loopback override is the operator's decision, not a boot failure.
  assert.equal(loadConciergeConfig(ordinaryEnv({ CONCIERGE_HOST: '0.0.0.0' })).listenerHost, '0.0.0.0');

  // With analytics on, the padded value is checked as the address it resolves to, and a
  // blank one still means loopback.
  assert.equal(loadConciergeConfig(coachEnv({ CONCIERGE_HOST: '  ' })).listenerHost, '127.0.0.1');
  assert.equal(loadConciergeConfig(coachEnv({ CONCIERGE_HOST: ' 127.0.0.1 ' })).listenerHost, '127.0.0.1');
  refused(
    coachEnv({ CONCIERGE_HOST: ' 10.0.0.5 ' }),
    'CONCIERGE_HOST must be a loopback address',
  );
});

test('the fee-proof fixture override is read only when analytics is on', () => {
  assert.equal(
    loadConciergeConfig(coachEnv({ CONCIERGE_ANALYTICS_FEE_PROOF_FILE: ' /tmp/fee-proof.json ' }))
      .files.feeProofFixture,
    '/tmp/fee-proof.json',
  );
});
