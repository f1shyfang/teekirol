import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Prisma } from '@teekirol/db';

import { readLoopbackDatabaseUrl, runConversationProvisioning } from '../provision.js';
import {
  provisionConversationAccess,
  readFixtureProvisioningFile,
  type ConversationProvisioningOutcome,
  type ProvisionConversationAccessOptions,
  type ProvisioningFileReadOptions,
} from '../provisioning.js';
import {
  COMPANY_A,
  COMPANY_B,
  ENDPOINT,
  FakeProvisioningStore,
  KID_A,
  KID_B,
  PRINCIPAL_A,
  allScopes,
  fixtureDocument,
  fixtureKid,
  provisionedKid,
  secretText,
  testKeyrings,
} from './support.js';

const NOW = new Date('2026-01-05T06:07:08.900Z');
const LATER = new Date('2026-02-01T00:00:00.000Z');
const LATEST = new Date('2026-03-01T00:00:00.000Z');

function keys() {
  return testKeyrings().credentialKeys;
}

async function provision(
  overrides: Partial<ProvisionConversationAccessOptions> = {},
  store = new FakeProvisioningStore(),
): Promise<{ readonly outcome: ConversationProvisioningOutcome; readonly store: FakeProvisioningStore }> {
  const outcome = await provisionConversationAccess({
    store,
    credentialKeys: keys(),
    document: fixtureDocument(),
    companyId: COMPANY_A,
    endpoint: ENDPOINT,
    scopeCeiling: allScopes(),
    now: NOW,
    ...overrides,
  });
  return { outcome, store };
}

/** The reason of a refusal, failing the test if the run was accepted. */
function reasonOf(outcome: ConversationProvisioningOutcome): string {
  assert.equal(outcome.ok, false, 'the run should have been refused');
  return outcome.ok ? 'accepted' : outcome.reason;
}

test('a new principal and its kids are provisioned as declared', async () => {
  const { outcome, store } = await provision(
    {},
    new FakeProvisioningStore(),
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.kind, 'provisioned');
  assert.equal(outcome.target.principalId, PRINCIPAL_A);
  assert.equal(outcome.target.companyId, COMPANY_A);
  assert.equal(outcome.target.endpoint, ENDPOINT);
  assert.deepEqual([...outcome.target.scopeCeiling].sort(), [
    'conversations:read',
    'conversations:send',
    'conversations:start',
    'conversations:verify',
  ]);
  assert.deepEqual(outcome.target.kids, [
    {
      kidId: KID_A,
      scopes: ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'],
      digestKeyVersion: 'v2',
      expiresAt: null,
    },
  ]);
  // The digest is stored, the secret is not: only the keyed digest and its version reach a row.
  const stored = store.kids.get(KID_A);
  assert.notEqual(stored, undefined);
  assert.equal(stored?.digestKeyVersion, 'v2');
  assert.equal(stored?.keyDigest.length, 64);
  assert.equal(JSON.stringify(stored).includes(secretText('fixture-kid-secret')), false);
  // Provisioning reaches no owner, alias, session, address or conversation row.
  assert.deepEqual(
    store.calls.filter((call) => !/^(begin|commit|lockPrincipal|insertPrincipal|readKid|insertKid|tightenKidExpiry)/.test(call)),
    [],
  );
});

test('an identical re-run is a no-op and creates nothing', async () => {
  const store = new FakeProvisioningStore();
  await provision({}, store);
  store.calls.length = 0;
  const { outcome } = await provision({}, store);
  assert.equal(outcome.ok, true);
  assert.deepEqual(
    store.calls.filter((call) => call.startsWith('insert')),
    [],
  );
  assert.deepEqual(store.tightenings, []);
  assert.equal(store.principals.size, 1);
  assert.equal(store.kids.size, 1);
});

test('only the local fixture posture is provisionable', async () => {
  const document = { ...fixtureDocument(), posture: 'production' } as never;
  const { outcome, store } = await provision({ document });
  assert.equal(reasonOf(outcome), 'posture_not_local_fixture');
  assert.deepEqual(store.calls, []);
});

