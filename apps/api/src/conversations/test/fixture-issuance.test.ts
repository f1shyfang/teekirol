import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GuardFingerprintKey } from '@teekirol/guardrails';

import {
  FIXTURE_ISSUANCE_CONNECTOR_ID,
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

const COMPANY = '11111111-1111-4111-8111-111111111111';
const VERIFICATION = '22222222-2222-4222-8222-222222222222';
const ISSUE_KEY = '33333333-3333-4333-8333-333333333333';

const SCOPE = { companyId: COMPANY, verificationId: VERIFICATION, issueKey: ISSUE_KEY };
const NOW = new Date('2030-01-01T00:00:00.000Z');
const DEADLINE = new Date('2030-01-01T00:05:00.000Z');
const LATER_DEADLINE = new Date('2030-01-01T00:10:00.000Z');

const HANDLE_KEY: GuardFingerprintKey = {
  keyVersion: 'fixture-v1',
  secret: 'synthetic fixture issuance handle key material, fixture only',
};

/**
 * The provider ledger's observable behaviour, without a database: one acceptance per scoped issue
 * key — whatever verification identity a later caller claims — and an independent count of every
 * issue entry.
 */
class FakeLedger implements FixtureIssuanceLedger {
  readonly invocations: FixtureInvocationRecord[] = [];
  readonly acceptances: FixtureAcceptanceRecord[] = [];
  issueEntries = 0;
  reads = 0;
  failInvocation = false;
  failAcceptance = false;

  async appendInvocation(record: FixtureInvocationRecord): Promise<void> {
    this.issueEntries += 1;
    if (this.failInvocation) throw new Error('the fixture ledger is unreachable');
    this.invocations.push(record);
  }

  async realizeAcceptance(record: FixtureAcceptanceRecord): Promise<FixtureAcceptanceRealization> {
    if (this.failAcceptance) throw new Error('the fixture ledger is unreachable');
    const standing = this.underKey(record);
    if (standing === undefined) {
      this.acceptances.push(record);
      return { kind: 'realized', acceptance: record };
    }
    return standing.verificationId === record.verificationId
      ? { kind: 'standing', acceptance: standing }
      : { kind: 'mismatched' };
  }

  async readAcceptance(scope: FixtureAcceptanceScope): Promise<FixtureAcceptanceRecord | null> {
    this.reads += 1;
    const standing = this.underKey(scope);
    return standing !== undefined && standing.verificationId === scope.verificationId ? standing : null;
  }

  async close(): Promise<void> {
    return undefined;
  }

  /** The one row under a key, whichever verification identity it was realized for. */
  private underKey(scope: Pick<FixtureAcceptanceScope, 'companyId' | 'issueKey'>) {
    return this.acceptances.find(
      (row) => row.companyId === scope.companyId && row.issueKey === scope.issueKey,
    );
  }
}

function compose(now: () => Date = () => NOW, ledger = new FakeLedger()) {
  const connector = createFixtureIssuanceConnector({ ledger, handleKey: HANDLE_KEY, now });
  return { connector, ledger };
}

function accepted(result: FixtureIssueResult) {
  assert.equal(result.kind, 'accepted', `expected an acceptance, got ${result.kind}`);
  if (result.kind !== 'accepted') throw new Error('unreachable');
  return result;
}

function refused(result: FixtureIssueResult) {
  assert.equal(result.kind, 'refused', `expected a refusal, got ${result.kind}`);
  if (result.kind !== 'refused') throw new Error('unreachable');
  return result;
}

test('the connector is the fixture-only issuance port and offers no other operation', () => {
  const { connector } = compose();
  assert.equal(connector.connectorId, FIXTURE_ISSUANCE_CONNECTOR_ID);
  // The durable port carries the identity a prepared intent already records, so no intent metadata
  // moves when this transport takes over: the same logical fixture provider, behind a new port.
  assert.equal(FIXTURE_ISSUANCE_CONNECTOR_ID, 'verification-local-pilot');
  assert.equal(connector.adapter, 'fixture');
  assert.deepEqual(Object.keys(connector).sort(), ['adapter', 'connectorId', 'issue', 'lookup']);
});

test('an acceptance answers with the exact scope its own record carries, for an issue and for a read', async () => {
  const { connector } = compose();

  const issued = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const found = await connector.lookup(SCOPE);
  assert.equal(found.kind, 'accepted');
  if (found.kind !== 'accepted') throw new Error('unreachable');

  // A caller binds an acceptance to its own intent by comparing these, never by trusting the command
  // it sent: the provider's record is the authority for which company, verification and key it realized.
  for (const result of [issued, found]) {
    assert.equal(result.companyId, COMPANY);
    assert.equal(result.verificationId, VERIFICATION);
    assert.equal(result.issueKey, ISSUE_KEY);
  }
  // A read of another verification identity under the same key finds nothing at all.
  const other = '55555555-5555-4555-8555-555555555555';
  assert.equal((await connector.lookup({ ...SCOPE, verificationId: other })).kind, 'unknown');
});

test('a first issue counts one provider entry and commits the acceptance before answering', async () => {
  const { connector, ledger } = compose();

  const result = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));

  assert.equal(result.recovered, false);
  assert.equal(result.handle, issuanceHandle(SCOPE, HANDLE_KEY));
  assert.equal(result.acceptedAt.getTime(), NOW.getTime());
  assert.equal(result.expiresAt.getTime(), DEADLINE.getTime());
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.acceptances.length, 1);
  assert.deepEqual(
    ledger.invocations[0] === undefined ? null : { ...ledger.invocations[0], invocationId: 'set' },
    {
      invocationId: 'set',
      companyId: COMPANY,
      verificationId: VERIFICATION,
      issueKey: ISSUE_KEY,
      enteredAt: NOW,
    },
  );
});

