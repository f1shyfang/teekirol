import { Prisma, type PrismaClient } from '@teekirol/db';

import { parseStoredScopes } from './scopes.js';
import type {
  ConversationProvisioningStore,
  ConversationProvisioningTransaction,
  ConversationStartStore,
  ConversationStartTransaction,
  KidExpiryTightening,
  LockedCredential,
  NewConversationRecord,
  NewKidRecord,
  NewOwnerRecord,
  NewPrincipalRecord,
  NewSubjectAliasRecord,
  StoredConversation,
  StoredCredentialKid,
  StoredCredentialPrincipal,
  StoredKidGrant,
  StoredProvisionedKid,
  StoredSubjectAlias,
  SubjectBindingScope,
} from './ports.js';

/**
 * The PostgreSQL implementation of the Conversations ports.
 *
 * Two properties are structural here rather than conventional. First, every read names the
 * authenticated tuple: there is no lookup by a bare public identifier, so no path can return a
 * row from another company or another principal. Second, the start decision runs in one
 * serializable transaction that locks the principal and kid rows it authenticated and then locks
 * the retained start-key row, so a lossy read outside the transaction cannot authorize a write
 * inside it.
 *
 * Enum arrays are selected as `text[]` and mapped through the one scope mapping module, so a
 * member this release does not know fails the decision instead of being ignored.
 */

interface RawPrincipalRow {
  readonly principalId: string;
  readonly companyId: string;
  readonly endpoint: string;
  readonly scopeCeiling: string[];
  readonly retiredAt: Date | null;
}

interface RawKidRow {
  readonly kidId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly scopes: string[];
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

interface RawConversationRow {
  readonly conversationId: string;
  readonly companyId: string;
  readonly ownerId: string;
  readonly principalId: string;
  readonly startKey: string;
  readonly createdAt: Date;
  readonly retireAt: Date;
  readonly retiredAt: Date | null;
}

const TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 30_000,
} as const;

export class PrismaConversationStore
  implements ConversationStartStore, ConversationProvisioningStore
{
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async readCredential(kidId: string): Promise<StoredCredentialKid | null> {
    const row = await this.prisma.conversationKid.findUnique({
      where: { kidId },
      include: { principal: true },
    });
    if (row === null) return null;
    return {
      kidId: row.kidId,
      companyId: row.companyId,
      principalId: row.principalId,
      endpoint: row.endpoint,
      keyDigest: row.keyDigest,
      digestKeyVersion: row.digestKeyVersion,
      scopes: parseStoredScopes(row.scopes),
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      principal: {
        companyId: row.principal.companyId,
        principalId: row.principal.principalId,
        endpoint: row.principal.endpoint,
        scopeCeiling: parseStoredScopes(row.principal.scopeCeiling),
        retiredAt: row.principal.retiredAt,
      },
    };
  }

  serializable<T>(work: (tx: ConversationStartTransaction) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      (tx) => work(new PrismaStartTransaction(tx)),
      TRANSACTION_OPTIONS,
    );
  }

  provision<T>(work: (tx: ConversationProvisioningTransaction) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      (tx) => work(new PrismaProvisioningTransaction(tx)),
      TRANSACTION_OPTIONS,
    );
  }
}

class PrismaStartTransaction implements ConversationStartTransaction {
  private readonly tx: Prisma.TransactionClient;

  constructor(tx: Prisma.TransactionClient) {
    this.tx = tx;
  }

  async lockOwnerTuple(lockKey: string): Promise<void> {
    // The key is the keyed HMAC of the subject within the authenticated tuple, never the subject
    // itself, and it is identical for every request that presents that subject to this tuple.
    await this.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
  }

