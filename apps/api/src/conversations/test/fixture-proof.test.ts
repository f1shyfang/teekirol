import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GuardFingerprintKey } from '@teekirol/guardrails';

import {
  createFixtureIssuanceConnector,
  issuanceHandle,
  type FixtureIssueResult,
} from '../fixture-issuance.js';
import type {
  FixtureAcceptanceRealization,
  FixtureAcceptanceRecord,
  FixtureAcceptanceScope,
  FixtureInvocationRecord,
  FixtureIssuanceLedger,
} from '../fixture-issuance-ledger.js';
import {
  FIXTURE_PROOF_CONNECTOR_ID,
  createFixtureProofConnector,
  type FixtureProofCheckResult,
  type FixtureProofResultLookup,
} from '../fixture-proof.js';
import {
  FIXTURE_PROOF_LEDGER_VARIABLE,
  createPostgresFixtureProofLedger,
  type FixtureProofInvocationRecord,
  type FixtureProofLedger,
  type FixtureProofRealization,
  type FixtureProofResultRecord,
  type FixtureProofScope,
} from '../fixture-proof-ledger.js';
import { FIXTURE_LEDGER_VARIABLE } from '../fixture-issuance-ledger.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const VERIFICATION = '22222222-2222-4222-8222-222222222222';
const ISSUE_KEY = '33333333-3333-4333-8333-333333333333';
const OTHER_VERIFICATION = '55555555-5555-4555-8555-555555555555';
const CORRELATION = '66666666-6666-4666-8666-666666666666';
const OTHER_CORRELATION = '77777777-7777-4777-8777-777777777777';

const SCOPE = { companyId: COMPANY, verificationId: VERIFICATION, issueKey: ISSUE_KEY };
const NOW = new Date('2030-01-01T00:00:00.000Z');
const DEADLINE = new Date('2030-01-01T00:05:00.000Z');

/** The one trusted local fixture answer this port is composed with. Never printed by a test. */
const FIXTURE_ANSWER = '271828';

const HANDLE_KEY: GuardFingerprintKey = {
  keyVersion: 'fixture-v1',
  secret: 'synthetic fixture issuance handle key material, fixture only',
};

/**
 * The provider's issuance ledger, without a database: the one acceptance per scoped issue key the
 * real fixture issuance connector realizes.
 */
class FakeIssuanceLedger implements FixtureIssuanceLedger {
  readonly acceptances: FixtureAcceptanceRecord[] = [];

  async appendInvocation(): Promise<void> {
    // The issuance entry count is not what this phase observes; the real connector still commits it.
    return undefined;
  }

  async realizeAcceptance(record: FixtureAcceptanceRecord): Promise<FixtureAcceptanceRealization> {
    const standing = this.acceptances.find(
      (row) => row.companyId === record.companyId && row.issueKey === record.issueKey,
    );
    if (standing === undefined) {
      this.acceptances.push(record);
      return { kind: 'realized', acceptance: record };
    }
    return standing.verificationId === record.verificationId
      ? { kind: 'standing', acceptance: standing }
      : { kind: 'mismatched' };
  }

