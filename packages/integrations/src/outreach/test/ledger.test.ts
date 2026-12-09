import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_QUESTION,
  sha256Hex,
  type OutreachSendRequest,
} from '@teekirol/shared-types';

import {
  outreachRequestDigest,
  type OutreachLedgerReceipt,
  type OutreachLedgerStore,
} from '../ledger.js';
import { createLocalOutreachLedger, LocalOutreachLedger } from '../local-ledger.js';
import { createSyntheticOutreachTransport } from '../synthetic-transport.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY_ID = '5a4e3d2c-1b0a-4987-9887-766554433221';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOON = '2026-04-02T01:13:05.000Z';
const EXPIRES_AT = '2026-04-03T01:10:00.000Z';
const SEND_KEY = 'outreach.send-team-20260402-1';
const REPLY_HANDLE = 'handle-4f3d2c1b0a99';
const DESTINATION = {
  destinationRef: 'dest.fixture.alpha.inbox',
  address: 'dest.fixture.alpha.inbox@fixture.teekirol.invalid',
};
const TRANSPORT_ID = 'synthetic-merchant-email';
/** The clock of a process that sends after the approved terms expired. */
const EXPIRED_CLOCK = '2026-04-04T00:00:00.000Z';

function request(overrides: Partial<OutreachSendRequest> = {}): OutreachSendRequest {
  return {
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    sendKey: SEND_KEY,
    channel: 'email',
    destination: DESTINATION,
    subject: OUTREACH_MESSAGE_SUBJECT,
    body: OUTREACH_QUESTION.text,
    replyHandle: REPLY_HANDLE,
    replyHandleDigest: `sha256:${sha256Hex(REPLY_HANDLE)}`,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

/** A receipt as the transport would build it, so racing installs share one document. */
function receiptFor(input: OutreachSendRequest): OutreachLedgerReceipt {
  const name = sha256Hex(`${input.companyId}:${input.sendKey}`).slice(0, 24);
  return {
    version: 1,
    transportId: TRANSPORT_ID,
    companyId: input.companyId,
    caseId: input.caseId,
    sendKey: input.sendKey,
    channel: 'email',
    destinationRef: input.destination.destinationRef,
    subject: input.subject,
    question: input.body,
    messageDigest: outreachRequestDigest(input),
    replyHandleDigest: input.replyHandleDigest,
    threadRef: `thread.${TRANSPORT_ID}.${name}`,
    providerReceiptRef: `receipt-${name}`,
    state: 'accepted',
    recordedAt: NOON,
    expiresAt: input.expiresAt,
    effectCount: 1,
  };
}

function transportOver(store: OutreachLedgerStore, now = NOON) {
  return createSyntheticOutreachTransport({ store, clock: () => new Date(now) });
}

/**
 * A store where another process won the key while this one was reading and writing: the
 * key reads as absent and `install` hands back the receipt already on disk.
 */
function storeTakenByAnotherProcess(winner: OutreachLedgerReceipt): OutreachLedgerStore {
  return {
    read: () => null,
    install: () => winner,
    list: () => [winner],
  };
}

function ledgerDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'teekirol-outreach-ledger-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Installed receipts, with the private temporary files excluded. */
function receiptNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
}

function receiptTexts(directory: string): string[] {
  return receiptNames(directory).map((name) => readFileSync(join(directory, name), 'utf8'));
}

function installInChildProcess(modulePath: string, directory: string, receipt: OutreachLedgerReceipt): Promise<string> {
  // A second operating-system process is what "concurrent API process" means here, so the
  // test runs the real store in children rather than only in this heap.
  const script = `const { LocalOutreachLedger } = require(process.argv[1]);
const store = new LocalOutreachLedger(process.argv[2]);
process.stdout.write(JSON.stringify(store.install(JSON.parse(process.argv[3]))));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, modulePath, directory, JSON.stringify(receipt)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`child install exited ${String(code)}: ${stderr}`));
      else resolve(stdout);
    });
  });
}

test('a repeat from an independent instance returns the receipt already on disk', async (t) => {
  const directory = ledgerDirectory(t);
  const first = transportOver(createLocalOutreachLedger(directory));
  const accepted = await first.send(request());
  assert.equal(accepted.kind, 'accepted');

  const second = transportOver(createLocalOutreachLedger(directory));
  const repeat = await second.send(request());

  assert.deepEqual(repeat, accepted, 'a repeat reports the recorded outcome');
  assert.equal(receiptNames(directory).length, 1, 'one key leaves one receipt');
  const [text] = receiptTexts(directory);
  const recorded = JSON.parse(text ?? '{}') as OutreachLedgerReceipt;
  assert.equal(recorded.effectCount, 1);
  assert.equal(recorded.subject, OUTREACH_MESSAGE_SUBJECT);
  assert.equal(recorded.question, OUTREACH_QUESTION.text);
  assert.ok(!text?.includes(REPLY_HANDLE), 'the raw reply handle is never written');
  assert.ok(!text?.includes(DESTINATION.address), 'the address is never written');
});

test('racing installs of one key yield one receipt, and distinct keys both survive', async (t) => {
  const directory = ledgerDirectory(t);
  const stores = [0, 1, 2].map(() => new LocalOutreachLedger(directory));
  const receipt = receiptFor(request());

  const installed = await Promise.all(stores.map(async (store) => store.install(receipt)));
  assert.equal(receiptNames(directory).length, 1, 'three installs of one key leave one receipt');
  for (const result of installed) assert.deepEqual(result, receipt, 'every caller sees the same receipt');

  const other = receiptFor(request({ sendKey: 'outreach.send-team-20260402-2' }));
  await Promise.all([stores[0]?.install(other), stores[1]?.install(other), stores[2]?.install(other)]);

  assert.equal(receiptNames(directory).length, 2, 'a distinct key is not deduplicated away');
  const receipts = receiptTexts(directory).map((text) => JSON.parse(text) as OutreachLedgerReceipt);
  assert.deepEqual(
    receipts.map((entry) => entry.sendKey).sort(),
    [SEND_KEY, 'outreach.send-team-20260402-2'].sort(),
  );
  assert.notEqual(receipts[0]?.threadRef, receipts[1]?.threadRef, 'each key gets its own thread');
  assert.deepEqual(
    stores[0]?.list().map((entry) => entry.sendKey).sort(),
    receipts.map((entry) => entry.sendKey).sort(),
    'the oracle view lists every installed receipt and no temporary file',
  );
});

test('concurrent operating-system processes install one receipt for one key', async (t) => {
  const directory = ledgerDirectory(t);
  const receipt = receiptFor(request());
  const modulePath = require.resolve('../local-ledger.js');

  const outputs = await Promise.all(
    [0, 1, 2, 3].map(async () => installInChildProcess(modulePath, directory, receipt)),
  );

  assert.equal(receiptNames(directory).length, 1, 'four processes leave one receipt');
  for (const output of outputs) {
    assert.deepEqual(JSON.parse(output), receipt, 'a process that lost the race reports the winner');
  }
  const [text] = receiptTexts(directory);
  assert.equal((JSON.parse(text ?? '{}') as OutreachLedgerReceipt).effectCount, 1);
  assert.deepEqual(
    readdirSync(directory).filter((name) => name.endsWith('.tmp')),
    [],
    'no private temporary file is left behind',
  );
});

test('a lookup answers from the receipt and writes nothing', async (t) => {
  const directory = ledgerDirectory(t);
  const store = createLocalOutreachLedger(directory);
  const transport = transportOver(store);
  await transport.send(request());

  const listing = receiptNames(directory);
  const before = receiptTexts(directory);

  const found = await transport.lookup({ companyId: COMPANY_ID, sendKey: SEND_KEY });
  assert.equal(found.kind, 'found');

  assert.equal((await transport.lookup({ companyId: COMPANY_ID, sendKey: 'outreach.send-team-9' })).kind, 'not_found');
  assert.equal((await transport.lookup({ companyId: OTHER_COMPANY_ID, sendKey: SEND_KEY })).kind, 'not_found');

  assert.deepEqual(receiptNames(directory), listing, 'a lookup creates no file');
  assert.deepEqual(receiptTexts(directory), before, 'a lookup rewrites nothing');

  const absent = createLocalOutreachLedger(join(directory, 'never-created'));
  assert.equal(absent.read({ companyId: COMPANY_ID, sendKey: SEND_KEY }), null);
  assert.equal(existsSync(join(directory, 'never-created')), false, 'reading never creates the directory');
});

test('an effect recorded before a crash is found after a restart and not repeated', async (t) => {
  const directory = ledgerDirectory(t);
  const interrupted = createSyntheticOutreachTransport({
    store: new LocalOutreachLedger(directory),
    clock: () => new Date(NOON),
    unknownAfterEffect: true,
  });

  const outcome = await interrupted.send(request());
  assert.equal(outcome.kind, 'unknown', 'the effect happened but the answer did not arrive');

  const restarted = transportOver(createLocalOutreachLedger(directory));
  const found = await restarted.lookup({ companyId: COMPANY_ID, sendKey: SEND_KEY });
  assert.equal(found.kind, 'found');
  if (found.kind !== 'found') return;
  assert.equal(found.acceptedAt, NOON);

  const retry = await restarted.send(request());
  assert.deepEqual(retry, { kind: 'accepted', providerReceiptRef: found.providerReceiptRef, acceptedAt: NOON });
  assert.equal(receiptNames(directory).length, 1, 'the retry applied no second effect');
});

test('a key reused for other terms reports unknown and leaves the receipt intact', async (t) => {
  const directory = ledgerDirectory(t);
  const transport = transportOver(createLocalOutreachLedger(directory));
  await transport.send(request());
  const before = receiptTexts(directory);

  const changed = await transport.send(request({ expiresAt: '2026-04-04T01:10:00.000Z' }));

  assert.equal(changed.kind, 'unknown', 'other terms are not this request outcome');
  assert.deepEqual(receiptTexts(directory), before, 'the recorded receipt is not replaced');
  assert.equal(receiptNames(directory).length, 1);
});

test('a send that loses the install race reports the winning receipt, not the one it wrote', async () => {
  const refusal: OutreachLedgerReceipt = {
    ...receiptFor(request()),
    state: 'rejected',
    rejectionReason: 'the fixture provider rejected the message',
    effectCount: 0,
  };

  // Acceptance path: this process wrote an accepted receipt and lost to a recorded refusal.
  const acceptance = transportOver(storeTakenByAnotherProcess(refusal));
  assert.deepEqual(
    await acceptance.send(request()),
    {
      kind: 'rejected',
      reason: 'the fixture provider rejected the message',
      providerReceiptRef: refusal.providerReceiptRef,
      rejectedAt: NOON,
    },
    'a rejected winner is not reported as an acceptance, and it names its own receipt',
  );

  // The same loss with the timeout hook on: a refusal applied no effect, so there is no
  // acknowledgement to lose and the recorded refusal stays the outcome.
  const timedOut = createSyntheticOutreachTransport({
    store: storeTakenByAnotherProcess(refusal),
    clock: () => new Date(NOON),
    unknownAfterEffect: true,
  });
  assert.deepEqual(
    await timedOut.send(request()),
    {
      kind: 'rejected',
      reason: 'the fixture provider rejected the message',
      providerReceiptRef: refusal.providerReceiptRef,
      rejectedAt: NOON,
    },
    'simulated acknowledgement loss never applies to a rejected receipt',
  );

  // Refusal path: this process refused the expired terms and lost to a recorded effect.
  const effect = receiptFor(request());
  const refused = transportOver(storeTakenByAnotherProcess(effect), '2026-04-04T00:00:00.000Z');
  assert.deepEqual(
    await refused.send(request()),
    { kind: 'accepted', providerReceiptRef: effect.providerReceiptRef, acceptedAt: NOON },
    'an accepted winner is not reported as a refusal',
  );
});

test('a recorded refusal answers the lookup authoritatively while an absent key stays unresolved', async (t) => {
  const directory = ledgerDirectory(t);
  // The terms expired between the dispatch authorization and the send, so the provider
  // refuses and writes that refusal down — the case the finding is about.
  const transport = transportOver(createLocalOutreachLedger(directory), EXPIRED_CLOCK);

  const outcome = await transport.send(request());
  assert.equal(outcome.kind, 'rejected');
  if (outcome.kind !== 'rejected') return;

  const [text] = receiptTexts(directory);
  const recorded = JSON.parse(text ?? '{}') as OutreachLedgerReceipt;
  assert.equal(recorded.state, 'rejected');
  assert.equal(recorded.effectCount, 0, 'an expired send applies no effect');
  assert.match(recorded.rejectionReason ?? '', /expired/);
  assert.equal(
    outcome.providerReceiptRef,
    recorded.providerReceiptRef,
    'the refusal the send reports is the receipt the provider wrote',
  );

  // The same immutable receipt is an authoritative refusal, distinct from a key with no file.
  const refused = await transport.lookup({ companyId: COMPANY_ID, sendKey: SEND_KEY });
  assert.deepEqual(refused, {
    kind: 'rejected',
    providerReceiptRef: recorded.providerReceiptRef,
    rejectedAt: EXPIRED_CLOCK,
  });
  assert.equal(
    transport.guarantees.absenceIsFinal,
    undefined,
    'the fixture does not claim its directory accounts for every send',
  );
  assert.deepEqual(
    await transport.lookup({ companyId: COMPANY_ID, sendKey: 'outreach.send-team-never-sent' }),
    { kind: 'not_found' },
    'a key with no file stays ambiguous rather than being read as a refusal',
  );

  // A restarted process reads the same refusal, refuses the same key for the same reason, and
  // writes no second receipt: the ledger has one immutable outcome for this key.
  const restarted = transportOver(createLocalOutreachLedger(directory), EXPIRED_CLOCK);
  assert.deepEqual(await restarted.lookup({ companyId: COMPANY_ID, sendKey: SEND_KEY }), refused);
  assert.deepEqual(await restarted.send(request()), outcome, 'the same key is refused for the same reason');
  assert.equal(receiptNames(directory).length, 1, 'the refusal is one immutable receipt');
});

test('a message other than the approved question is refused and written nowhere', async (t) => {
  const directory = ledgerDirectory(t);
  const transport = transportOver(createLocalOutreachLedger(directory));

  const outcome = await transport.send(request({ body: 'Can you confirm the ramp? My booking is B-1234.' }));

  assert.equal(outcome.kind, 'rejected');
  assert.deepEqual(receiptNames(directory), [], 'nothing reaches the ledger');
});

test('a receipt that is not a version 1 record raises instead of reading as absent', (t) => {
  const directory = ledgerDirectory(t);
  const store = createLocalOutreachLedger(directory);
  writeFileSync(store.filePathFor(COMPANY_ID, SEND_KEY), '{"version":0}\n', 'utf8');

  assert.throws(
    () => store.read({ companyId: COMPANY_ID, sendKey: SEND_KEY }),
    /only version 1 is supported/,
    'a damaged receipt must not look like a key that never sent',
  );
});