test('the manifest must name the company and endpoint this deployment serves', async () => {
  const otherCompany = await provision({ document: fixtureDocument({ companyId: COMPANY_B }) });
  assert.equal(reasonOf(otherCompany.outcome), 'company_mismatch');
  const otherEndpoint = await provision({
    document: fixtureDocument({ endpoint: 'web_chat_other' }),
  });
  assert.equal(reasonOf(otherEndpoint.outcome), 'endpoint_mismatch');
  assert.deepEqual(otherCompany.store.calls, []);
});

test('the deployment ceiling bounds the manifest, and can only be narrowed', async () => {
  const wider = await provision({
    document: fixtureDocument({ scopeCeiling: allScopes(), kids: [fixtureKid({ scopes: allScopes() })] }),
    scopeCeiling: ['conversations_start', 'conversations_read'],
  });
  assert.equal(reasonOf(wider.outcome), 'scope_beyond_ceiling');
  assert.deepEqual(wider.store.calls, []);

  const narrower = await provision({
    document: fixtureDocument({
      scopeCeiling: ['conversations_start'],
      kids: [fixtureKid({ scopes: ['conversations_start'] })],
    }),
  });
  assert.equal(narrower.outcome.ok, true);
});

test('no manifest scope escapes the principal it is provisioned under', async () => {
  const store = new FakeProvisioningStore();
  store.seedPrincipal({ scopeCeiling: ['conversations_start'] });
  const { outcome } = await provision(
    { document: fixtureDocument({ scopeCeiling: ['conversations_start'] }) },
    store,
  );
  assert.equal(reasonOf(outcome), 'scope_beyond_ceiling');
  assert.deepEqual(store.tightenings, []);
});

test('an existing principal is immutable in its binding, ceiling and retirement', async () => {
  // The deployment and the manifest both name company A: only the *stored* principal belongs to
  // another company, so the run reaches the binding guard instead of stopping at the manifest.
  const rebound = new FakeProvisioningStore();
  rebound.seedPrincipal({ companyId: COMPANY_B });
  assert.equal(reasonOf((await provision({}, rebound)).outcome), 'principal_binding_mismatch');

  const receded = new FakeProvisioningStore();
  receded.seedPrincipal({ scopeCeiling: ['conversations_start', 'conversations_read'] });
  assert.equal(
    reasonOf(
      (
        await provision(
          {
            document: fixtureDocument({
              scopeCeiling: ['conversations_start'],
              kids: [fixtureKid({ scopes: ['conversations_start'] })],
            }),
          },
          receded,
        )
      ).outcome,
    ),
    'principal_ceiling_mismatch',
  );

  const retired = new FakeProvisioningStore();
  retired.seedPrincipal({ retiredAt: NOW });
  assert.equal(reasonOf((await provision({}, retired)).outcome), 'principal_retired');
});

test('an existing kid is immutable in its binding, secret and grant', async () => {
  // The kid row exists, but not for this company: it is another principal's credential.
  const bound = new FakeProvisioningStore();
  bound.seedPrincipal();
  bound.kids.set(KID_A, { ...provisionedKid(), companyId: COMPANY_B });
  assert.equal(reasonOf((await provision({}, bound)).outcome), 'kid_binding_mismatch');

  const wrongSecret = new FakeProvisioningStore();
  wrongSecret.seedPrincipal();
  wrongSecret.seedKid({ secretLabel: 'another-fixture-secret' });
  assert.equal(reasonOf((await provision({}, wrongSecret)).outcome), 'kid_secret_mismatch');
  assert.equal(wrongSecret.tightenings.length, 0);

  // A row written under key material this ring no longer holds cannot verify anything. The digest
  // is a genuine captured v2 one; only the version recorded beside it names a lost ring, because
  // the keyring helper must not mint a digest for material this release does not hold.
  const retiredVersion = new FakeProvisioningStore();
  retiredVersion.seedPrincipal();
  const captured = provisionedKid();
  retiredVersion.kids.set(KID_A, { ...captured, digestKeyVersion: 'v9' });
  assert.equal(reasonOf((await provision({}, retiredVersion)).outcome), 'kid_secret_mismatch');

  const reGranted = new FakeProvisioningStore();
  reGranted.seedPrincipal();
  reGranted.seedKid({ scopes: ['conversations_start', 'conversations_read'] });
  assert.equal(reasonOf((await provision({}, reGranted)).outcome), 'kid_grant_mismatch');
});