test('a second issue under the same key counts a second entry and recovers the same acceptance', async () => {
  const later = new Date('2030-01-01T00:01:00.000Z');
  let now = NOW;
  const { connector, ledger } = compose(() => now);

  const first = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  now = later;
  const second = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));

  assert.equal(second.recovered, true);
  assert.equal(second.handle, first.handle);
  assert.equal(second.acceptedAt.getTime(), first.acceptedAt.getTime());
  assert.equal(ledger.issueEntries, 2);
  assert.equal(ledger.acceptances.length, 1);
});

test('lookup reads the exact key only: no issue call, no entry, and no claim of a new delivery', async () => {
  const clock = new Date('2030-01-01T00:02:00.000Z');
  const { connector, ledger } = compose(() => clock);

  const lookup = await connector.lookup(SCOPE);
  assert.equal(lookup.kind, 'unknown');

  const issued = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const entriesAfterIssue = ledger.issueEntries;

  const found = await connector.lookup(SCOPE);
  assert.equal(found.kind, 'accepted');
  if (found.kind !== 'accepted') throw new Error('unreachable');
  assert.equal(found.handle, issued.handle);
  assert.equal(found.acceptedAt.getTime(), issued.acceptedAt.getTime());
  assert.equal('recovered' in found, false, 'a read is not a delivery and claims no new one');
  assert.equal(ledger.issueEntries, entriesAfterIssue, 'a lookup issues nothing');
  assert.equal(ledger.acceptances.length, 1);
  assert.equal(ledger.reads, 2);
});

test('lookup of an absent key is unknown and writes nothing', async () => {
  const { connector, ledger } = compose();

  const lookup = await connector.lookup(SCOPE);

  assert.deepEqual(lookup, { kind: 'unknown', reason: 'absent' });
  assert.equal(ledger.issueEntries, 0);
  assert.equal(ledger.acceptances.length, 0);
  assert.equal(ledger.reads, 1);
});

test('lookup with an unusable scope is unknown without a read', async () => {
  const { connector, ledger } = compose();

  const lookup = await connector.lookup({ ...SCOPE, issueKey: ' ' });

  assert.deepEqual(lookup, { kind: 'unknown', reason: 'invalid_request' });
  assert.equal(ledger.reads, 0);
});

test('an issue whose deadline has already passed is refused after its entry is counted', async () => {
  const { connector, ledger } = compose();

  const result = refused(await connector.issue({ ...SCOPE, expiresAt: NOW }));

  assert.equal(result.reason, 'out_of_date');
  assert.equal(result.observedAt.getTime(), NOW.getTime());
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.acceptances.length, 0);
});