  async lockPrincipalKid(input: {
    readonly companyId: string;
    readonly principalId: string;
    readonly kidId: string;
  }): Promise<LockedCredential | null> {
    // Principal before kid, always, so two starts for one credential cannot deadlock on the
    // same pair in opposite orders.
    const principals = await this.tx.$queryRaw<RawPrincipalRow[]>`
      SELECT "principalId", "companyId", "endpoint", "scopeCeiling"::text[] AS "scopeCeiling", "retiredAt"
      FROM "ConversationPrincipal"
      WHERE "companyId" = ${input.companyId}::uuid AND "principalId" = ${input.principalId}::uuid
      FOR UPDATE`;
    const principal = principals[0];
    if (principal === undefined) return null;

    const kids = await this.tx.$queryRaw<RawKidRow[]>`
      SELECT "kidId", "companyId", "principalId", "endpoint", "scopes"::text[] AS "scopes", "expiresAt", "revokedAt"
      FROM "ConversationKid"
      WHERE "companyId" = ${input.companyId}::uuid
        AND "principalId" = ${input.principalId}::uuid
        AND "kidId" = ${input.kidId}::uuid
      FOR UPDATE`;
    const kid = kids[0];
    if (kid === undefined) return null;

    return { principal: toPrincipal(principal), kid: toKidGrant(kid) };
  }

  async findSubjectAliases(input: SubjectBindingScope): Promise<StoredSubjectAlias[]> {
    if (input.bindings.length === 0) return [];
    const rows = await this.tx.conversationSubjectAlias.findMany({
      where: {
        companyId: input.companyId,
        principalId: input.principalId,
        endpoint: input.endpoint,
        OR: input.bindings.map((binding) => ({
          hmacKeyVersion: binding.keyVersion,
          subjectHmac: binding.subjectHmac,
        })),
      },
      select: { ownerId: true, hmacKeyVersion: true, subjectHmac: true },
      take: input.bindings.length,
    });
    return rows.map((row) => ({
      ownerId: row.ownerId,
      keyVersion: row.hmacKeyVersion,
      subjectHmac: row.subjectHmac,
    }));
  }

  async insertOwner(record: NewOwnerRecord): Promise<void> {
    await this.tx.conversationOwner.create({
      data: {
        ownerId: record.ownerId,
        companyId: record.companyId,
        principalId: record.principalId,
        createdAt: record.createdAt,
      },
    });
  }

  async insertSubjectAlias(record: NewSubjectAliasRecord): Promise<void> {
    await this.tx.conversationSubjectAlias.create({
      data: {
        aliasId: record.aliasId,
        companyId: record.companyId,
        principalId: record.principalId,
        ownerId: record.ownerId,
        endpoint: record.endpoint,
        hmacKeyVersion: record.keyVersion,
        subjectHmac: record.subjectHmac,
        createdAt: record.createdAt,
      },
    });
  }