test('a revoked kid is never re-authorized by ordinary provisioning', async () => {
  const store = new FakeProvisioningStore();
  store.seedPrincipal();
  store.seedKid({ revokedAt: NOW });
  // The manifest is byte-for-byte the one that provisioned the kid; it still refuses.
  const { outcome } = await provision({}, store);
  assert.equal(reasonOf(outcome), 'kid_revoked');
  assert.equal(store.kids.get(KID_A)?.revokedAt?.getTime(), NOW.getTime());
});

test('an explicit expiry may be introduced and tightened, but never extended or removed', async () => {
  const introduced = new FakeProvisioningStore();
  introduced.seedPrincipal();
  introduced.seedKid({ expiresAt: null });
  const first = await provision(
    { document: fixtureDocument({ kids: [fixtureKid({ expiresAt: LATER })] }) },
    introduced,
  );
  assert.equal(first.outcome.ok, true);
  if (!first.outcome.ok) return;
  assert.equal(first.outcome.target.kids[0]?.expiresAt, LATER.toISOString());
  assert.equal(introduced.kids.get(KID_A)?.expiresAt?.getTime(), LATER.getTime());
  assert.equal(introduced.tightenings.length, 1);
  assert.equal(introduced.tightenings[0]?.principalId, PRINCIPAL_A);

  const tightened = await provision(
    { document: fixtureDocument({ kids: [fixtureKid({ expiresAt: NOW })] }) },
    introduced,
  );
  assert.equal(tightened.outcome.ok, true);
  assert.equal(introduced.kids.get(KID_A)?.expiresAt?.getTime(), NOW.getTime());

  const extended = await provision(
    { document: fixtureDocument({ kids: [fixtureKid({ expiresAt: LATEST })] }) },
    introduced,
  );
  assert.equal(reasonOf(extended.outcome), 'kid_expiry_widened');
  assert.equal(introduced.kids.get(KID_A)?.expiresAt?.getTime(), NOW.getTime());

  const unchanged = await provision(
    { document: fixtureDocument({ kids: [fixtureKid({ expiresAt: NOW })] }) },
    introduced,
  );
  assert.equal(unchanged.outcome.ok, true);
  assert.equal(introduced.tightenings.length, 2);

  const removed = await provision({}, introduced);
  assert.equal(reasonOf(removed.outcome), 'kid_expiry_widened');
  assert.equal(introduced.kids.get(KID_A)?.expiresAt?.getTime(), NOW.getTime());
});

test('a new narrower kid may be added to the same principal', async () => {
  const store = new FakeProvisioningStore();
  store.seedPrincipal();
  store.seedKid();
  store.calls.length = 0;
  const { outcome } = await provision(
    {
      document: fixtureDocument({
        kids: [fixtureKid(), fixtureKid({ kid: KID_B, secretLabel: 'second-fixture-kid', scopes: ['conversations_start'] })],
      }),
    },
    store,
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.target.kids[1], {
    kidId: KID_B,
    scopes: ['conversations:start'],
    digestKeyVersion: 'v2',
    expiresAt: null,
  });
  assert.deepEqual(
    store.calls.filter((call) => call.startsWith('insertPrincipal')),
    [],
  );
  assert.deepEqual(store.tightenings, []);
});

