import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_KEY_VERSIONS,
  compareCredentialDigest,
  createVersionedKeyring,
  credentialDigest,
  subjectBindings,
  subjectHmac,
} from '../keyring.js';
import { COMPANY_A, COMPANY_B, ENDPOINT, PRINCIPAL_A, PRINCIPAL_B, secretBytes, testKeyrings } from './support.js';

const SUBJECT = 'fixture-subject-alpha-0001';

test('a credential digest is keyed, versioned and domain-separated from a subject alias', () => {
  const { credentialKeys, subjectKeys } = testKeyrings();
  const secret = secretBytes('fixture-kid-secret');
  const current = credentialDigest(credentialKeys, secret);
  const retained = credentialDigest(credentialKeys, secret, 'v1');

  assert.equal(current.keyVersion, 'v2');
  assert.match(current.digestHex, /^[a-f0-9]{64}$/u);
  assert.notEqual(current.digestHex, retained.digestHex, 'a version is a different keyed domain');

  const binding = subjectHmac(subjectKeys, SUBJECT, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
  });
  assert.match(binding.subjectHmac, /^[a-f0-9]{64}$/u);
  // The same bytes under the two rings produce unrelated values, so one can never stand for the
  // other even if an operator labels a value wrongly.
  assert.notEqual(binding.subjectHmac, current.digestHex);
  assert.equal(JSON.stringify(binding).includes(SUBJECT), false);
});

test('a subject binding is scoped to the exact company, principal and endpoint', () => {
  const { subjectKeys } = testKeyrings();
  const base = {
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
  };
  const otherCompany = subjectHmac(subjectKeys, SUBJECT, { ...base, companyId: COMPANY_B });
  const otherPrincipal = subjectHmac(subjectKeys, SUBJECT, { ...base, principalId: PRINCIPAL_B });
  const otherEndpoint = subjectHmac(subjectKeys, SUBJECT, { ...base, endpoint: 'web_chat_other' });
  const same = subjectHmac(subjectKeys, SUBJECT, base);

  assert.equal(same.subjectHmac, subjectHmac(subjectKeys, SUBJECT, { ...base }).subjectHmac);
  for (const other of [otherCompany, otherPrincipal, otherEndpoint]) {
    assert.notEqual(other.subjectHmac, same.subjectHmac);
  }
});

test('bindings cover the current version first and then every retained version', () => {
  const { subjectKeys } = testKeyrings();
  const bindings = subjectBindings(subjectKeys, SUBJECT, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
  });
  assert.deepEqual(
    bindings.map((binding) => binding.keyVersion),
    ['s2', 's1'],
  );
  assert.equal(bindings[0]?.current, true);
  assert.equal(bindings[1]?.current, false);
  assert.equal(new Set(bindings.map((binding) => binding.subjectHmac)).size, 2);
});

test('credential comparison is a constant-time digest compare that always answers', () => {
  const { credentialKeys } = testKeyrings();
  const secret = secretBytes('fixture-kid-secret');
  const stored = { digestHex: credentialDigest(credentialKeys, secret).digestHex, keyVersion: 'v2' };

  assert.equal(compareCredentialDigest(credentialKeys, secret, stored), true);
  assert.equal(compareCredentialDigest(credentialKeys, secretBytes('another-secret'), stored), false);

  // An absent kid is compared against the dummy digest rather than skipped.
  assert.equal(compareCredentialDigest(credentialKeys, secret, null), false);
  // Material this process no longer holds cannot verify anything.
  assert.equal(
    compareCredentialDigest(credentialKeys, secret, { ...stored, keyVersion: 'v0' }),
    false,
  );
  // The digest of the retained version verifies under that version only.
  const retained = { digestHex: credentialDigest(credentialKeys, secret, 'v1').digestHex, keyVersion: 'v1' };
  assert.equal(compareCredentialDigest(credentialKeys, secret, retained), true);
});

test('a malformed stored digest makes one dummy comparison and then refuses deterministically', () => {
  const { credentialKeys } = testKeyrings();
  const secret = secretBytes('fixture-kid-secret');
  const canonical = credentialDigest(credentialKeys, secret).digestHex;

  // Every malformed spelling is a failed comparison, not an exception and never a match. The
  // upper-case form decodes to exactly the canonical digest's bytes, so a lenient decode would
  // authenticate it: the stored form is checked first, the dummy comparison still runs once, and
  // the answer is refused whatever that comparison returns.
  const malformed: readonly string[] = [
    canonical.toUpperCase(),
    canonical.slice(0, 63),
    `${canonical}00`,
    'not-a-digest',
    '',
    ` ${canonical}`,
    credentialKeys.dummyDigest.toString('hex'),
  ];
  for (const digestHex of malformed) {
    assert.equal(
      compareCredentialDigest(credentialKeys, secret, { digestHex, keyVersion: 'v2' }),
      false,
    );
  }
  // A malformed value under material this process no longer holds also refuses, and a canonical
  // digest never matches a presented secret it was not derived from.
  assert.equal(
    compareCredentialDigest(credentialKeys, secret, { digestHex: 'not-a-digest', keyVersion: 'v0' }),
    false,
  );
  assert.equal(
    compareCredentialDigest(credentialKeys, secretBytes('another-secret'), {
      digestHex: canonical,
      keyVersion: 'v2',
    }),
    false,
  );
});

test('a keyring refuses ambiguous or weak material', () => {
  const entry = { version: 'v1', secret: secretBytes('one') };
  assert.throws(() => createVersionedKeyring([], 'v1'), TypeError);
  assert.throws(() => createVersionedKeyring([entry], 'v2'), TypeError);
  assert.throws(() => createVersionedKeyring([entry, entry], 'v1'), TypeError);
  assert.throws(
    () => createVersionedKeyring([{ version: 'v1', secret: secretBytes('one').slice(0, 31) }], 'v1'),
    TypeError,
  );
  assert.throws(
    () =>
      createVersionedKeyring(
        [
          { version: 'v1', secret: secretBytes('same') },
          { version: 'v2', secret: secretBytes('same') },
        ],
        'v1',
      ),
    TypeError,
  );
  assert.throws(
    () =>
      createVersionedKeyring(
        Array.from({ length: MAX_KEY_VERSIONS + 1 }, (_, index) => ({
          version: `v${index}`,
          secret: secretBytes(`key-${index}`),
        })),
        'v0',
      ),
    TypeError,
  );
  assert.throws(
    () => createVersionedKeyring([{ version: 'UPPER', secret: secretBytes('one') }], 'UPPER'),
    TypeError,
  );
});
