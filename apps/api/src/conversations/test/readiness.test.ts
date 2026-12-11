import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConciergeConfig, type ConciergeConfig } from '../../concierge/config.js';
import { loadConversationFixtureConfig, type ConversationFixtureConfig } from '../config.js';
import {
  loadConversationsHttpFixtureConfig,
  type ConversationsHttpFixtureConfig,
} from '../fixture-http-config.js';
import type { ConversationFoundation } from '../foundation.js';
import {
  CONVERSATIONS_API_FLAG,
  ConversationsHttpReadinessError,
  assertConversationsHttpFixtureConfig,
  assertConversationsHttpMountServices,
  assistantHeldReplyReadinessRefusal,
  readConversationsApiGate,
} from '../readiness.js';
import { secretText } from './support.js';

/**
 * The gate in front of the enabled fixture, decided without a database, a socket or a file.
 *
 * The first cases are the ordinary ones: every absent or false spelling leaves the baseline and the
 * fixture pilot exactly as they were, the two explicit true spellings select the enabled fixture, and
 * a value nobody could interpret is refused before anything is composed. The rest are the enabled
 * bootstrap's own refusals — one dedicated case per decision — each asserting the sentence names the
 * variable or the stage and never quotes a configured value.
 */

const APPLICATION_DATABASE = 'postgresql://fixture:fixture@127.0.0.1:5432/conversations_http_readiness';
const LEDGER_DATABASE = 'postgresql://fixture:fixture@127.0.0.1:5432/conversations_fixture_ledger';
const HANDLE_KEY = secretText('readiness-handle-key/v1');
const CURSOR_KEY = secretText('readiness-cursor-key/v1');
const PROVISIONING_FILE = '/fixture/conversations-provisioning.json';

function fixtureEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: APPLICATION_DATABASE,
    CONCIERGE_VERIFICATION_CODE: '123456',
    CONCIERGE_OPERATOR_TOKEN: 'readiness-fixture-operator-token-0001',
    CONCIERGE_AI_BOUNDARY_KEY: 'readiness-fixture-ai-boundary-key-0001',
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_COMPANY_ID: '11111111-1111-4111-8111-111111111111',
    CONVERSATIONS_FIXTURE_ENDPOINT: 'web_chat_fixture',
    CONVERSATIONS_FIXTURE_SCOPE_CEILING:
      'conversations:start,conversations:send,conversations:read,conversations:verify',
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${secretText('readiness-credential/v1')}`,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1',
    CONVERSATIONS_SUBJECT_KEYS: `v1=${secretText('readiness-subject/v1')}`,
    CONVERSATIONS_SUBJECT_CURRENT: 'v1',
    CONVERSATIONS_PROVISIONING_FILE: PROVISIONING_FILE,
    CONVERSATIONS_FIXTURE_LEDGER_DSN: LEDGER_DATABASE,
    CONVERSATIONS_FIXTURE_HANDLE_KEY: HANDLE_KEY,
    CONVERSATIONS_CURSOR_KEY: CURSOR_KEY,
    ...extra,
  };
}

/** The services the eight routes answer through, as presence only: this stage reads no row. */
const COMPOSED_FOUNDATION = { proof: {}, lifecycle: {}, handoff: {} } as unknown as ConversationFoundation;

interface LoadedDeployment {
  readonly config: ConciergeConfig;
  readonly conversations: ConversationFixtureConfig;
  readonly http: ConversationsHttpFixtureConfig;
  readonly foundation: ConversationFoundation;
}

function loaded(extra: Record<string, string> = {}): LoadedDeployment {
  const env = fixtureEnv(extra);
  return {
    config: loadConciergeConfig(env),
    conversations: loadConversationFixtureConfig(env),
    http: loadConversationsHttpFixtureConfig(env),
    foundation: COMPOSED_FOUNDATION,
  };
}

function issuesFor(overrides: Partial<LoadedDeployment>): readonly string[] {
  try {
    assertConversationsHttpFixtureConfig({ ...loaded(), ...overrides });
  } catch (error) {
    assert.ok(error instanceof ConversationsHttpReadinessError, String(error));
    return error.issues;
  }
  assert.fail('the enabled fixture configuration was accepted, but was expected to be refused');
}

/** No refusal may quote a value a deployment configured. */
function assertNoConfiguredValue(issues: readonly string[]): void {
  const text = issues.join(' ');
  for (const value of [HANDLE_KEY, CURSOR_KEY, APPLICATION_DATABASE, LEDGER_DATABASE, PROVISIONING_FILE]) {
    assert.equal(text.includes(value), false, value);
  }
}

test('absent or false leaves both ordinary applications alone', () => {
  for (const raw of [undefined, '', '   ', 'false', '0']) {
    assert.deepEqual(
      readConversationsApiGate({ [CONVERSATIONS_API_FLAG]: raw } as NodeJS.ProcessEnv),
      { kind: 'off' },
      String(raw),
    );
  }
});

test('only the two explicit true spellings enable the surface', () => {
  for (const raw of ['true', '1']) {
    assert.deepEqual(
      readConversationsApiGate({ [CONVERSATIONS_API_FLAG]: raw } as NodeJS.ProcessEnv),
      { kind: 'enabled' },
      raw,
    );
  }
});

test('a value nobody could interpret is refused before a client or a listener', () => {
  for (const raw of ['yes', 'TRUE', '2', 'off']) {
    const gate = readConversationsApiGate({ [CONVERSATIONS_API_FLAG]: raw } as NodeJS.ProcessEnv);
    assert.equal(gate.kind, 'refused', raw);
    if (gate.kind !== 'refused') continue;
    assert.ok(gate.diagnostic.includes(CONVERSATIONS_API_FLAG), raw);
    assert.equal(gate.diagnostic.includes(raw), false, raw);
  }

  // Surrounding whitespace is not a value: an ordinary spelling still reads as itself.
  assert.deepEqual(readConversationsApiGate({ [CONVERSATIONS_API_FLAG]: 'false ' } as NodeJS.ProcessEnv), {
    kind: 'off',
  });
});

test('the enabled fixture configuration passes its own stage', () => {
  assert.doesNotThrow(() => assertConversationsHttpFixtureConfig(loaded()));
});

test('the enabled surface is a fixture and binds loopback only', () => {
  const deployment = loaded();
  const production = issuesFor({
    config: { ...deployment.config, mode: 'production' } as unknown as ConciergeConfig,
  });
  assert.ok(production.some((issue) => issue.includes('CONCIERGE_MODE')));
  assertNoConfiguredValue(production);

  const publicListener = issuesFor({ config: { ...deployment.config, listenerHost: '0.0.0.0' } });
  assert.ok(publicListener.some((issue) => issue.includes('CONCIERGE_HOST')));
});

test('the assistant boundary is signed', () => {
  const deployment = loaded();
  const issues = issuesFor({
    config: { ...deployment.config, ai: { ...deployment.config.ai, signingSecret: null } },
  });
  assert.ok(issues.some((issue) => issue.includes('signed tenant scope')));
});

test('the maintenance cadence must be positive', () => {
  const deployment = loaded();
  for (const cadence of [0, -1, 1.5]) {
    const issues = issuesFor({ config: { ...deployment.config, recoveryIntervalMs: cadence } });
    assert.ok(issues.some((issue) => issue.includes('maintenance cadence')), String(cadence));
  }
});

test('the maintenance cadence may be as long as a Node timer can hold', () => {
  const deployment = loaded();
  // The real bound is the timer's, not a cadence this check picked: the largest delay `setTimeout`
  // holds is accepted, and one millisecond beyond it is not.
  assert.doesNotThrow(() =>
    assertConversationsHttpFixtureConfig({
      ...deployment,
      config: { ...deployment.config, recoveryIntervalMs: 2 ** 31 - 1 },
    }),
  );
  const above = issuesFor({ config: { ...deployment.config, recoveryIntervalMs: 2 ** 31 } });
  assert.ok(above.some((issue) => issue.includes('maintenance cadence')));
});

test('the enabled fixture resolves none of the addresses it opens', () => {
  const deployment = loaded();

  // The configuration's legacy helper accepts the *name* `localhost`, which is right for the flag-off
  // applications. The enabled fixture proves the addresses it binds and connects to, so the name is
  // refused for the listener and for both PostgreSQL clients and the assistant it calls.
  const listener = issuesFor({ config: { ...deployment.config, listenerHost: 'localhost' } });
  assert.ok(listener.some((issue) => issue.includes('CONCIERGE_HOST')));

  const database = issuesFor({
    config: { ...deployment.config, databaseUrl: 'postgresql://fixture:fixture@localhost:5432/app' },
  });
  assert.ok(database.some((issue) => issue.includes('DATABASE_URL')));

  const ledger = issuesFor({
    http: { ...deployment.http, ledgerDsn: 'postgresql://fixture:fixture@localhost:5432/ledger' },
  });
  assert.ok(ledger.some((issue) => issue.includes('CONVERSATIONS_FIXTURE_LEDGER_DSN')));

  const assistant = issuesFor({
    config: { ...deployment.config, ai: { ...deployment.config.ai, baseUrl: 'http://localhost:8000' } },
  });
  assert.ok(assistant.some((issue) => issue.includes('CONCIERGE_AI_URL')));
  assertNoConfiguredValue(assistant);

  // The literal spellings the fixture already uses stay accepted, so the stage only narrows the name.
  assert.doesNotThrow(() => assertConversationsHttpFixtureConfig(loaded()));
});

test('the two PostgreSQL databases are named, loopback and distinct', () => {
  const deployment = loaded();
  const sameDatabase = issuesFor({
    http: { ...deployment.http, ledgerDsn: APPLICATION_DATABASE },
  });
  assert.ok(
    sameDatabase.some((issue) => issue.includes('must name a database other than the application')),
  );
  assertNoConfiguredValue(sameDatabase);

  const remote = issuesFor({
    http: { ...deployment.http, ledgerDsn: 'postgresql://fixture:fixture@10.0.0.9:5432/ledger' },
  });
  assert.ok(remote.some((issue) => issue.includes('CONVERSATIONS_FIXTURE_LEDGER_DSN')));
  assert.equal(remote.join(' ').includes('10.0.0.9'), false);

  const application = issuesFor({
    config: { ...deployment.config, databaseUrl: 'postgresql://fixture:fixture@db.internal:5432/app' },
  });
  assert.ok(application.some((issue) => issue.includes('DATABASE_URL')));
});

test('the offline provisioning manifest is explicit and never optional', () => {
  const deployment = loaded();
  const issues = issuesFor({
    conversations: { ...deployment.conversations, provisioningFile: null },
  });
  assert.ok(issues.some((issue) => issue.includes('CONVERSATIONS_PROVISIONING_FILE')));
});

test('every service the routes answer through has to be composed', () => {
  for (const [field, fragment] of [
    ['proof', 'proof service'],
    ['lifecycle', 'issuance lifecycle'],
    ['handoff', 'attached-case read'],
  ] as const) {
    // Presence of the composed services is the post-composition stage, not the configuration one:
    // a foundation is only assembled once the configuration above it was accepted.
    const issues = serviceIssuesFor({
      ...COMPOSED_FOUNDATION,
      [field]: null,
    } as unknown as ConversationFoundation);
    assert.ok(issues.some((issue) => issue.includes(fragment)), field);
    assertNoConfiguredValue(issues);
  }
});

/** The post-composition stage: a foundation missing a service is refused before a route is mounted. */
function serviceIssuesFor(foundation: ConversationFoundation): readonly string[] {
  try {
    assertConversationsHttpMountServices({ foundation });
  } catch (error) {
    assert.ok(error instanceof ConversationsHttpReadinessError, String(error));
    return error.issues;
  }
  assert.fail('the composed services were accepted, but was expected to be refused');
}

test('the assistant has to prove every condition the held reply depends on', () => {
  // The one answer the signed readiness read is allowed to give.
  assert.equal(
    assistantHeldReplyReadinessRefusal({
      status: 'ok',
      provider: 'deterministic',
      requestBinding: 'signed',
      heldReply: 'fixture',
    }),
    null,
  );

  // Each missing or different condition is its own refusal: a field the service did not report is
  // not assumed to hold.
  const conditions: readonly [Record<string, unknown>, string][] = [
    [{ status: 'unavailable' }, 'cannot serve a held reply'],
    [{ provider: 'hosted' }, 'not the deterministic fixture provider'],
    [{ requestBinding: 'unauthenticated_local' }, 'does not require the signed request binding'],
    [{ heldReply: undefined }, 'has not opted into its held-reply fixture'],
  ];
  const good = {
    status: 'ok',
    provider: 'deterministic',
    requestBinding: 'signed',
    heldReply: 'fixture',
  };
  for (const [override, fragment] of conditions) {
    const refusal = assistantHeldReplyReadinessRefusal({ ...good, ...override });
    assert.ok(refusal !== null && refusal.includes(fragment), JSON.stringify(override));
  }
  assert.ok(assistantHeldReplyReadinessRefusal('ok') !== null);
});