  async readAcceptance(scope: FixtureAcceptanceScope): Promise<FixtureAcceptanceRecord | null> {
    const standing = this.acceptances.find(
      (row) => row.companyId === scope.companyId && row.issueKey === scope.issueKey,
    );
    return standing !== undefined && standing.verificationId === scope.verificationId ? standing : null;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

/**
 * The provider's proof ledger, without a database: one verdict per exact scope and correlation, and an
 * independent count of every check entry.
 */
class FakeProofLedger implements FixtureProofLedger {
  readonly invocations: FixtureProofInvocationRecord[] = [];
  readonly results: FixtureProofResultRecord[] = [];
  entries = 0;
  reads = 0;
  failInvocation = false;
  failResult = false;

  async appendInvocation(record: FixtureProofInvocationRecord): Promise<void> {
    this.entries += 1;
    if (this.failInvocation) throw new Error('the fixture ledger is unreachable');
    this.invocations.push(record);
  }

  async recordResult(record: FixtureProofResultRecord): Promise<FixtureProofRealization> {
    if (this.failResult) throw new Error('the fixture ledger is unreachable');
    // The correlation is the identity of one counted reservation: a duplicate under it realizes no
    // second check, whatever scope it names.
    const standing = this.results.find((row) => row.correlation === record.correlation);
    if (standing !== undefined) return { kind: 'standing', result: standing };
    this.results.push(record);
    return { kind: 'realized', result: record };
  }

  async readResult(scope: FixtureProofScope): Promise<FixtureProofResultRecord | null> {
    this.reads += 1;
    return this.results.find((row) => sameScope(row, scope)) ?? null;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function sameScope(left: FixtureProofScope, right: FixtureProofScope): boolean {
  return (
    left.companyId === right.companyId &&
    left.verificationId === right.verificationId &&
    left.issueKey === right.issueKey &&
    left.correlation === right.correlation
  );
}

/**
 * The provider's issuance read, without a database, with a hook that can move the injected clock.
 *
 * The connector awaits this read before it decides anything, so a test can make the lookup the slow
 * step and observe that the deadline is judged after it answered.
 */
class SlowIssuanceLedger extends FakeIssuanceLedger {
  onRead: () => void = () => undefined;

  override async readAcceptance(
    scope: FixtureAcceptanceScope,
  ): Promise<FixtureAcceptanceRecord | null> {
    this.onRead();
    return super.readAcceptance(scope);
  }
}

function compose(now: () => Date = () => NOW) {
  const issuanceLedger = new FakeIssuanceLedger();
  const issuance = createFixtureIssuanceConnector({ ledger: issuanceLedger, handleKey: HANDLE_KEY, now });
  const ledger = new FakeProofLedger();
  const connector = createFixtureProofConnector({
    ledger,
    issuance: issuanceLedger,
    handleKey: HANDLE_KEY,
    answer: FIXTURE_ANSWER,
    now,
  });
  return { connector, ledger, issuance, issuanceLedger };
}

/** One real, previously accepted fixture issuance, as the provider's own record answers it. */
async function accepted(issuance: ReturnType<typeof createFixtureIssuanceConnector>) {
  const issued: FixtureIssueResult = await issuance.issue({ ...SCOPE, expiresAt: DEADLINE });
  assert.equal(issued.kind, 'accepted', `expected an acceptance, got ${issued.kind}`);
  if (issued.kind !== 'accepted') throw new Error('unreachable');
  return issued;
}

function checkedResult(result: FixtureProofCheckResult) {
  assert.equal(result.kind, 'checked', `expected a verdict, got ${result.kind}`);
  if (result.kind !== 'checked') throw new Error('unreachable');
  return result;
}

function refused(result: FixtureProofCheckResult) {
  assert.equal(result.kind, 'refused', `expected a refusal, got ${result.kind}`);
  if (result.kind !== 'refused') throw new Error('unreachable');
  return result;
}

function found(result: FixtureProofResultLookup) {
  assert.equal(result.kind, 'found', `expected a verdict, got ${result.kind}`);
  if (result.kind !== 'found') throw new Error('unreachable');
  return result;
}

test('the connector is the fixture-only proof port and offers a check plus a read-only result read', () => {
  const { connector } = compose();

  assert.equal(connector.connectorId, FIXTURE_PROOF_CONNECTOR_ID);
  // The durable proof port carries the identity of the one fixture provider this deployment records,
  // and of its issuance port: one provider, two durable seams.
  assert.equal(FIXTURE_PROOF_CONNECTOR_ID, 'verification-local-pilot');
  assert.equal(connector.adapter, 'fixture');
  assert.deepEqual(Object.keys(connector).sort(), ['adapter', 'check', 'connectorId', 'lookupResult']);
});

test('the correct answer for the real accepted issuance realizes one matched, typed verdict', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  const verdict = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(verdict.outcome, 'matched');
  assert.equal(verdict.realized, true);
  // A caller binds the verdict to its own slot by comparing these, never by trusting the command.
  assert.equal(verdict.companyId, COMPANY);
  assert.equal(verdict.verificationId, VERIFICATION);
  assert.equal(verdict.issueKey, ISSUE_KEY);
  assert.equal(verdict.correlation, CORRELATION);
  assert.equal(verdict.observedAt.getTime(), NOW.getTime());
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.results.length, 1);
  // The supplied proof is compared, never stored: the row is the opaque scope and the verdict.
  assert.deepEqual(Object.keys(ledger.results[0] ?? {}).sort(), [
    'companyId',
    'correlation',
    'issueKey',
    'observedAt',
    'outcome',
    'verificationId',
  ]);
});

test('an incorrect answer is a persisted mismatch, and the check is still counted', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  const verdict = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: '000000',
    }),
  );

  assert.equal(verdict.outcome, 'mismatched');
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.results[0]?.outcome, 'mismatched');
});