test('an unusable command is refused after its entry is counted, inventing no identifier', async () => {
  const { connector, ledger } = compose();

  const result = refused(await connector.issue({ ...SCOPE, companyId: '', expiresAt: DEADLINE }));

  assert.equal(result.reason, 'invalid_request');
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.acceptances.length, 0);
  const entry = ledger.invocations[0];
  assert.equal(entry?.companyId, null);
  assert.equal(entry?.verificationId, VERIFICATION);
  assert.equal(entry?.issueKey, ISSUE_KEY);
});

test('an undatable deadline is refused as unusable, not accepted', async () => {
  const { connector, ledger } = compose();

  const result = refused(await connector.issue({ ...SCOPE, expiresAt: new Date('not-a-date') }));

  assert.equal(result.reason, 'invalid_request');
  assert.equal(ledger.acceptances.length, 0);
});

test('a key already accepted under another deadline is a conflict and is not rewritten', async () => {
  const { connector, ledger } = compose();

  accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const second = refused(await connector.issue({ ...SCOPE, expiresAt: LATER_DEADLINE }));

  assert.equal(second.reason, 'conflict');
  assert.equal(ledger.issueEntries, 2);
  assert.equal(ledger.acceptances.length, 1);
  assert.equal(ledger.acceptances[0]?.expiresAt.getTime(), DEADLINE.getTime());
});

test('a key realized for another verification identity is a mismatch, never a second acceptance', async () => {
  const other = '55555555-5555-4555-8555-555555555555';
  const { connector, ledger } = compose();

  const first = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const second = refused(await connector.issue({ ...SCOPE, verificationId: other, expiresAt: DEADLINE }));

  assert.equal(second.reason, 'binding_mismatch');
  assert.equal(ledger.issueEntries, 2, 'the refusing call still counted its entry');
  assert.equal(ledger.acceptances.length, 1, 'one tenant and issue key hold one realization');
  assert.equal(ledger.acceptances[0]?.verificationId, VERIFICATION, 'the standing binding is not rewritten');

  // A read matches tenant, issue key and the exact verification: the other identity finds nothing,
  // and the realized binding is still the one and only acceptance.
  assert.deepEqual(await connector.lookup({ ...SCOPE, verificationId: other }), {
    kind: 'unknown',
    reason: 'absent',
  });
  const standing = await connector.lookup(SCOPE);
  assert.equal(standing.kind === 'accepted' ? standing.handle : null, first.handle);
  assert.equal(ledger.acceptances.length, 1);
});

test('the acceptance instant is sampled after the entry commits, so slow ledger I/O cannot start out-of-date work', async () => {
  const entryInstant = new Date('2030-01-01T00:00:00.000Z');
  const acceptanceInstant = new Date('2030-01-01T00:05:00.000Z');
  const instants = [entryInstant, acceptanceInstant];
  let next = 0;

  // The ledger is the slow, independent effect: the injected clock moves while the entry commits.
  const ledger = new FakeLedger();
  const append = ledger.appendInvocation.bind(ledger);
  ledger.appendInvocation = async (record) => {
    await append(record);
    next = 1;
  };
  const connector = createFixtureIssuanceConnector({
    ledger,
    handleKey: HANDLE_KEY,
    now: () => instants[Math.min(next, instants.length - 1)] as Date,
  });

  // The deadline was open when the entry was recorded and closed by the instant the acceptance
  // would have been realized. It is refused, and the entry it counted keeps its own instant.
  const late = refused(await connector.issue({ ...SCOPE, expiresAt: acceptanceInstant }));
  assert.equal(late.reason, 'out_of_date');
  assert.equal(late.observedAt.getTime(), acceptanceInstant.getTime());
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.acceptances.length, 0);
  assert.equal(ledger.invocations[0]?.enteredAt.getTime(), entryInstant.getTime());

  // An issue that is still open is accepted at the re-sampled instant, not at its entry instant.
  const open = accepted(await connector.issue({ ...SCOPE, expiresAt: LATER_DEADLINE }));
  assert.equal(open.acceptedAt.getTime(), acceptanceInstant.getTime());
});

