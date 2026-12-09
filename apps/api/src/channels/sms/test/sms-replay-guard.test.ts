import assert from 'node:assert/strict';
import test from 'node:test';

import { createInMemoryReplayGuard } from '../sms-replay-guard.js';

test('a nonce is accepted once and refused while it is remembered', async () => {
  const guard = createInMemoryReplayGuard({ ttlSeconds: 300, now: () => 1_000_000 });
  const input = { providerId: 'fixture-sms', secretId: 'secret-1', nonce: 'nonce-1', issuedAt: '2026-03-04T02:21:00.000Z' };

  assert.equal(await guard.use(input), 'first_use');
  assert.equal(await guard.use(input), 'replayed');
  assert.equal(guard.size, 1);
});

test('a nonce is forgotten once the signature window has passed', async () => {
  let nowMs = 1_000_000;
  const guard = createInMemoryReplayGuard({ ttlSeconds: 300, now: () => nowMs });
  const input = { providerId: 'fixture-sms', secretId: 'secret-1', nonce: 'nonce-1', issuedAt: '2026-03-04T02:21:00.000Z' };

  assert.equal(await guard.use(input), 'first_use');
  nowMs += 299_000;
  assert.equal(await guard.use(input), 'replayed');
  nowMs += 2_000;
  assert.equal(await guard.use(input), 'first_use');
  assert.equal(guard.size, 1);
});

test('nonces are scoped per provider secret, and the store stays bounded', async () => {
  let nowMs = 1_000_000;
  const guard = createInMemoryReplayGuard({ ttlSeconds: 300, now: () => nowMs, maxEntries: 2 });
  const base = { providerId: 'fixture-sms', nonce: 'shared', issuedAt: '2026-03-04T02:21:00.000Z' };

  assert.equal(await guard.use({ ...base, secretId: 'secret-1' }), 'first_use');
  assert.equal(await guard.use({ ...base, secretId: 'secret-2' }), 'first_use', 'a different secret is a different scope');

  nowMs += 1_000;
  await guard.use({ ...base, secretId: 'secret-3', nonce: 'nonce-3' });
  assert.ok(guard.size <= 2, 'the store evicts rather than growing without limit');
});