test('a repeated observation answers the standing verdict and realizes no second check', async () => {
  const later = new Date('2030-01-01T00:01:00.000Z');
  let now = NOW;
  const { connector, ledger, issuance } = compose(() => now);
  const issued = await accepted(issuance);

  const first = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  now = later;
  const repeat = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(repeat.realized, false, 'the duplicate observation realized no second check');
  assert.equal(repeat.outcome, 'matched');
  assert.equal(repeat.observedAt.getTime(), first.observedAt.getTime(), 'the verdict is immutable');
  assert.equal(ledger.entries, 2, 'each actual entry stays independently counted');
  assert.equal(ledger.results.length, 1);

  // A duplicate that carries another answer still answers the standing verdict: a duplicate cannot
  // re-decide a realized check, and it cannot present its own answer's outcome as the result.
  const contradictory = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: '000000',
    }),
  );
  assert.equal(contradictory.outcome, 'matched');
  assert.equal(contradictory.realized, false);
  assert.equal(ledger.entries, 3);
  assert.equal(ledger.results.length, 1);
});

test('a distinct precommitted correlation is its own counted check with its own verdict', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  const first = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );
  const second = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: OTHER_CORRELATION,
      expectedHandle: issued.handle,
      answer: '000000',
    }),
  );

  assert.equal(first.outcome, 'matched');
  assert.equal(second.outcome, 'mismatched');
  assert.equal(second.realized, true);
  assert.equal(second.correlation, OTHER_CORRELATION);
  assert.equal(ledger.entries, 2);
  assert.equal(ledger.results.length, 2, 'one verdict per reservation, not one per challenge');
});

test('the read-only result lookup answers the typed verdict, writes nothing and checks nothing', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  assert.deepEqual(await connector.lookupResult({ ...SCOPE, correlation: CORRELATION }), {
    kind: 'unknown',
    reason: 'absent',
  });

  await connector.check({
    ...SCOPE,
    correlation: CORRELATION,
    expectedHandle: issued.handle,
    answer: '000000',
  });
  const entries = ledger.entries;
  const reads = ledger.reads;

  // No proof argument is passed, and none is consulted: the read is the persisted verdict.
  const read = found(await connector.lookupResult({ ...SCOPE, correlation: CORRELATION }));
  assert.equal(read.outcome, 'mismatched');
  assert.equal(read.correlation, CORRELATION);
  assert.equal(read.observedAt.getTime(), NOW.getTime());
  assert.equal(ledger.entries, entries, 'a read checks nothing and counts no entry');
  assert.equal(ledger.results.length, 1, 'a read realizes no verdict');
  assert.equal(ledger.reads, reads + 1, 'a read is a plain read of the typed verdict');
});