test('a conflicting or lost transaction is answered as a bounded refusal', async () => {
  const duplicate = new FakeProvisioningStore();
  duplicate.conflict = new Prisma.PrismaClientKnownRequestError(
    'unique constraint failed on the principal row',
    { code: 'P2002', clientVersion: 'test' },
  );
  assert.equal(reasonOf((await provision({}, duplicate)).outcome), 'concurrent_provisioning');

  const serialization = new FakeProvisioningStore();
  serialization.conflict = new Prisma.PrismaClientKnownRequestError('could not serialize access', {
    code: 'P2034',
    clientVersion: 'test',
  });
  assert.equal(
    reasonOf((await provision({}, serialization)).outcome),
    'concurrent_provisioning',
  );

  // A failure that no second run would fix is not disguised as a conflict.
  const unreachable = new FakeProvisioningStore();
  unreachable.conflict = new Error('the database is not reachable');
  await assert.rejects(() => provision({}, unreachable), /not reachable/);
});

/* ------------------------------ protected file ----------------------------- */

const MANIFEST = {
  posture: 'local_fixture',
  principalId: PRINCIPAL_A,
  companyId: COMPANY_A,
  endpoint: ENDPOINT,
  scopeCeiling: ['conversations:start'],
  kids: [{ kid: KID_A, secret: secretText('fixture-kid-secret'), scopes: ['conversations:start'] }],
};

function withManifestFile(
  mutate: (path: string) => void,
  document: unknown = MANIFEST,
  readOptions: ProvisioningFileReadOptions = {},
  now: Date = NOW,
): { readonly read: ReturnType<typeof readFixtureProvisioningFile>; readonly path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'conversations-provisioning-'));
  const path = join(directory, 'manifest.json');
  writeFileSync(path, JSON.stringify(document), { mode: 0o600 });
  mutate(path);
  const read = readFixtureProvisioningFile(path, now, readOptions);
  rmSync(directory, { recursive: true, force: true });
  return { read, path };
}

test('the manifest must be a protected file of the declared shape', () => {
  const accepted = withManifestFile(() => undefined);
  assert.equal(accepted.read.ok, true);
  if (accepted.read.ok) {
    assert.deepEqual(accepted.read.document.scopeCeiling, ['conversations_start']);
    assert.equal(accepted.read.document.kids.length, 1);
  }

  const open = withManifestFile((path) => chmodSync(path, 0o644));
  assert.equal(open.read.ok, false);
  if (!open.read.ok) {
    assert.equal(open.read.reason, 'invalid_document');
    assert.equal(open.read.issues.some((issue) => issue.includes('0600')), true);
  }

  const notJson = withManifestFile((path) => writeFileSync(path, '{'));
  assert.equal(notJson.read.ok, false);

  const unknownField = withManifestFile(() => undefined, { ...MANIFEST, network: 'enabled' });
  assert.equal(unknownField.read.ok, false);
  if (!unknownField.read.ok) {
    assert.equal(unknownField.read.issues.some((issue) => issue.includes('network')), true);
  }

  const beyondCeiling = withManifestFile(() => undefined, {
    ...MANIFEST,
    kids: [{ ...MANIFEST.kids[0], scopes: ['conversations:start', 'conversations:verify'] }],
  });
  assert.equal(beyondCeiling.read.ok, false);

  // A rejected manifest never quotes the value it read. This secret marker is not 32 decodable
  // bytes, so the read fails, and neither the issue nor the whole result carries it back.
  const marker = secretText('rejected-fixture-kid-secret');
  const leaked = withManifestFile(() => undefined, {
    ...MANIFEST,
    kids: [{ ...MANIFEST.kids[0], secret: `${marker}!` }],
  });
  assert.equal(leaked.read.ok, false);
  if (!leaked.read.ok) {
    assert.equal(leaked.read.reason, 'invalid_document');
    assert.equal(
      leaked.read.issues.some((issue) =>
        issue.includes('kids[0].secret must be unpadded base64url of exactly 32 bytes'),
      ),
      true,
    );
    assert.equal(JSON.stringify(leaked.read).includes(marker), false);
  }
});

