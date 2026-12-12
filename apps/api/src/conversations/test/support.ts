import { createHash } from 'node:crypto';

import type { ConversationScope } from '@teekirol/db';

import { loadConversationFixtureConfig, type ConversationFixtureConfig } from '../config.js';
import {
  createVersionedKeyring,
  credentialDigest,
  type VersionedKeyEntry,
  type VersionedKeyring,
} from '../keyring.js';
import type {
  ConversationProvisioningStore,
  ConversationProvisioningTransaction,
  ConversationStartStore,
  ConversationStartTransaction,
  KidExpiryTightening,
  NewKidRecord,
  NewPrincipalRecord,
  StoredConversation,
  StoredCredentialKid,
  StoredCredentialPrincipal,
  StoredProvisionedKid,
} from '../ports.js';
import type { FixtureKidSpec, FixtureProvisioningDocument } from '../provisioning.js';

/**
 * Synthetic fixture material for the Conversations tests.
 *
 * Every key and secret here is derived from a literal label, so a run is reproducible and nothing
 * looks like a real credential. The keyrings are the same shape the fixture configuration
 * produces; the tests that need PostgreSQL guard on `TEST_DATABASE_URL` instead of pretending a
 * database exists.
 */

export const COMPANY_A = '11111111-1111-4111-8111-111111111111';
export const COMPANY_B = '22222222-2222-4222-8222-222222222222';
export const PRINCIPAL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const PRINCIPAL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const KID_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const KID_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const ENDPOINT = 'web_chat_fixture';
export const SUBJECT_A = 'fixture-subject-alpha-0001';
export const SUBJECT_B = 'fixture-subject-bravo-0002';

const ALL_SCOPES: readonly ConversationScope[] = [
  'conversations_start',
  'conversations_send',
  'conversations_read',
  'conversations_verify',
];

export function secretBytes(label: string): Uint8Array {
  return createHash('sha256').update(`teekirol.conversations.test:${label}`, 'utf8').digest();
}

export function secretText(label: string): string {
  return Buffer.from(secretBytes(label)).toString('base64url');
}

export function bearerToken(kid: string, label: string): string {
  return `Bearer tkc_${kid}.${secretText(label)}`;
}

export function allScopes(): readonly ConversationScope[] {
  return ALL_SCOPES;
}

export interface TestKeyrings {
  readonly credentialKeys: VersionedKeyring;
  readonly subjectKeys: VersionedKeyring;
}

export function testKeyrings(): TestKeyrings {
  const credentialEntries: VersionedKeyEntry[] = [
    { version: 'v1', secret: secretBytes('credential-key-v1') },
    { version: 'v2', secret: secretBytes('credential-key-v2') },
  ];
  const subjectEntries: VersionedKeyEntry[] = [
    { version: 's1', secret: secretBytes('subject-key-s1') },
    { version: 's2', secret: secretBytes('subject-key-s2') },
  ];
  return {
    credentialKeys: createVersionedKeyring(credentialEntries, 'v2'),
    subjectKeys: createVersionedKeyring(subjectEntries, 's2'),
  };
}

export function fixtureEnvironment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const credentialList = [
    `v1=${Buffer.from(secretBytes('credential-key-v1')).toString('base64url')}`,
    `v2=${Buffer.from(secretBytes('credential-key-v2')).toString('base64url')}`,
  ].join(',');
  const subjectList = [
    `s1=${Buffer.from(secretBytes('subject-key-s1')).toString('base64url')}`,
    `s2=${Buffer.from(secretBytes('subject-key-s2')).toString('base64url')}`,
  ].join(',');
  return {
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_A,
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING:
      'conversations:start,conversations:send,conversations:read,conversations:verify',
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: credentialList,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v2',
    CONVERSATIONS_SUBJECT_KEYS: subjectList,
    CONVERSATIONS_SUBJECT_CURRENT: 's2',
    ...overrides,
  };
}

export function fixtureConfig(overrides: Record<string, string> = {}): ConversationFixtureConfig {
  return loadConversationFixtureConfig(fixtureEnvironment(overrides));
}