test('a check at the slot deadline is refused after its entry is counted, and no verdict exists', async () => {
  let now = new Date('2030-01-01T00:04:59.000Z');
  const { connector, ledger, issuance } = compose(() => now);
  const issued = await accepted(issuance);
  const entriesAfterIssue = ledger.entries;

  // Ordinary deadline behaviour: one second before it, the slot is still checked.
  const open = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );
  assert.equal(open.outcome, 'matched');

  // At the deadline the slot is out of date: refused after its entry was counted, never checked.
  now = DEADLINE;
  const late = refused(
    await connector.check({
      ...SCOPE,
      correlation: OTHER_CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );
  assert.equal(late.reason, 'out_of_date');
  assert.equal(late.observedAt.getTime(), DEADLINE.getTime());
  assert.equal(ledger.entries, entriesAfterIssue + 2);
  assert.equal(ledger.results.length, 1, 'an out-of-date slot realizes no verdict');
  assert.deepEqual(await connector.lookupResult({ ...SCOPE, correlation: OTHER_CORRELATION }), {
    kind: 'unknown',
    reason: 'absent',
  });
});

test('the verdict instant is sampled after the entry commits, so slow ledger I/O cannot check an expired slot', async () => {
  const entryInstant = new Date('2030-01-01T00:04:00.000Z');
  const verdictInstant = new Date('2030-01-01T00:05:00.000Z');
  const instants = [entryInstant, verdictInstant];
  let next = 0;

  const issuanceLedger = new FakeIssuanceLedger();
  const issuance = createFixtureIssuanceConnector({ ledger: issuanceLedger, handleKey: HANDLE_KEY, now: () => NOW });
  const issued = await accepted(issuance);

  // The ledger is the slow, independent effect: the injected clock moves while the entry commits.
  const ledger = new FakeProofLedger();
  const append = ledger.appendInvocation.bind(ledger);
  ledger.appendInvocation = async (record) => {
    await append(record);
    next = 1;
  };
  const connector = createFixtureProofConnector({
    ledger,
    issuance: issuanceLedger,
    handleKey: HANDLE_KEY,
    answer: FIXTURE_ANSWER,
    now: () => instants[Math.min(next, instants.length - 1)] as Date,
  });

  const late = refused(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(late.reason, 'out_of_date');
  assert.equal(late.observedAt.getTime(), verdictInstant.getTime());
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.results.length, 0);
  assert.equal(ledger.invocations[0]?.enteredAt.getTime(), entryInstant.getTime());
});

test('a trusted precommitted slot deadline caps the issuance deadline', async () => {
  // The issuance was accepted under a later deadline, but the slot was counted under an earlier one.
  // The earlier bound wins: at its own deadline the check is refused although the issue is still open.
  let now = new Date('2030-01-01T00:04:30.000Z');
  const { connector, ledger, issuance } = compose(() => now);
  const issued = await accepted(issuance);
  const entriesAfterIssue = ledger.entries;
  const slotDeadline = new Date('2030-01-01T00:04:30.000Z');
  assert.ok(slotDeadline.getTime() < DEADLINE.getTime(), 'the test slot deadline is the earlier one');

  const late = refused(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
      slotDeadline,
    }),
  );

  assert.equal(late.reason, 'out_of_date');
  assert.equal(late.observedAt.getTime(), slotDeadline.getTime());
  assert.equal(ledger.entries, entriesAfterIssue + 1, 'the entry is counted before the refusal');
  assert.equal(ledger.results.length, 0, 'an out-of-date slot realizes no verdict');

  // One second before its own deadline the same slot is still checked under the same bounds.
  now = new Date('2030-01-01T00:04:29.000Z');
  const open = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
      slotDeadline,
    }),
  );
  assert.equal(open.outcome, 'matched');
});

