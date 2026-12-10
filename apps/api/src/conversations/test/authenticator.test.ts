import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConversationAuthenticator } from '../authenticator.js';
import type { ConversationCredentialReader, StoredCredentialKid } from '../ports.js';
import { conversationFailure } from '../outcomes.js';
import {
  COMPANY_A,
  COMPANY_B,
  ENDPOINT,
  KID_A,
  PRINCIPAL_A,
  SUBJECT_A,
  bearerToken,
  secretBytes,
  storedKid,
  testKeyrings,
} from './support.js';

const NOW = new Date('2026-01-05T06:07:08.900Z');
const TOKEN = bearerToken(KID_A, 'fixture-kid-secret');
const GOOD_SUBJECT = SUBJECT_A;

class FakeReader implements ConversationCredentialReader {
  readonly reads: string[] = [];
  private readonly record: StoredCredentialKid | null;
  private readonly failure: Error | undefined;

  constructor(record: StoredCredentialKid | null, failure?: Error) {
    this.record = record;
    this.failure = failure;
  }

  async readCredential(kidId: string): Promise<StoredCredentialKid | null> {
    this.reads.push(kidId);
    if (this.failure !== undefined) throw this.failure;
    return this.record !== null && this.record.kidId === kidId ? this.record : null;
  }
}

function build(
  record: StoredCredentialKid | null,
  failure?: Error,
  options: { readonly companyId?: string; readonly endpoint?: string } = {},
) {
  const keys = testKeyrings();
  const reader = new FakeReader(record, failure);
  const authenticator = new ConversationAuthenticator({
    store: reader,
    credentialKeys: keys.credentialKeys,
    subjectKeys: keys.subjectKeys,
    companyId: options.companyId ?? COMPANY_A,
    endpoint: options.endpoint ?? ENDPOINT,
    now: () => NOW,
  });
  return { authenticator, reader, keys };
}

test('a live credential authenticates to the intersected scope set', async () => {
  const { authenticator, reader } = build(
    storedKid({
      secretLabel: 'fixture-kid-secret',
      scopes: ['conversations_read', 'conversations_send'],
      scopeCeiling: ['conversations_start', 'conversations_read'],
    }),
  );
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.access.scopes, ['conversations_read']);
  assert.equal(outcome.access.companyId, COMPANY_A);
  assert.equal(outcome.access.principalId, PRINCIPAL_A);
  assert.equal(outcome.access.endpoint, ENDPOINT);
  assert.equal(outcome.access.kidId, KID_A);
  assert.equal(outcome.access.authenticatedAt, NOW);
  assert.deepEqual(reader.reads, [KID_A]);
});

test('the effective set keeps the ceiling declaration order', async () => {
  const { authenticator } = build(
    storedKid({
      secretLabel: 'fixture-kid-secret',
      scopes: ['conversations_start', 'conversations_read', 'conversations_verify'],
      scopeCeiling: ['conversations_verify', 'conversations_read', 'conversations_send'],
    }),
  );
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.access.scopes, ['conversations_verify', 'conversations_read']);
});

test('an unknown kid and a wrong secret are the same 401 and both read once', async () => {
  const unknown = build(null);
  const missing = await unknown.authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.deepEqual(missing, conversationFailure('invalid_credential', 'unknown_kid'));
  assert.deepEqual(unknown.reader.reads, [KID_A]);

  const wrong = build(storedKid({ secretLabel: 'fixture-kid-secret' }));
  const mismatch = await wrong.authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret('another-secret')),
  });
  assert.deepEqual(mismatch, conversationFailure('invalid_credential', 'secret_mismatch'));
});

test('a malformed stored digest is the same 401 after one dummy comparison', async () => {
  const record = storedKid({ secretLabel: 'fixture-kid-secret' });
  const { authenticator } = build({
    ...record,
    // Upper case decodes to the same bytes as the digest of the presented secret, and is still
    // refused: the stored form is checked before the comparison, and no secret or digest text is
    // ever carried on the failure.
    keyDigest: record.keyDigest.toUpperCase(),
  });
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.deepEqual(outcome, conversationFailure('invalid_credential', 'secret_mismatch'));
  const serialized = JSON.stringify(outcome);
  assert.equal(serialized.includes(Buffer.from(storedKidSecret()).toString('hex')), false);
  assert.equal(serialized.includes(record.keyDigest), false);
});