export interface StoredKidOverrides {
  readonly kidId?: string;
  readonly companyId?: string;
  readonly principalId?: string;
  readonly endpoint?: string;
  readonly secretLabel?: string;
  readonly scopes?: readonly ConversationScope[];
  readonly scopeCeiling?: readonly ConversationScope[];
  readonly expiresAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly retiredAt?: Date | null;
  readonly digestKeyVersion?: string;
  readonly credentialKeys?: VersionedKeyring;
}

export function storedKid(overrides: StoredKidOverrides = {}): StoredCredentialKid {
  const keys = overrides.credentialKeys ?? testKeyrings().credentialKeys;
  const secretLabel = overrides.secretLabel ?? 'fixture-kid-secret';
  const version = overrides.digestKeyVersion ?? keys.current;
  const digest = credentialDigest(keys, secretBytes(secretLabel), version).digestHex;
  return {
    kidId: overrides.kidId ?? KID_A,
    companyId: overrides.companyId ?? COMPANY_A,
    principalId: overrides.principalId ?? PRINCIPAL_A,
    endpoint: overrides.endpoint ?? ENDPOINT,
    keyDigest: digest,
    digestKeyVersion: version,
    scopes: overrides.scopes ?? ALL_SCOPES,
    expiresAt: overrides.expiresAt ?? null,
    revokedAt: overrides.revokedAt ?? null,
    principal: {
      companyId: overrides.companyId ?? COMPANY_A,
      principalId: overrides.principalId ?? PRINCIPAL_A,
      endpoint: overrides.endpoint ?? ENDPOINT,
      scopeCeiling: overrides.scopeCeiling ?? ALL_SCOPES,
      retiredAt: overrides.retiredAt ?? null,
    },
  };
}

/* ----------------------------- provisioning ------------------------------- */

/** One manifest kid, from a literal synthetic secret label. */
export function fixtureKid(overrides: Partial<FixtureKidSpec> & { readonly secretLabel?: string } = {}): FixtureKidSpec {
  return {
    kid: overrides.kid ?? KID_A,
    secret: overrides.secret ?? secretText(overrides.secretLabel ?? 'fixture-kid-secret'),
    scopes: overrides.scopes ?? ALL_SCOPES,
    expiresAt: overrides.expiresAt ?? null,
  };
}

/** The provisioning manifest the fixture writes, before it is turned into a file. */
export function fixtureDocument(
  overrides: Partial<FixtureProvisioningDocument> = {},
): FixtureProvisioningDocument {
  return {
    posture: 'local_fixture',
    principalId: overrides.principalId ?? PRINCIPAL_A,
    companyId: overrides.companyId ?? COMPANY_A,
    endpoint: overrides.endpoint ?? ENDPOINT,
    scopeCeiling: overrides.scopeCeiling ?? ALL_SCOPES,
    kids: overrides.kids ?? [fixtureKid()],
  };
}

export interface ProvisionedKidSeedOverrides {
  readonly kidId?: string;
  readonly secretLabel?: string;
  readonly scopes?: readonly ConversationScope[];
  readonly expiresAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly createdAt?: Date;
  readonly digestKeyVersion?: string;
  readonly credentialKeys?: VersionedKeyring;
}

/** One stored kid row, as the provisioning transaction reads it. */
export function provisionedKid(overrides: ProvisionedKidSeedOverrides = {}): StoredProvisionedKid {
  const keys = overrides.credentialKeys ?? testKeyrings().credentialKeys;
  const version = overrides.digestKeyVersion ?? keys.current;
  return {
    kidId: overrides.kidId ?? KID_A,
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
    keyDigest: credentialDigest(keys, secretBytes(overrides.secretLabel ?? 'fixture-kid-secret'), version).digestHex,
    digestKeyVersion: version,
    scopes: overrides.scopes ?? ALL_SCOPES,
    expiresAt: overrides.expiresAt ?? null,
    revokedAt: overrides.revokedAt ?? null,
    createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
  };
}

/**
 * A provisioning store that keeps the two rows and nothing else.
 *
 * It is deliberately the whole surface: there is no owner, alias, session, address or conversation
 * table to reach, so a provisioning run that tried to touch one would not compile. Inserts and the
 * expiry statement mutate in memory, and a refusal rolls the maps back, so a test can assert that
 * a refused run committed nothing.
 */
