import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConversationAuthenticator } from '../authenticator.js';
import { createVersionedKeyring } from '../keyring.js';
import { ConversationStartService, orderAliasBindings } from '../start-service.js';
import {
  COMPANY_A,
  ENDPOINT,
  FakeStartStore,
  KID_A,
  SUBJECT_A,
  bearerToken,
  secretBytes,
  testKeyrings,
} from './support.js';

/** The one credential these tests present: a live kid of the fixture principal. */
const TOKEN = bearerToken(KID_A, 'fixture-kid-secret');
const START_KEY = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const EARLY = new Date('2026-01-05T06:00:00.000Z');
const ON_TIME = new Date('2026-01-05T07:00:00.000Z');

function service(
  store: FakeStartStore,
  options: {
    readonly credentialKeys?: ReturnType<typeof testKeyrings>['credentialKeys'];
    readonly subjectKeys?: ReturnType<typeof testKeyrings>['subjectKeys'];
    readonly now?: () => Date;
  } = {},
): ConversationStartService {
  const keys = testKeyrings();
  return new ConversationStartService({
    store,
    authenticator: new ConversationAuthenticator({
      store,
      credentialKeys: options.credentialKeys ?? keys.credentialKeys,
      subjectKeys: options.subjectKeys ?? keys.subjectKeys,
      companyId: COMPANY_A,
      endpoint: ENDPOINT,
      now: () => EARLY,
    }),
    retryLimit: 1,
    now: options.now ?? (() => EARLY),
  });
}

/** A subject ring that holds both retained versions but calls the one a process names `current`. */
function subjectRingCurrent(version: 's1' | 's2') {
  const entries = [
    { version: 's1', secret: secretBytes('subject-key-s1') },
    { version: 's2', secret: secretBytes('subject-key-s2') },
  ];
  return createVersionedKeyring(entries, version);
}

test('every retained alias is written, ordered by version and not by which is current', async () => {
  const orders: string[][] = [];
  for (const current of ['s1', 's2'] as const) {
    const store = new FakeStartStore();
    store.seedKid({ secretLabel: 'fixture-kid-secret' });
    const outcome = await service(store, { subjectKeys: subjectRingCurrent(current) }).start({
      authorization: TOKEN,
      subject: SUBJECT_A,
      idempotencyKey: START_KEY,
    });
    assert.equal(outcome.ok, true);
    orders.push([...store.aliasInserts]);
    // One owner, one conversation and one alias per retained version of the same subject.
    assert.equal(store.owners.length, 1);
    assert.equal(store.conversations.length, 1);
    assert.equal(store.aliases.length, 2);
    assert.equal(new Set(store.aliases.map((alias) => alias.ownerId)).size, 1);
  }
  // `s1` and `s2` are the subject ring's versions: the same order whatever named itself current.
  assert.deepEqual(orders, [
    ['s1', 's2'],
    ['s1', 's2'],
  ]);
});

test('the binding order is a stable sort that keeps every binding', () => {
  const bindings = [
    { keyVersion: 's2', subjectHmac: 'b', current: true },
    { keyVersion: 's1', subjectHmac: 'a', current: false },
    { keyVersion: 's3', subjectHmac: 'c', current: false },
  ];
  assert.deepEqual(
    orderAliasBindings(bindings).map((binding) => binding.keyVersion),
    ['s1', 's2', 's3'],
  );
  assert.equal(orderAliasBindings(bindings).length, 3);
});

test('a kid that expires while the start waits writes no owner, alias or conversation', async () => {
  const store = new FakeStartStore();
  store.seedKid({ secretLabel: 'fixture-kid-secret', expiresAt: ON_TIME });
  // The first read is before the expiry, the second is at it: the grant expired inside the start.
  const instants = [EARLY, ON_TIME];
  const outcome = await service(store, {
    now: () => instants.shift() ?? ON_TIME,
  }).start({ authorization: TOKEN, subject: SUBJECT_A, idempotencyKey: START_KEY });

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'invalid_credential');
  assert.equal(outcome.reason, 'kid_expired');
  assert.deepEqual(store.owners, []);
  assert.deepEqual(store.aliases, []);
  assert.deepEqual(store.conversations, []);
});