test('only canonical server UUIDs are bound, and an unusable slot is null in the counted entry', async () => {
  const { connector, ledger } = compose();

  const result = refused(
    // The same identifier in another spelling is not the identity the server issued.
    await connector.issue({ ...SCOPE, issueKey: '33333333-3333-4333-8333-33333333333A', expiresAt: DEADLINE }),
  );

  assert.equal(result.reason, 'invalid_request');
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.invocations[0]?.issueKey, null, 'no identifier is invented for the slot');
  assert.equal(ledger.invocations[0]?.companyId, COMPANY);
  assert.equal(ledger.acceptances.length, 0);
});

test('a ledger that cannot record the entry makes the issue unknown and claims nothing', async () => {
  const { connector, ledger } = compose();
  ledger.failInvocation = true;

  const result = await connector.issue({ ...SCOPE, expiresAt: DEADLINE });

  assert.deepEqual(result, { kind: 'unknown', reason: 'ledger_unavailable', observedAt: NOW });
  assert.equal(ledger.acceptances.length, 0);
});

test('a ledger that cannot commit the acceptance makes the issue unknown and claims nothing', async () => {
  const { connector, ledger } = compose();
  ledger.failAcceptance = true;

  const result = await connector.issue({ ...SCOPE, expiresAt: DEADLINE });

  assert.deepEqual(result, { kind: 'unknown', reason: 'ledger_unavailable', observedAt: NOW });
  assert.equal(ledger.issueEntries, 1);
  assert.equal(ledger.acceptances.length, 0);
});

test('a failed lookup is unknown, never an acceptance', async () => {
  const ledger = new FakeLedger();
  ledger.readAcceptance = async () => {
    throw new Error('the fixture ledger is unreachable');
  };
  const connector = createFixtureIssuanceConnector({ ledger, handleKey: HANDLE_KEY, now: () => NOW });

  assert.deepEqual(await connector.lookup(SCOPE), { kind: 'unknown', reason: 'ledger_unavailable' });
});

test('the handle is stable across instances, scopes and key material, and reveals no binding', async () => {
  const clock = new Date('2030-01-01T00:03:00.000Z');
  const one = compose(() => clock);
  const two = compose(() => clock, one.ledger);

  const first = accepted(await one.connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const again = accepted(await one.connector.issue({ ...SCOPE, expiresAt: DEADLINE }));
  const restarted = await two.connector.lookup(SCOPE);
  const differentKey = issuanceHandle(SCOPE, { keyVersion: 'fixture-v1', secret: 'other synthetic key material' });
  const differentScope = issuanceHandle(
    { ...SCOPE, issueKey: '44444444-4444-4444-8444-444444444444' },
    HANDLE_KEY,
  );

  assert.equal(again.handle, first.handle);
  assert.equal(restarted.kind === 'accepted' ? restarted.handle : null, first.handle);
  assert.notEqual(differentKey, first.handle);
  assert.notEqual(differentScope, first.handle);
  assert.match(first.handle, /^fxh_[A-Za-z0-9_-]{43}$/);
  for (const value of [COMPANY, VERIFICATION, ISSUE_KEY, DEADLINE.toISOString(), HANDLE_KEY.secret]) {
    assert.equal(first.handle.includes(value), false, 'the handle is opaque');
  }
});

test('the acceptance record holds no handle, proof, contact, subject or request', async () => {
  const { connector, ledger } = compose();
  const issued = accepted(await connector.issue({ ...SCOPE, expiresAt: DEADLINE }));

  const stored = ledger.acceptances[0];
  assert.deepEqual(Object.keys(stored ?? {}).sort(), [
    'acceptedAt',
    'companyId',
    'expiresAt',
    'issueKey',
    'verificationId',
  ]);
  const serialized = JSON.stringify(stored);
  for (const forbidden of [issued.handle, HANDLE_KEY.secret, 'response', 'code', 'contact', 'subject', 'request']) {
    assert.equal(serialized.includes(forbidden), false, 'the ledger stores only identifiers and instants');
  }
});