test('the decision clock is sampled after the issuance lookup answers', async () => {
  const issuanceLedger = new SlowIssuanceLedger();
  const issuance = createFixtureIssuanceConnector({ ledger: issuanceLedger, handleKey: HANDLE_KEY, now: () => NOW });
  const issued = await accepted(issuance);

  // The lookup is the slow, independent step: the injected clock reaches the deadline while it runs,
  // after the entry was already counted.
  let now = new Date('2030-01-01T00:04:00.000Z');
  issuanceLedger.onRead = () => {
    now = DEADLINE;
  };
  const ledger = new FakeProofLedger();
  const connector = createFixtureProofConnector({
    ledger,
    issuance: issuanceLedger,
    handleKey: HANDLE_KEY,
    answer: FIXTURE_ANSWER,
    now: () => now,
  });

  const late = refused(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(late.reason, 'out_of_date');
  assert.equal(late.observedAt.getTime(), DEADLINE.getTime());
  assert.equal(ledger.entries, 1, 'the entry was counted before the lookup was awaited');
  assert.equal(ledger.invocations[0]?.enteredAt.getTime(), new Date('2030-01-01T00:04:00.000Z').getTime());
  assert.equal(ledger.results.length, 0, 'a lookup that answers after the deadline realizes no verdict');
});

test('a scope with no standing acceptance is refused without checking anything', async () => {
  const { connector, ledger } = compose();

  const result = refused(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: 'fxh_anything',
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(result.reason, 'unknown_slot');
  assert.equal(ledger.entries, 1, 'the refusing entry is still counted');
  assert.equal(ledger.results.length, 0);
  assert.deepEqual(await connector.lookupResult({ ...SCOPE, correlation: CORRELATION }), {
    kind: 'unknown',
    reason: 'absent',
  });
});

test('a slot precommitted for another verification identity is not this check\'s slot', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  const result = refused(
    await connector.check({
      ...SCOPE,
      verificationId: OTHER_VERIFICATION,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(result.reason, 'unknown_slot');
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.results.length, 0);
});

test('a handle that is not this issuance\'s stable handle is refused, and no answer is checked', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);
  const otherScopeHandle = issuanceHandle(
    { ...SCOPE, issueKey: '44444444-4444-4444-8444-444444444444' },
    HANDLE_KEY,
  );

  for (const expectedHandle of [otherScopeHandle, issued.handle.slice(0, -1), '']) {
    const result = refused(
      await connector.check({
        ...SCOPE,
        correlation: CORRELATION,
        expectedHandle,
        answer: FIXTURE_ANSWER,
      }),
    );
    assert.equal(result.reason, 'handle_mismatch');
  }
  assert.equal(ledger.entries, 3);
  assert.equal(ledger.results.length, 0, 'a mismatched handle realizes no verdict');
});

test('an unusable correlation is refused after its entry is counted, inventing no identifier', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  const result = refused(
    // The same opaque value in another spelling is not a correlation the server generated.
    await connector.check({
      ...SCOPE,
      correlation: `${CORRELATION.slice(0, -1)}A`,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );

  assert.equal(result.reason, 'invalid_request');
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.invocations[0]?.correlation, null, 'no correlation is invented for the slot');
  assert.equal(ledger.invocations[0]?.issueKey, ISSUE_KEY);
  assert.equal(ledger.results.length, 0);
});

test('an unusable read scope asks the ledger nothing', async () => {
  const { connector, ledger } = compose();

  assert.deepEqual(await connector.lookupResult({ ...SCOPE, correlation: ' ' }), {
    kind: 'unknown',
    reason: 'invalid_request',
  });
  assert.equal(ledger.reads, 0);
});

test('a ledger that cannot record the entry makes the check unknown and claims nothing', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);
  ledger.failInvocation = true;

  const result = await connector.check({
    ...SCOPE,
    correlation: CORRELATION,
    expectedHandle: issued.handle,
    answer: FIXTURE_ANSWER,
  });

  assert.deepEqual(result, { kind: 'unknown', reason: 'ledger_unavailable', observedAt: NOW });
  assert.equal(ledger.results.length, 0);
});

