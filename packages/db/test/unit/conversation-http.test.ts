/**
 * Unit checks for the request-budget contract, without a database.
 *
 * The relation's columns, checks, index and foreign key are checked against a real PostgreSQL database
 * by the migration suite, and the lock-and-increment path is exercised against real transactions there
 * too. What is decided here is the part this package settles in TypeScript before it touches a row: the
 * closed group set and its ceilings, the fixed window an instant belongs to, the whole `Retry-After`
 * seconds a refusal reports, the joint principal/subject decision, and the fact that a bucket can only
 * be keyed by a retained HMAC rather than by a subject.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HTTP_BUDGET_CEILINGS,
  HTTP_BUDGET_GROUPS,
  HTTP_BUDGET_WINDOW_MS,
  MAX_HTTP_BUDGET_SUBJECT_DIGESTS,
  decideHttpBudget,
  httpBudgetRetryAfterSeconds,
  httpBudgetWindowStart,
  isHttpBudgetGroup,
  normalizeSubjectDigests,
} from '../../src/repositories/conversation-http.js';

/** A retained lowercase hex SHA-256 HMAC, as the keyring spells one. */
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

test('the supported groups are the closed set start, proof and general', () => {
  assert.deepEqual([...HTTP_BUDGET_GROUPS], ['start', 'proof', 'general']);
  for (const group of HTTP_BUDGET_GROUPS) assert.equal(isHttpBudgetGroup(group), true);
  for (const value of ['Start', 'starts', '', 'admin', null, undefined, 1, {}]) {
    assert.equal(isHttpBudgetGroup(value), false);
  }
});

test('every group keeps a principal ceiling above its subject ceiling, so polling is not cut off', () => {
  for (const group of HTTP_BUDGET_GROUPS) {
    const ceiling = HTTP_BUDGET_CEILINGS[group];
    assert.ok(Number.isInteger(ceiling.principal) && ceiling.principal > 0, group);
    assert.ok(Number.isInteger(ceiling.subject) && ceiling.subject > 0, group);
    assert.ok(ceiling.principal > ceiling.subject, group);
  }
});

test('a window is one whole minute of the epoch and the boundary opens the new window', () => {
  const aligned = Date.UTC(2026, 11, 17, 9, 5, 0, 0);
  assert.equal(httpBudgetWindowStart(new Date(aligned)).getTime(), aligned);
  assert.equal(httpBudgetWindowStart(new Date(aligned + 1)).getTime(), aligned);
  assert.equal(httpBudgetWindowStart(new Date(aligned + 59_999)).getTime(), aligned);
  assert.equal(httpBudgetWindowStart(new Date(aligned + 60_000)).getTime(), aligned + HTTP_BUDGET_WINDOW_MS);
  // The window is a whole number of seconds of the epoch, which the relation's check also requires.
  assert.equal(httpBudgetWindowStart(new Date(aligned + 30_000)).getTime() % 60_000, 0);
});

test('a refusal reports whole seconds that never exceed one window and are never zero', () => {
  const aligned = Date.UTC(2026, 11, 17, 9, 5, 0, 0);
  const windowStart = httpBudgetWindowStart(new Date(aligned));
  assert.equal(httpBudgetRetryAfterSeconds(new Date(aligned), windowStart), 60);
  assert.equal(httpBudgetRetryAfterSeconds(new Date(aligned + 1), windowStart), 60);
  assert.equal(httpBudgetRetryAfterSeconds(new Date(aligned + 30_000), windowStart), 30);
  assert.equal(httpBudgetRetryAfterSeconds(new Date(aligned + 30_500), windowStart), 30);
  assert.equal(httpBudgetRetryAfterSeconds(new Date(aligned + 59_500), windowStart), 1);
  for (const offset of [0, 1, 999, 30_000, 59_999]) {
    const seconds = httpBudgetRetryAfterSeconds(new Date(aligned + offset), windowStart);
    assert.ok(Number.isInteger(seconds), String(offset));
    assert.ok(seconds >= 1 && seconds <= HTTP_BUDGET_WINDOW_MS / 1000, String(offset));
  }
});

