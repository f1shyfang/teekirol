import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConversationScope } from '@teekirol/db';

import {
  CONVERSATION_REQUIRED_SCOPES,
  describeScopeMapping,
  hasScope,
  intersectScopes,
  parseStoredScope,
  parseStoredScopes,
  parseWireScopeList,
  requiredScopesFor,
  toPrismaScope,
  toWireScope,
  toWireScopes,
} from '../scopes.js';

test('the Prisma enum and the colon wire form round-trip for every member', () => {
  const mapping = describeScopeMapping();
  assert.equal(mapping.length, 4);
  assert.deepEqual(mapping.map((entry) => entry.stored).sort(), [
    'conversations_read',
    'conversations_send',
    'conversations_start',
    'conversations_verify',
  ]);
  for (const entry of mapping) {
    assert.equal(toPrismaScope(entry.wire), entry.stored);
    assert.equal(toWireScope(entry.stored), entry.wire);
  }
  assert.deepEqual(Object.values(ConversationScope).sort(), mapping.map((entry) => entry.stored).sort());
});

test('a stored row is checked as a stored member and the wire form stays a separate parse', () => {
  // PostgreSQL stores the Prisma enum member itself, so this is the spelling a row read accepts:
  // anything else would refuse every row the schema actually writes.
  for (const stored of Object.values(ConversationScope)) {
    assert.equal(parseStoredScope(stored), stored);
  }
  assert.deepEqual(parseStoredScopes(['conversations_read', 'conversations_start']), [
    'conversations_read',
    'conversations_start',
  ]);

  // The two spellings are not interchangeable: a wire value is not a stored member, and a stored
  // member is not a wire value.
  assert.throws(() => parseStoredScope('conversations:read'), TypeError);
  assert.equal(toPrismaScope('conversations_start'), null);
  assert.equal(toWireScope('conversations_read'), 'conversations:read');

  // A member this release does not know is a contract failure in both directions.
  assert.throws(() => parseStoredScope('conversations_admin'), TypeError);
  assert.throws(() => parseStoredScope(''), TypeError);
  assert.throws(() => parseStoredScope('CONVERSATIONS_READ'), TypeError);
  assert.equal(toPrismaScope('conversations:admin'), null);
  assert.equal(toWireScope('conversations_admin'), null);
});

test('a wire list is parsed, deduplicated and validated', () => {
  assert.deepEqual(parseWireScopeList('conversations:start, conversations:read,conversations:start'), [
    'conversations:start',
    'conversations:read',
  ]);
  assert.deepEqual(parseWireScopeList(''), []);
  assert.throws(() => parseWireScopeList('conversations:start,conversations:delete'), TypeError);
});

test('effective scopes are the live intersection, not either grant alone', () => {
  const ceiling = ['conversations_start', 'conversations_read', 'conversations_send'] as const;
  const grant = ['conversations_read', 'conversations_verify'] as const;
  assert.deepEqual(intersectScopes([...ceiling], [...grant]), ['conversations_read']);
  assert.deepEqual(intersectScopes([...ceiling], []), []);
  assert.deepEqual(intersectScopes([], [...grant]), []);
  assert.equal(hasScope(['conversations_read'], 'conversations_read'), true);
  assert.equal(hasScope(['conversations_read'], 'conversations_send'), false);
});

test('the effective set keeps the order the ceiling declares, not the grant order', () => {
  assert.deepEqual(
    intersectScopes(
      ['conversations_verify', 'conversations_send', 'conversations_start'],
      ['conversations_start', 'conversations_verify'],
    ),
    ['conversations_verify', 'conversations_start'],
  );
});

test('each operation requires its own scope and verify is never borrowed', () => {
  assert.deepEqual(requiredScopesFor('start'), ['conversations_start']);
  assert.deepEqual(requiredScopesFor('send'), ['conversations_send']);
  assert.deepEqual(requiredScopesFor('retry'), ['conversations_send']);
  assert.deepEqual(requiredScopesFor('read'), ['conversations_read']);
  assert.deepEqual(requiredScopesFor('verify'), ['conversations_verify']);
  assert.deepEqual(requiredScopesFor('handoff'), ['conversations_read', 'conversations_send']);
  assert.deepEqual(CONVERSATION_REQUIRED_SCOPES.verify, ['conversations:verify']);
});

test('wire scope conversion keeps the declared order', () => {
  assert.deepEqual(
    toWireScopes(['conversations_verify', 'conversations_start']),
    ['conversations:verify', 'conversations:start'],
  );
});