  async lockConversationByStartKey(input: {
    readonly companyId: string;
    readonly ownerId: string;
    readonly startKey: string;
  }): Promise<StoredConversation | null> {
    const rows = await this.tx.$queryRaw<RawConversationRow[]>`
      SELECT "conversationId", "companyId", "ownerId", "principalId", "startKey",
             "createdAt", "retireAt", "retiredAt"
      FROM "Conversation"
      WHERE "companyId" = ${input.companyId}::uuid
        AND "ownerId" = ${input.ownerId}::uuid
        AND "startKey" = ${input.startKey}::uuid
      FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) return null;
    return toConversation(row);
  }

  async insertConversation(record: NewConversationRecord): Promise<void> {
    await this.tx.conversation.create({
      data: {
        conversationId: record.conversationId,
        companyId: record.companyId,
        ownerId: record.ownerId,
        principalId: record.principalId,
        startKey: record.startKey,
        sessionId: record.sessionId,
        address: record.address,
        // A conversation starts with no case and no admissions: case attachment and the first
        // admission are later, separately fenced commits.
        caseId: null,
        admissionCounter: 0n,
        createdAt: record.createdAt,
        retireAt: record.retireAt,
      },
    });
  }
}

class PrismaProvisioningTransaction implements ConversationProvisioningTransaction {
  private readonly tx: Prisma.TransactionClient;

  constructor(tx: Prisma.TransactionClient) {
    this.tx = tx;
  }

  async lockPrincipal(principalId: string): Promise<StoredCredentialPrincipal | null> {
    const rows = await this.tx.$queryRaw<RawPrincipalRow[]>`
      SELECT "principalId", "companyId", "endpoint", "scopeCeiling"::text[] AS "scopeCeiling", "retiredAt"
      FROM "ConversationPrincipal"
      WHERE "principalId" = ${principalId}::uuid
      FOR UPDATE`;
    const row = rows[0];
    return row === undefined ? null : toPrincipal(row);
  }

  async insertPrincipal(record: NewPrincipalRecord): Promise<void> {
    await this.tx.conversationPrincipal.create({
      data: {
        principalId: record.principalId,
        companyId: record.companyId,
        endpoint: record.endpoint,
        scopeCeiling: [...record.scopeCeiling],
        createdAt: record.createdAt,
      },
    });
  }

  async readKid(kidId: string): Promise<StoredProvisionedKid | null> {
    const row = await this.tx.conversationKid.findUnique({ where: { kidId } });
    if (row === null) return null;
    return {
      kidId: row.kidId,
      companyId: row.companyId,
      principalId: row.principalId,
      endpoint: row.endpoint,
      keyDigest: row.keyDigest,
      digestKeyVersion: row.digestKeyVersion,
      scopes: parseStoredScopes(row.scopes),
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      createdAt: row.createdAt,
    };
  }

  async insertKid(record: NewKidRecord): Promise<void> {
    await this.tx.conversationKid.create({
      data: {
        kidId: record.kidId,
        companyId: record.companyId,
        principalId: record.principalId,
        endpoint: record.endpoint,
        keyDigest: record.keyDigest,
        digestKeyVersion: record.digestKeyVersion,
        scopes: [...record.scopes],
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      },
    });
  }

  /**
   * Bring an existing kid's expiry forward, or introduce one, in a single guarded statement.
   *
   * The row is named by its whole tuple and the guard is evaluated by PostgreSQL in the same
   * statement that writes: the expiry is only ever set to an instant strictly earlier than the
   * one the row holds now, so a concurrent revocation wins, a cleared expiry cannot be recreated
   * as a later one and an extension cannot be expressed at all. Nothing else on the row — the
   * digest, its version, the grant, the creation instant — is in the `SET` list.
   */
  async tightenKidExpiry(tightening: KidExpiryTightening): Promise<number> {
    return this.tx.$executeRaw`
      UPDATE "ConversationKid"
      SET "expiresAt" = ${tightening.expiresAt}
      WHERE "companyId" = ${tightening.companyId}::uuid
        AND "principalId" = ${tightening.principalId}::uuid
        AND "kidId" = ${tightening.kidId}::uuid
        AND "revokedAt" IS NULL
        AND ("expiresAt" IS NULL OR "expiresAt" > ${tightening.expiresAt})`;
  }
}

function toPrincipal(row: RawPrincipalRow): StoredCredentialPrincipal {
  return {
    companyId: row.companyId,
    principalId: row.principalId,
    endpoint: row.endpoint,
    scopeCeiling: parseStoredScopes(row.scopeCeiling),
    retiredAt: row.retiredAt,
  };
}

function toKidGrant(row: RawKidRow): StoredKidGrant {
  return {
    kidId: row.kidId,
    companyId: row.companyId,
    principalId: row.principalId,
    endpoint: row.endpoint,
    scopes: parseStoredScopes(row.scopes),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

function toConversation(row: RawConversationRow): StoredConversation {
  return {
    conversationId: row.conversationId,
    companyId: row.companyId,
    ownerId: row.ownerId,
    principalId: row.principalId,
    startKey: row.startKey,
    createdAt: row.createdAt,
    retireAt: row.retireAt,
    retiredAt: row.retiredAt,
  };
}