test('an empty effective grant still costs one comparison and then refuses the route scope', async () => {
  const { authenticator, reader } = build(
    storedKid({
      secretLabel: 'fixture-kid-secret',
      scopes: ['conversations_verify'],
      scopeCeiling: ['conversations_start', 'conversations_read'],
    }),
  );
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.equal(outcome.ok, true, 'the credential is still verified before scopes are evaluated');
  assert.deepEqual(reader.reads, [KID_A]);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.access.scopes, []);
  assert.deepEqual(
    authenticator.authorizeOperation(outcome.access, 'start'),
    conversationFailure('insufficient_scope', 'missing_scope'),
  );
  // Nothing is granted, so no route is satisfied, not even the verification route.
  assert.deepEqual(
    authenticator.authorizeOperation(outcome.access, 'verify'),
    conversationFailure('insufficient_scope', 'missing_scope'),
  );
});

test('expiry, revocation, retirement and a crossed binding each refuse the credential', async () => {
  const crossed = storedKid({ secretLabel: 'fixture-kid-secret' });
  const cases: readonly [StoredCredentialKid, string][] = [
    [
      storedKid({ secretLabel: 'fixture-kid-secret', expiresAt: new Date(NOW.getTime() - 1) }),
      'kid_expired',
    ],
    [
      storedKid({ secretLabel: 'fixture-kid-secret', revokedAt: new Date(NOW.getTime() - 1000) }),
      'kid_revoked',
    ],
    [
      storedKid({ secretLabel: 'fixture-kid-secret', retiredAt: new Date(NOW.getTime() - 1000) }),
      'principal_retired',
    ],
    // The kid and its principal disagree with each other.
    [{ ...crossed, principal: { ...crossed.principal, companyId: COMPANY_B } }, 'principal_binding_mismatch'],
    [{ ...crossed, principal: { ...crossed.principal, endpoint: 'web_chat_other' } }, 'principal_binding_mismatch'],
    [{ ...crossed, principal: { ...crossed.principal, principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' } }, 'principal_binding_mismatch'],
  ];
  for (const [record, reason] of cases) {
    const { authenticator } = build(record);
    const outcome = await authenticator.authenticateCredential({
      kid: record.kidId,
      secret: Buffer.from(storedKidSecret()),
    });
    assert.deepEqual(outcome, conversationFailure('invalid_credential', reason as never));
  }
});

test('a valid stored sibling company or endpoint is refused after the comparison', async () => {
  // Kid and principal rows agree with each other, and the digest matches: only the composition's
  // own configured company and endpoint can make this a credential of this deployment.
  const foreignCompany = storedKid({ secretLabel: 'fixture-kid-secret', companyId: COMPANY_B });
  const foreignEndpoint = storedKid({ secretLabel: 'fixture-kid-secret', endpoint: 'web_chat_other' });

  for (const record of [foreignCompany, foreignEndpoint]) {
    const { authenticator, reader } = build(record);
    const outcome = await authenticator.authenticateCredential({
      kid: record.kidId,
      secret: Buffer.from(storedKidSecret()),
    });
    assert.deepEqual(outcome, conversationFailure('invalid_credential', 'principal_binding_mismatch'));
    // The refusal happens after the read, so the row and its digest are still exercised.
    assert.deepEqual(reader.reads, [KID_A]);
  }

  // The very same row is a live credential of the composition it belongs to, which is what makes
  // this a check about the configured tuple rather than about the row being self-consistent.
  const own = build(foreignCompany, undefined, { companyId: COMPANY_B });
  const accepted = await own.authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.access.companyId, COMPANY_B);
});

test('the authenticator requires the exact company and endpoint it serves', () => {
  const keys = testKeyrings();
  const store = new FakeReader(storedKid({ secretLabel: 'fixture-kid-secret' }));
  const base = {
    store,
    credentialKeys: keys.credentialKeys,
    subjectKeys: keys.subjectKeys,
  };
  assert.throws(() => new ConversationAuthenticator({ ...base } as never), TypeError);
  assert.throws(
    () => new ConversationAuthenticator({ ...base, companyId: 'not-a-uuid', endpoint: ENDPOINT }),
    TypeError,
  );
  // The configured company is a canonical lower-case UUID, exactly as the loader validated it.
  assert.throws(
    () =>
      new ConversationAuthenticator({
        ...base,
        companyId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        endpoint: ENDPOINT,
      }),
    TypeError,
  );
  // The configured endpoint is the bounded token shape the configuration and provisioner use.
  assert.throws(
    () => new ConversationAuthenticator({ ...base, companyId: COMPANY_A, endpoint: '' }),
    TypeError,
  );
  assert.throws(
    () => new ConversationAuthenticator({ ...base, companyId: COMPANY_A, endpoint: 'web chat' }),
    TypeError,
  );
  assert.throws(
    () =>
      new ConversationAuthenticator({
        ...base,
        companyId: COMPANY_A,
        endpoint: `${'e'.repeat(121)}`,
      }),
    TypeError,
  );
  assert.doesNotThrow(
    () => new ConversationAuthenticator({ ...base, companyId: COMPANY_A, endpoint: ENDPOINT }),
  );
});

test('a kid that expires exactly now is expired', async () => {
  const { authenticator } = build(
    storedKid({ secretLabel: 'fixture-kid-secret', expiresAt: new Date(NOW.getTime()) }),
  );
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.equal(outcome.ok, false);
});

test('an unreadable scope row is a bounded 503 with Retry-After, not an authorization', async () => {
  const { authenticator, reader } = build(
    storedKid({ secretLabel: 'fixture-kid-secret' }),
    new TypeError('a stored conversation scope is not one of the four members'),
  );
  const outcome = await authenticator.authenticateCredential({
    kid: KID_A,
    secret: Buffer.from(storedKidSecret()),
  });
  assert.deepEqual(
    outcome,
    conversationFailure('temporarily_unavailable', 'credential_scope_unknown', {
      retryAfterSeconds: 1,
    }),
  );
  assert.deepEqual(reader.reads, [KID_A]);
});

test('any raw auth store failure is a bounded 503 with Retry-After', async () => {
  const failures: readonly Error[] = [
    new Error('connection terminated unexpectedly'),
    Object.assign(new Error('timeout'), { code: 'P1008' }),
  ];
  for (const failure of failures) {
    const { authenticator } = build(null, failure);
    const outcome = await authenticator.authenticateCredential({
      kid: KID_A,
      secret: Buffer.from(storedKidSecret()),
    });
    assert.deepEqual(
      outcome,
      conversationFailure('temporarily_unavailable', 'persistence_unavailable', {
        retryAfterSeconds: 1,
      }),
    );
    // No driver message and no submitted secret reach the caller.
    const serialized = JSON.stringify(outcome);
    assert.equal(serialized.includes(failure.message), false);
    assert.equal(serialized.includes(storedKidSecretText()), false);
  }
});

test('authentication answers 401, then 403, then 400 in the documented order', async () => {
  const { authenticator } = build(
    storedKid({
      secretLabel: 'fixture-kid-secret',
      scopes: ['conversations_read'],
      scopeCeiling: ['conversations_start', 'conversations_read'],
    }),
  );

  // Missing credential and an invalid subject: the credential is answered first.
  assert.deepEqual(
    await authenticator.authenticate({ authorization: 'Bearer nope', subject: 'short' }, 'start'),
    conversationFailure('invalid_credential', 'malformed_authorization'),
  );
  // A verified credential without the route scope outranks the subject syntax.
  assert.deepEqual(
    await authenticator.authenticate({ authorization: TOKEN, subject: 'short' }, 'start'),
    conversationFailure('insufficient_scope', 'missing_scope'),
  );
  // With the scope present, the malformed subject is a 400.
  assert.deepEqual(
    await authenticator.authenticate({ authorization: TOKEN, subject: 'short' }, 'read'),
    conversationFailure('invalid_request', 'malformed_subject'),
  );
  const authorized = await authenticator.authenticate(
    { authorization: TOKEN, subject: GOOD_SUBJECT },
    'read',
  );
  assert.equal(authorized.ok, true);
});

test('the subject binding is versioned, version-ordered and carries no subject', async () => {
  const { authenticator, keys } = build(storedKid({ secretLabel: 'fixture-kid-secret' }));
  const authenticated = await authenticator.authenticate(
    { authorization: TOKEN, subject: GOOD_SUBJECT },
    'read',
  );
  assert.equal(authenticated.ok, true);
  if (!authenticated.ok) return;
  assert.deepEqual(
    authenticated.request.subjectBindings.map((binding) => binding.keyVersion),
    keys.subjectKeys.versions,
  );
  assert.equal(authenticated.request.subjectBindings[0]?.current, true);
  assert.equal(JSON.stringify(authenticated.request).includes(GOOD_SUBJECT), false);
});

function storedKidSecret(label = 'fixture-kid-secret'): Uint8Array {
  return secretBytes(label);
}

function storedKidSecretText(label = 'fixture-kid-secret'): string {
  return Buffer.from(secretBytes(label)).toString('base64url');
}