test('a ledger that cannot commit the verdict makes the check unknown and claims nothing', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);
  ledger.failResult = true;

  const result = await connector.check({
    ...SCOPE,
    correlation: CORRELATION,
    expectedHandle: issued.handle,
    answer: FIXTURE_ANSWER,
  });

  assert.deepEqual(result, { kind: 'unknown', reason: 'ledger_unavailable', observedAt: NOW });
  assert.equal(ledger.entries, 1);
  assert.equal(ledger.results.length, 0);
});

test('a failed result read is unknown, never a verdict', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);
  ledger.readResult = async () => {
    throw new Error('the fixture ledger is unreachable');
  };

  assert.deepEqual(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
    { kind: 'unknown', reason: 'ledger_unavailable', observedAt: NOW },
  );
  assert.deepEqual(await connector.lookupResult({ ...SCOPE, correlation: CORRELATION }), {
    kind: 'unknown',
    reason: 'ledger_unavailable',
  });
});

test('the stored verdict holds no answer, hash, handle, contact, subject or request', async () => {
  const { connector, ledger, issuance } = compose();
  const issued = await accepted(issuance);

  await connector.check({
    ...SCOPE,
    correlation: CORRELATION,
    expectedHandle: issued.handle,
    answer: FIXTURE_ANSWER,
  });

  const serialized = JSON.stringify(ledger.results[0]);
  for (const forbidden of [
    FIXTURE_ANSWER,
    issued.handle,
    HANDLE_KEY.secret,
    'answer',
    'hash',
    'subject',
    'contact',
    'credential',
    'request',
    'handle',
  ]) {
    assert.equal(serialized.includes(forbidden), false, 'the ledger stores only scope, correlation, verdict and instant');
  }
  // Nothing this port answers carries the answer, its hash or the handle either.
  const verdict = checkedResult(
    await connector.check({
      ...SCOPE,
      correlation: CORRELATION,
      expectedHandle: issued.handle,
      answer: FIXTURE_ANSWER,
    }),
  );
  const answered = JSON.stringify(verdict);
  for (const forbidden of [FIXTURE_ANSWER, issued.handle, 'handle', 'answer']) {
    assert.equal(answered.includes(forbidden), false);
  }
});

test('the proof ledger stays in the fixture provider\'s own database and opens nothing on construction', async () => {
  assert.equal(FIXTURE_PROOF_LEDGER_VARIABLE, FIXTURE_LEDGER_VARIABLE);
  assert.equal(FIXTURE_PROOF_LEDGER_VARIABLE, 'CONVERSATIONS_FIXTURE_LEDGER_DSN');

  const application = 'teekirol_app';
  // The provider's records are never the application's rows: the same database is refused.
  assert.throws(
    () =>
      createPostgresFixtureProofLedger({
        dsn: 'postgresql://postgres:postgres@127.0.0.1:5432/teekirol_app',
        applicationDatabase: application,
      }),
    /must name a database other than the application's/,
  );
  assert.throws(
    () =>
      createPostgresFixtureProofLedger({
        dsn: 'postgresql://postgres:postgres@db.example.com:5432/teekirol_fixture_ledger',
        applicationDatabase: application,
      }),
    /must point at loopback PostgreSQL/,
  );
  assert.throws(
    () =>
      createPostgresFixtureProofLedger({
        dsn: 'postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger?options=-c%20search_path%3Dpublic',
        applicationDatabase: application,
      }),
    /must carry no query or fragment/,
  );
  assert.throws(
    () => createPostgresFixtureProofLedger({ dsn: '', applicationDatabase: application }),
    /is required/,
  );
  assert.throws(
    () =>
      createPostgresFixtureProofLedger({
        dsn: 'postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger',
        applicationDatabase: ' ',
      }),
    /the application database is required/,
  );

  // A usable configuration constructs a ledger without connecting: the client is created on the first
  // statement, so a composition that never checks never opens a connection.
  const ledger = createPostgresFixtureProofLedger({
    dsn: 'postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger',
    applicationDatabase: application,
  });
  await ledger.close();
});
