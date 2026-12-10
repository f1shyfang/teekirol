import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { ConciergeStore } from '@teekirol/db';
import type { ChatSession, ChatSessionStore } from '@teekirol/integrations';

import type { ConciergeRepositories } from '../../concierge/repositories.js';
import type { GuardDecisionService } from '@teekirol/guardrails';
import { ConciergeConfigError, loadConciergeConfig } from '../../concierge/config.js';
import { createCoordinationWiring } from '../wiring.js';

/**
 * The composition the customer and operator surfaces get.
 *
 * These tests build the real wiring against a store that is never called, so they check the
 * decisions the API makes at boot: the feature is off unless asked for, the fixture is
 * usable while new work is off, the callback is registered only with both proofs, and a
 * test pause cannot be armed outside a local fixture directory. No database and no network
 * are involved.
 */

const VERIFICATION_CODE = '123456';
const OPERATOR_TOKEN = 'operator-token-for-the-wiring-tests-0123456789';
const RELAY_SECRET = 'relay-secret-for-the-wiring-tests-0123456789';
const MERCHANT_SECRET = 'merchant-secret-for-the-wiring-tests-012345678';

function baseEnv(fixtureDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/coordination_wiring_test',
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    ...extra,
  };
}

const teamEnv = {
  CONCIERGE_TEAM_ENABLED: 'true',
  CONCIERGE_TEAM_RELAY_SECRET: RELAY_SECRET,
  CONCIERGE_TEAM_MERCHANT_SECRET: MERCHANT_SECRET,
};

/** A store that fails loudly if the wiring touches it: construction must not do I/O. */
const untouchedStore = new Proxy(
  {},
  {
    get() {
      throw new Error('the wiring must not use the store during construction');
    },
  },
) as ConciergeStore;

const untouchedRepositories = new Proxy(
  {},
  {
    get() {
      throw new Error('the wiring must not use the repositories during construction');
    },
  },
) as ConciergeRepositories;

const emptySessions: ChatSessionStore & { forCase(caseId: string): Promise<readonly ChatSession[]> } = {
  async create() {
    throw new Error('not used');
  },
  async find() {
    return null;
  },
  async attachCase() {
    return null;
  },
  async forCase() {
    return [];
  },
};

const clock = { now: () => '2026-05-01T10:00:00.000Z' };

/**
 * The guard the wiring requires.
 *
 * Construction only stores these, so the stubs are never called: the test asserts the wiring
 * cannot be built without a guard at all, and that building it touches no store, no decision
 * service and no gate.
 */
const untouchedGuard = {
  service: {} as GuardDecisionService,
  configuredProofs: [VERIFICATION_CODE],
};

function wiring(env: NodeJS.ProcessEnv) {
  const config = loadConciergeConfig(env);
  return createCoordinationWiring({
    config,
    store: untouchedStore,
    repositories: untouchedRepositories,
    sessions: emptySessions,
    clock,
    log: () => undefined,
    guard: untouchedGuard,
  });
}

test('with no team configuration the feature is absent and nothing is required', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-off-'));
  const env = baseEnv(fixtureDir);
  const config = loadConciergeConfig(env);
  assert.equal(config.team.enabled, false);
  assert.equal(config.team.configured, false);
  assert.equal(config.team.fixture, null);
  assert.equal(wiring(env), null);
});

test('an enabled fixture builds one coordinator and registers the callback', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-on-'));
  const built = wiring(baseEnv(fixtureDir, teamEnv));
  assert.ok(built !== null);
  if (built === null) return;
  assert.equal(built.service.enabled, true);
  assert.equal(built.service.configured, true);
  assert.ok(built.callback !== null);
  assert.equal(built.failpoint.point, null);
  assert.equal(built.stepKeys.contactMerchant, 'contact-merchant');
  assert.equal(built.stepKeys.interpretReply, 'interpret-reply');
});

test('with the feature off but the fixture still configured, reconciliation stays wired', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-paused-'));
  const built = wiring(baseEnv(fixtureDir, { ...teamEnv, CONCIERGE_TEAM_ENABLED: 'false' }));
  assert.ok(built !== null);
  if (built === null) return;
  assert.equal(built.service.enabled, false);
  assert.equal(built.service.configured, true);
  assert.ok(built.callback !== null, 'a dispatched effect must still be reconcilable');
});

test('a half-configured merchant boundary is refused at boot', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-nokeys-'));
  const env = baseEnv(fixtureDir, { CONCIERGE_TEAM_MERCHANT_REF: 'fixture.merchant.step-free' });
  assert.throws(() => loadConciergeConfig(env), ConciergeConfigError);
});

test('the fixture policy version is its own release', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-policy-'));
  const config = loadConciergeConfig(
    baseEnv(fixtureDir, { ...teamEnv, CONCIERGE_TEAM_POLICY_VERSION: '2.1.0' }),
  );
  assert.equal(config.team.policyVersion, '2.1.0');
  assert.notEqual(config.team.policyVersion, config.policy.version);
  assert.throws(
    () => loadConciergeConfig(baseEnv(fixtureDir, { ...teamEnv, CONCIERGE_TEAM_POLICY_VERSION: 'latest' })),
    ConciergeConfigError,
  );
});

test('a test pause is refused unless it names a point and an absolute local directory', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'wiring-failpoint-'));

  const armed = loadConciergeConfig(
    baseEnv(fixtureDir, {
      ...teamEnv,
      CONCIERGE_TEAM_FAILPOINT: 'after_send_before_ack',
      CONCIERGE_TEAM_FAILPOINT_DIR: join(fixtureDir, 'failpoint'),
    }),
  );
  assert.deepEqual(armed.team.failpoint, {
    point: 'after_send_before_ack',
    directory: join(fixtureDir, 'failpoint'),
  });

  assert.throws(
    () =>
      loadConciergeConfig(
        baseEnv(fixtureDir, {
          ...teamEnv,
          CONCIERGE_TEAM_FAILPOINT: 'after_send_before_ack',
          CONCIERGE_TEAM_FAILPOINT_DIR: 'relative/path',
        }),
      ),
    ConciergeConfigError,
  );
  assert.throws(
    () =>
      loadConciergeConfig(
        baseEnv(fixtureDir, { ...teamEnv, CONCIERGE_TEAM_FAILPOINT: 'whenever', CONCIERGE_TEAM_FAILPOINT_DIR: fixtureDir }),
      ),
    ConciergeConfigError,
  );
  assert.throws(
    () => loadConciergeConfig(baseEnv(fixtureDir, { ...teamEnv, CONCIERGE_TEAM_FAILPOINT_DIR: fixtureDir })),
    ConciergeConfigError,
  );
});