export class FakeProvisioningStore implements ConversationProvisioningStore {
  readonly principals = new Map<string, StoredCredentialPrincipal>();
  readonly kids = new Map<string, StoredProvisionedKid>();
  readonly calls: string[] = [];
  readonly tightenings: KidExpiryTightening[] = [];
  /** Set to make the transaction boundary fail, as a concurrent run or a lost connection would. */
  conflict: unknown = null;

  seedPrincipal(overrides: Partial<StoredCredentialPrincipal> = {}): void {
    const principal: StoredCredentialPrincipal = {
      companyId: overrides.companyId ?? COMPANY_A,
      principalId: overrides.principalId ?? PRINCIPAL_A,
      endpoint: overrides.endpoint ?? ENDPOINT,
      scopeCeiling: overrides.scopeCeiling ?? ALL_SCOPES,
      retiredAt: overrides.retiredAt ?? null,
    };
    this.principals.set(principal.principalId, principal);
  }

  seedKid(overrides: ProvisionedKidSeedOverrides = {}): void {
    const kid = provisionedKid(overrides);
    this.kids.set(kid.kidId, kid);
  }

  async provision<T>(work: (tx: ConversationProvisioningTransaction) => Promise<T>): Promise<T> {
    if (this.conflict !== null) throw this.conflict;
    const principals = new Map(this.principals);
    const kids = new Map(this.kids);
    const tightenings = this.tightenings.length;
    this.calls.push('begin');
    try {
      const result = await work(this);
      this.calls.push('commit');
      return result;
    } catch (error) {
      this.principals.clear();
      for (const [key, value] of principals) this.principals.set(key, value);
      this.kids.clear();
      for (const [key, value] of kids) this.kids.set(key, value);
      this.tightenings.length = tightenings;
      this.calls.push('rollback');
      throw error;
    }
  }

  async lockPrincipal(principalId: string): Promise<StoredCredentialPrincipal | null> {
    this.calls.push(`lockPrincipal:${principalId}`);
    return this.principals.get(principalId) ?? null;
  }

  async insertPrincipal(record: NewPrincipalRecord): Promise<void> {
    this.calls.push(`insertPrincipal:${record.principalId}`);
    this.principals.set(record.principalId, {
      companyId: record.companyId,
      principalId: record.principalId,
      endpoint: record.endpoint,
      scopeCeiling: [...record.scopeCeiling],
      retiredAt: null,
    });
  }

  async readKid(kidId: string): Promise<StoredProvisionedKid | null> {
    this.calls.push(`readKid:${kidId}`);
    return this.kids.get(kidId) ?? null;
  }

  async insertKid(record: NewKidRecord): Promise<void> {
    this.calls.push(`insertKid:${record.kidId}`);
    this.kids.set(record.kidId, {
      kidId: record.kidId,
      companyId: record.companyId,
      principalId: record.principalId,
      endpoint: record.endpoint,
      keyDigest: record.keyDigest,
      digestKeyVersion: record.digestKeyVersion,
      scopes: [...record.scopes],
      expiresAt: record.expiresAt,
      revokedAt: null,
      createdAt: record.createdAt,
    });
  }

  /** The same guard the statement carries: unrevoked, and no expiry or a later one. */
  async tightenKidExpiry(tightening: KidExpiryTightening): Promise<number> {
    this.calls.push(`tightenKidExpiry:${tightening.kidId}`);
    const stored = this.kids.get(tightening.kidId);
    if (stored === undefined) return 0;
    if (stored.companyId !== tightening.companyId || stored.principalId !== tightening.principalId) return 0;
    if (stored.revokedAt !== null) return 0;
    if (stored.expiresAt !== null && stored.expiresAt.getTime() <= tightening.expiresAt.getTime()) return 0;
    this.kids.set(stored.kidId, { ...stored, expiresAt: tightening.expiresAt });
    this.tightenings.push(tightening);
    return 1;
  }
}

/* -------------------------------- start ----------------------------------- */

interface FakeAlias {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly ownerId: string;
  readonly keyVersion: string;
  readonly subjectHmac: string;
}

/**
 * A start store with the rows a start can write, and the uniqueness they are keyed by.
 *
 * The alias key is the real one — company, principal, endpoint, key version and subject HMAC — so
 * a second write of the same binding raises the same unique collision the database would. The fake
 * does not model transaction rollback: every test that needs committed state seeds it instead of
 * relying on a failed transaction to have left nothing behind.
 */
