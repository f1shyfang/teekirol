import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONVERSATIONS_HANDLE_KEY_VERSION,
  ConversationsHttpFixtureConfigError,
  loadConversationsHttpFixtureConfig,
} from '../fixture-http-config.js';
import { secretText } from './support.js';

/**
 * The enabled fixture's own three values, decided without a database, a listener or a file.
 *
 * Every value here is synthetic and derived from a literal label. The cases pin the accepted shape —
 * unpadded base64url of exactly 32 bytes for each of the two keys, and a plain loopback DSN for the
 * provider's ledger — and the fact that a refusal names the variable and never quotes the value.
 */

const LEDGER_DATABASE = 'postgresql://fixture:fixture@127.0.0.1:5432/conversations_fixture_ledger';

const HANDLE_KEY = secretText('http-handle-key/v1');
const CURSOR_KEY = secretText('http-cursor-key/v1');

function fixtureEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CONVERSATIONS_FIXTURE_LEDGER_DSN: LEDGER_DATABASE,
    CONVERSATIONS_FIXTURE_HANDLE_KEY: HANDLE_KEY,
    CONVERSATIONS_CURSOR_KEY: CURSOR_KEY,
    ...extra,
  };
}

function refused(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConversationsHttpFixtureConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConversationsHttpFixtureConfigError, String(error));
    return error.issues;
  }
  assert.fail('the fixture HTTP configuration was accepted, but was expected to be refused');
}

test('the three explicit values load, each decoded from its own canonical form', () => {
  const loaded = loadConversationsHttpFixtureConfig(fixtureEnv());

  assert.equal(loaded.ledgerDsn, LEDGER_DATABASE);
  assert.equal(loaded.ledgerDatabase, 'conversations_fixture_ledger');
  assert.equal(loaded.handleKey.keyVersion, CONVERSATIONS_HANDLE_KEY_VERSION);
  assert.equal(loaded.handleKey.secret, HANDLE_KEY);
  assert.equal(loaded.cursorKey.length, 32);
  assert.equal(Buffer.from(loaded.cursorKey).toString('base64url'), CURSOR_KEY);
  assert.notDeepEqual(loaded.cursorKey, Buffer.from(HANDLE_KEY, 'base64url'));
});

test('there is no default: each missing value is named and nothing else is composed', () => {
  const noLedger = refused(fixtureEnv({ CONVERSATIONS_FIXTURE_LEDGER_DSN: '' }));
  assert.ok(noLedger.some((issue) => issue.includes('CONVERSATIONS_FIXTURE_LEDGER_DSN')));

  const noHandle = refused(fixtureEnv({ CONVERSATIONS_FIXTURE_HANDLE_KEY: '   ' }));
  assert.ok(noHandle.some((issue) => issue.includes('CONVERSATIONS_FIXTURE_HANDLE_KEY')));

  const noCursor = refused(fixtureEnv({ CONVERSATIONS_CURSOR_KEY: '' }));
  assert.ok(noCursor.some((issue) => issue.includes('CONVERSATIONS_CURSOR_KEY')));
});

test('a key that is not exactly 32 canonical base64url bytes is refused by name', () => {
  // 31 bytes: canonical base64url, but not half of an AES-256 key.
  const short = Buffer.from(secretText('short-key/v1'), 'base64url').subarray(0, 31).toString('base64url');
  // 33 bytes, canonical again.
  const long = Buffer.concat([
    Buffer.from(secretText('long-key/v1'), 'base64url'),
    Buffer.from([0x01]),
  ]).toString('base64url');

  for (const value of [short, long, `${CURSOR_KEY}=`, `${CURSOR_KEY.slice(0, 42)}+`]) {
    const issues = refused(fixtureEnv({ CONVERSATIONS_CURSOR_KEY: value }));
    assert.ok(
      issues.some((issue) => issue.includes('must be unpadded base64url of exactly 32 bytes')),
      JSON.stringify(issues),
    );
    // The refusal names the variable and never repeats the value it refused.
    assert.equal(issues.join(' ').includes(value), false);
  }
});

test('a key of one repeated byte is not key material anyone generated', () => {
  const repeated = Buffer.alloc(32, 0x2a).toString('base64url');
  const issues = refused(fixtureEnv({ CONVERSATIONS_FIXTURE_HANDLE_KEY: repeated }));
  assert.ok(issues.some((issue) => issue.includes('must not be a single repeated byte')));
});

test('the handle key and the cursor key are separate domains', () => {
  const issues = refused(fixtureEnv({ CONVERSATIONS_CURSOR_KEY: HANDLE_KEY }));
  assert.ok(
    issues.some((issue) => issue.includes('must be independent of CONVERSATIONS_FIXTURE_HANDLE_KEY')),
  );
});

test('the provider ledger is a plain named loopback database and nothing else', () => {
  for (const dsn of [
    'postgresql://fixture:fixture@10.0.0.9:5432/conversations_fixture_ledger',
    'postgresql://fixture:fixture@127.0.0.1:5432/conversations_fixture_ledger?host=10.0.0.9',
    'postgresql://fixture:fixture@127.0.0.1:5432/',
    'mysql://fixture:fixture@127.0.0.1:3306/conversations_fixture_ledger',
  ]) {
    const issues = refused(fixtureEnv({ CONVERSATIONS_FIXTURE_LEDGER_DSN: dsn }));
    assert.equal(issues.length > 0, true, dsn);
    assert.equal(issues.join(' ').includes(dsn), false);
    assert.ok(issues.every((issue) => issue.includes('CONVERSATIONS_FIXTURE_LEDGER_DSN')), dsn);
  }
});