test('a read-only manifest read tolerates an expired overlap kid a write path still refuses', () => {
  // The approved overlap rotation leaves an earlier kid in the manifest: it was provisioned with an
  // expiry, that expiry has passed, and a later kid carries the work. The enabled boot has to read
  // that document as the deployment it describes; every write path keeps refusing it.
  const overlap = {
    ...MANIFEST,
    kids: [
      { ...MANIFEST.kids[0], expiresAt: LATER.toISOString() },
      { kid: KID_B, secret: secretText('fixture-kid-secret-successor'), scopes: ['conversations:start'] },
    ],
  };

  const tolerant = withManifestFile(() => undefined, overlap, { allowExpiredKids: true }, LATEST);
  assert.equal(tolerant.read.ok, true);
  if (tolerant.read.ok) {
    assert.equal(tolerant.read.document.kids.length, 2);
  }

  const strict = withManifestFile(() => undefined, overlap, {}, LATEST);
  assert.equal(strict.read.ok, false);
  if (!strict.read.ok) {
    assert.equal(strict.read.reason, 'invalid_document');
    assert.equal(
      strict.read.issues.some((issue) => issue.includes('kids[0].expiresAt must be in the future')),
      true,
    );
  }

  // Every other check of the file is untouched by the mode: a document that is not JSON, or one
  // whose file is not protected, is refused either way.
  const missing = withManifestFile(() => undefined, { ...overlap, posture: 'remote' }, {
    allowExpiredKids: true,
  });
  assert.equal(missing.read.ok, false);
});

/* ------------------------------- entry posture ----------------------------- */

test('the provisioner only connects to loopback PostgreSQL, with no override', () => {
  const accepted = readLoopbackDatabaseUrl({
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:5432/teekirol_fixture',
  });
  assert.equal(accepted.ok, true);

  const refusals = [
    '',
    'mysql://fixture:fixture@127.0.0.1:3306/teekirol',
    'postgresql://fixture:fixture@db.example.test:5432/teekirol',
    'postgresql://fixture:fixture@127.0.0.1:5432/teekirol?host=db.example.test',
    'postgresql://fixture:fixture@127.0.0.1:5432/teekirol?sslmode=require',
    'postgresql://fixture:fixture@127.0.0.1:5432/teekirol#remote',
    'postgresql://fixture:fixture@127.0.0.1:5432',
    'not a url',
  ];
  for (const value of refusals) {
    const result = readLoopbackDatabaseUrl({ DATABASE_URL: value });
    assert.equal(result.ok, false, value);
    if (!result.ok && value !== '') {
      assert.equal(result.issue.includes(value), false, 'the refusal must not echo the URL');
    }
  }
});

test('the entry refuses before connecting when the posture or manifest is unusable', async () => {
  const empty = async (env: NodeJS.ProcessEnv) => {
    const lines: string[] = [];
    const code = await runConversationProvisioning(env, {
      log: (line) => lines.push(line),
      fail: (line) => lines.push(line),
    });
    return { code, lines };
  };

  // A configuration failure is answered with this entry's own fixed code and nothing else: the
  // loader's issues name variables and key versions, and none of them is printed here.
  const noPosture = await empty({});
  assert.equal(noPosture.code, 1);
  assert.deepEqual(noPosture.lines, ['refused code=invalid_configuration']);
  assert.equal(
    noPosture.lines.some((line) => line.includes('CONVERSATIONS_')),
    false,
    'a configuration refusal names no variable',
  );

  const digestSecret = Buffer.from(new Uint8Array(32).fill(7)).toString('base64url');
  const subjectSecret = Buffer.from(new Uint8Array(32).fill(9)).toString('base64url');
  const noManifest = await empty({
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_A,
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING: 'conversations:start',
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v2=${digestSecret}`,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v2',
    CONVERSATIONS_SUBJECT_KEYS: `s2=${subjectSecret}`,
    CONVERSATIONS_SUBJECT_CURRENT: 's2',
  });
  assert.equal(noManifest.code, 1);
  assert.deepEqual(noManifest.lines, [
    'refused code=provisioning_file_not_configured variable=CONVERSATIONS_PROVISIONING_FILE',
  ]);
  // The configured key material is not part of any line this entry wrote.
  assert.equal(
    noManifest.lines.some(
      (line) => line.includes(digestSecret) || line.includes(subjectSecret),
    ),
    false,
    'the output carries no key material',
  );
});