export class FakeStartStore implements ConversationStartStore {
  readonly principals = new Map<string, StoredCredentialPrincipal>();
  readonly kids = new Map<string, StoredCredentialKid>();
  readonly owners: { companyId: string; principalId: string; ownerId: string; createdAt: Date }[] = [];
  readonly aliases: FakeAlias[] = [];
  readonly conversations: StoredConversation[] = [];
  /** The key version of every alias insert, in the order the service wrote them. */
  readonly aliasInserts: string[] = [];

  seedKid(overrides: StoredKidOverrides = {}): StoredCredentialKid {
    const kid = storedKid(overrides);
    this.kids.set(kid.kidId, kid);
    return kid;
  }

  async readCredential(kidId: string): Promise<StoredCredentialKid | null> {
    return this.kids.get(kidId) ?? null;
  }

  async serializable<T>(work: (tx: ConversationStartTransaction) => Promise<T>): Promise<T> {
    return work(this as unknown as ConversationStartTransaction);
  }

  /* The transaction surface. The store itself is the transaction: nothing here defers a write. */

  async lockOwnerTuple(): Promise<void> {
    return undefined;
  }

  async lockPrincipalKid(input: {
    readonly companyId: string;
    readonly principalId: string;
    readonly kidId: string;
  }) {
    const stored = this.kids.get(input.kidId);
    if (stored === undefined) return null;
    return { principal: stored.principal, kid: stored };
  }

  async findSubjectAliases(input: {
    readonly companyId: string;
    readonly principalId: string;
    readonly endpoint: string;
    readonly bindings: readonly { readonly keyVersion: string; readonly subjectHmac: string }[];
  }) {
    return this.aliases
      .filter(
        (alias) =>
          alias.companyId === input.companyId &&
          alias.principalId === input.principalId &&
          alias.endpoint === input.endpoint &&
          input.bindings.some(
            (binding) =>
              binding.keyVersion === alias.keyVersion && binding.subjectHmac === alias.subjectHmac,
          ),
      )
      .map((alias) => ({
        ownerId: alias.ownerId,
        keyVersion: alias.keyVersion,
        subjectHmac: alias.subjectHmac,
      }));
  }

  async insertOwner(record: {
    readonly ownerId: string;
    readonly companyId: string;
    readonly principalId: string;
    readonly createdAt: Date;
  }): Promise<void> {
    this.owners.push({
      ownerId: record.ownerId,
      companyId: record.companyId,
      principalId: record.principalId,
      createdAt: record.createdAt,
    });
  }

  async insertSubjectAlias(record: FakeAlias): Promise<void> {
    const taken = this.aliases.some(
      (alias) =>
        alias.companyId === record.companyId &&
        alias.principalId === record.principalId &&
        alias.endpoint === record.endpoint &&
        alias.keyVersion === record.keyVersion &&
        alias.subjectHmac === record.subjectHmac,
    );
    if (taken) throw uniqueViolation();
    this.aliases.push(record);
    this.aliasInserts.push(record.keyVersion);
  }

  async lockConversationByStartKey(input: {
    readonly companyId: string;
    readonly ownerId: string;
    readonly startKey: string;
  }): Promise<StoredConversation | null> {
    return (
      this.conversations.find(
        (conversation) =>
          conversation.companyId === input.companyId &&
          conversation.ownerId === input.ownerId &&
          conversation.startKey === input.startKey,
      ) ?? null
    );
  }

  async insertConversation(record: StoredConversation & { readonly sessionId: string; readonly address: string }): Promise<void> {
    const taken = this.conversations.some(
      (conversation) =>
        conversation.companyId === record.companyId &&
        conversation.ownerId === record.ownerId &&
        conversation.startKey === record.startKey,
    );
    if (taken) throw uniqueViolation();
    this.conversations.push({
      conversationId: record.conversationId,
      companyId: record.companyId,
      ownerId: record.ownerId,
      principalId: record.principalId,
      startKey: record.startKey,
      createdAt: record.createdAt,
      retireAt: record.retireAt,
      retiredAt: null,
    });
  }
}

/** The one shape the start service reads as a genuine unique race. */
function uniqueViolation(): Error {
  return Object.assign(new Error('a unique row already exists'), { code: 'P2002' });
}
