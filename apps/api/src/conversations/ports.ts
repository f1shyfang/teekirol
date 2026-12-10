import type { ConversationScope } from '@teekirol/db';

import type { SubjectBinding } from './keyring.js';

/**
 * The ports the Conversations services depend on.
 *
 * A port names only what a service needs, so the provisioning path and the start path never
 * hold a client that can reach beyond their scope. The Prisma implementation is in `store.ts`;
 * the tests can bind a fake for the pure decisions and a real store for the transactions.
 */

export interface StoredCredentialPrincipal {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopeCeiling: readonly ConversationScope[];
  readonly retiredAt: Date | null;
}

/** The live grant half of a kid row: what an authorization decision reads. */
export interface StoredKidGrant {
  readonly kidId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopes: readonly ConversationScope[];
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

/** A kid row as read for credential verification: the keyed digest and its version. */
export interface StoredCredentialKid extends StoredKidGrant {
  readonly keyDigest: string;
  readonly digestKeyVersion: string;
  readonly principal: StoredCredentialPrincipal;
}

/** The principal and kid rows re-read under lock inside the start transaction. */
export interface LockedCredential {
  readonly principal: StoredCredentialPrincipal;
  readonly kid: StoredKidGrant;
}

export interface StoredConversation {
  readonly conversationId: string;
  readonly companyId: string;
  readonly ownerId: string;
  readonly principalId: string;
  readonly startKey: string;
  readonly createdAt: Date;
  readonly retireAt: Date;
  readonly retiredAt: Date | null;
}

export interface NewConversationRecord {
  readonly conversationId: string;
  readonly companyId: string;
  readonly ownerId: string;
  readonly principalId: string;
  readonly startKey: string;
  readonly sessionId: string;
  readonly address: string;
  readonly createdAt: Date;
  readonly retireAt: Date;
}

export interface NewOwnerRecord {
  readonly ownerId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly createdAt: Date;
}

export interface NewSubjectAliasRecord {
  readonly aliasId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly endpoint: string;
  readonly keyVersion: string;
  readonly subjectHmac: string;
  readonly createdAt: Date;
}

export interface SubjectBindingScope {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly bindings: readonly SubjectBinding[];
}

export interface StoredSubjectAlias {
  readonly ownerId: string;
  readonly keyVersion: string;
  readonly subjectHmac: string;
}

/**
 * One serializable start transaction.
 *
 * Every method is scoped by the authenticated tuple the caller passes: there is no method that
 * reads a row without naming its company and principal.
 */
export interface ConversationStartTransaction {
  /** A deterministic, keyed advisory lock for one owner tuple. */
  lockOwnerTuple(lockKey: string): Promise<void>;
  lockPrincipalKid(input: {
    readonly companyId: string;
    readonly principalId: string;
    readonly kidId: string;
  }): Promise<LockedCredential | null>;
  findSubjectAliases(input: SubjectBindingScope): Promise<StoredSubjectAlias[]>;
  insertOwner(record: NewOwnerRecord): Promise<void>;
  insertSubjectAlias(record: NewSubjectAliasRecord): Promise<void>;
  /** Locks the retained conversation row for this owner and start key, if one exists. */
  lockConversationByStartKey(input: {
    readonly companyId: string;
    readonly ownerId: string;
    readonly startKey: string;
  }): Promise<StoredConversation | null>;
  insertConversation(record: NewConversationRecord): Promise<void>;
}

/** The one read a credential check needs; the provisioner never holds it. */
export interface ConversationCredentialReader {
  readCredential(kidId: string): Promise<StoredCredentialKid | null>;
}

/**
 * The existing session lock of one conversation, keyed by its company and private address.
 *
 * It is the composition's own `withChatSession`: the work runs on the dedicated connection that
 * holds the conversation's advisory lock, so a protected section never waits for it and never
 * reacquires it. The implementation is the repository function the legacy intake already uses; the
 * retry service only needs the one shape, so it is named here instead of importing that module.
 */
export type ConversationSessionLock = <T>(
  companyId: string,
  address: string,
  work: () => Promise<T>,
) => Promise<T>;

export interface ConversationStartStore extends ConversationCredentialReader {
  /** Runs the whole start decision in one serializable PostgreSQL transaction. */
  serializable<T>(work: (tx: ConversationStartTransaction) => Promise<T>): Promise<T>;
}

export interface StoredProvisionedKid extends StoredKidGrant {
  readonly keyDigest: string;
  readonly digestKeyVersion: string;
  /** When the row was written: an introduced expiry has to be after it. */
  readonly createdAt: Date;
}

/** The exact row an expiry tightening is allowed to touch. */
export interface KidExpiryTightening {
  readonly companyId: string;
  readonly principalId: string;
  readonly kidId: string;
  readonly expiresAt: Date;
}

export interface NewPrincipalRecord {
  readonly principalId: string;
  readonly companyId: string;
  readonly endpoint: string;
  readonly scopeCeiling: readonly ConversationScope[];
  readonly createdAt: Date;
}

export interface NewKidRecord {
  readonly kidId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly keyDigest: string;
  readonly digestKeyVersion: string;
  readonly scopes: readonly ConversationScope[];
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
}

/** One serializable provisioning transaction, scoped to the principal it provisions. */
export interface ConversationProvisioningTransaction {
  lockPrincipal(principalId: string): Promise<StoredCredentialPrincipal | null>;
  insertPrincipal(record: NewPrincipalRecord): Promise<void>;
  readKid(kidId: string): Promise<StoredProvisionedKid | null>;
  insertKid(record: NewKidRecord): Promise<void>;
  /**
   * Bring one kid's expiry forward under the row's own current grant.
   *
   * The guard is part of the statement, not of the caller: only an unrevoked row of this exact
   * company and principal, whose expiry is absent or later than the requested instant, is
   * changed. The answer is the number of rows changed, so a row that was revoked, cleared or
   * replaced between the read and the write changes nothing and the caller can refuse.
   */
  tightenKidExpiry(tightening: KidExpiryTightening): Promise<number>;
}

export interface ConversationProvisioningStore {
  provision<T>(work: (tx: ConversationProvisioningTransaction) => Promise<T>): Promise<T>;
}