test('the joint decision allows while both buckets have room and names the bucket that is full', () => {
  const { principal, subject } = HTTP_BUDGET_CEILINGS.start;
  assert.deepEqual(decideHttpBudget({ group: 'start', principalConsumed: 0, subjectConsumed: 0 }), {
    kind: 'allowed',
    principalRemaining: principal - 1,
    subjectRemaining: subject - 1,
  });
  // A principal-only spend reports no subject remainder rather than a fabricated one.
  assert.deepEqual(decideHttpBudget({ group: 'start', principalConsumed: 7, subjectConsumed: null }), {
    kind: 'allowed',
    principalRemaining: principal - 8,
    subjectRemaining: null,
  });
  // The last permitted unit of each bucket is still allowed, and the next one is not.
  assert.equal(
    decideHttpBudget({ group: 'start', principalConsumed: principal - 1, subjectConsumed: 0 }).kind,
    'allowed',
  );
  assert.deepEqual(decideHttpBudget({ group: 'start', principalConsumed: principal, subjectConsumed: 0 }), {
    kind: 'limited',
    scope: 'principal',
  });
  assert.equal(
    decideHttpBudget({ group: 'start', principalConsumed: 0, subjectConsumed: subject - 1 }).kind,
    'allowed',
  );
  assert.deepEqual(decideHttpBudget({ group: 'start', principalConsumed: 0, subjectConsumed: subject }), {
    kind: 'limited',
    scope: 'subject',
  });
  // The principal is decided first, so a full principal never reports a subject refusal.
  assert.deepEqual(decideHttpBudget({ group: 'proof', principalConsumed: 999, subjectConsumed: 999 }), {
    kind: 'limited',
    scope: 'principal',
  });
});

test('each group is decided by its own recorded ceiling, not by a caller-supplied limit', () => {
  for (const group of HTTP_BUDGET_GROUPS) {
    const ceiling = HTTP_BUDGET_CEILINGS[group];
    assert.equal(decideHttpBudget({ group, principalConsumed: ceiling.principal - 1, subjectConsumed: 0 }).kind, 'allowed');
    assert.deepEqual(decideHttpBudget({ group, principalConsumed: ceiling.principal, subjectConsumed: 0 }), {
      kind: 'limited',
      scope: 'principal',
    });
    assert.deepEqual(decideHttpBudget({ group, principalConsumed: 0, subjectConsumed: ceiling.subject }), {
      kind: 'limited',
      scope: 'subject',
    });
  }
});

test('a subject is spent under its retained digests, order independent and counted once each', () => {
  assert.deepEqual(normalizeSubjectDigests([]), []);
  assert.deepEqual(normalizeSubjectDigests([OTHER_DIGEST, DIGEST, OTHER_DIGEST]), [
    DIGEST,
    OTHER_DIGEST,
  ]);
  assert.deepEqual(normalizeSubjectDigests([DIGEST]), normalizeSubjectDigests([DIGEST]));
});

test('a value that is not a retained HMAC is refused, so no subject or token becomes a bucket key', () => {
  for (const value of [
    // A raw subject, a token, an upper-case or truncated digest, and the empty principal key.
    'subject-7f3c',
    'Bearer abc.def.ghi',
    DIGEST.toUpperCase(),
    DIGEST.slice(0, 63),
    `${DIGEST}0`,
    '',
  ]) {
    assert.throws(() => normalizeSubjectDigests([value]), /retained lowercase hex HMAC/);
  }
  // The refused value is reported as a count, never echoed back.
  assert.throws(
    () => normalizeSubjectDigests([DIGEST, 'subject-7f3c']),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details ?? {};
      assert.equal(details.presented, 2);
      assert.equal(JSON.stringify(details).includes('subject-7f3c'), false);
      return true;
    },
  );
});

test('a longer list than a ring has retained versions is not one subject and is refused', () => {
  const digests = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(64));
  assert.equal(normalizeSubjectDigests(digests).length, MAX_HTTP_BUDGET_SUBJECT_DIGESTS);
  const tooMany = ['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(64));
  assert.throws(() => normalizeSubjectDigests(tooMany), /bounded set of retained subject digests/);
});
