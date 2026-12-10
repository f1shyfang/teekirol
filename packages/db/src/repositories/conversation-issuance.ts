/**
 * Owner-scoped prepared issuance intents.
 *
 * One row per admitted `(conversation, message id)` is the first committed stage of the issuance
 * lifecycle the approved specification describes: the intent binds the held turn, the conversation's
 * exact case, the independently generated verification id, public alias and issue key, the limits the
 * current guard revision implies, the resource and action the challenge is about, the trusted subject
 * actor, a keyed reference to that actor's registered contact and the fixed local connector. No
 * provider is contacted, no handle exists and no prompt is published here.
 *
 * Three properties are structural:
 *
 * - The locked rows are the authority. `lockTarget` takes the case anchor and its immutable origin in
 *   the order every case-scoped writer takes them, then reads the case as it now stands, then locks
 *   the intent of this exact `(C, M)`. The case is the caller's own locked conversation's case: the
 *   conversation's `(companyId, caseId)` is unique, so a case read for a conversation's case id is
 *   that conversation's case, and the intent's composite foreign keys refuse anything else.
 * - A prepared intent is never replaced. `insertPrepared` inserts with `ON CONFLICT DO NOTHING` on
 *   the receipt's own identity, so a repeat or a restarted pass finds the first row and answers with
 *   it; no method of this module updates an intent.
 * - Nothing here contacts anything. The module takes row locks and writes rows; the later
 *   `contacting` and `active` stages are separate seams with their own reviewed migration.
 */
import { Prisma } from '@prisma/client';
import { actionKindSchema, resourceTypeSchema } from '@teekirol/shared-types';
import type { ActionKind, CaseOriginRecord, ResourceType, ServiceCase } from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation } from '../errors.js';
import type { ConciergeCaseRepository } from './cases.js';
import type { ConciergeCaseOriginRepository } from './origin.js';

/** The prepared stage of one challenge issuance for exactly one admitted (C, M). */
export interface PreparedIssuanceIntent {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  /** The public alias `H` of the challenge this intent prepares. */
  readonly challengeAlias: string;
  /** The immutable key the single provider issue call would be made under. */
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly subjectActorId: string;
  /** A keyed, domain-separated reference to the registered contact; never the address itself. */
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly state: 'prepared';
  readonly startedAt: Date;
  readonly expiresAt: Date;
  readonly preparedAt: Date;
}

/** The case a prepared intent is issued for, together with its immutable origin. */
export interface LockedIssuanceCase {
  readonly serviceCase: ServiceCase;
  readonly origin: CaseOriginRecord;
}

export interface LockIssuanceTargetInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  /** The case the caller's locked conversation names; it is locked before it is read. */
  readonly caseId: string;
}

export interface LockIssuanceTargetResult {
  /** The case and its origin, or null when either is absent. */
  readonly case: LockedIssuanceCase | null;
  /** The prepared intent of this exact (C, M), or null when nothing has been prepared yet. */
  readonly intent: PreparedIssuanceIntent | null;
}

export interface InsertPreparedIssuanceInput {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: ResourceType;
  readonly resourceId: string;
  readonly action: ActionKind;
  readonly subjectActorId: string;
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly startedAt: Date;
  readonly expiresAt: Date;
}

export type InsertPreparedIssuanceResult =
  | { readonly kind: 'inserted'; readonly intent: PreparedIssuanceIntent }
  /** This exact (C, M) already had a prepared intent: the first identities stand and are returned. */
  | { readonly kind: 'existing'; readonly intent: PreparedIssuanceIntent };

export interface ConversationIssuanceRepository {
  /** Lock the case with its origin, then this (C, M)'s prepared intent, in the module's order. */
  lockTarget(input: LockIssuanceTargetInput): Promise<LockIssuanceTargetResult>;
  /**
   * Write the one prepared intent of this exact (C, M), or report the one already there.
   *
   * The conflict target is the receipt's own identity, so two attempts can never produce two intents
   * and the second never rewrites the first: a caller that loses the race is answered with the stored
   * row. The migration additionally refuses an update or a delete, so no later writer can move an
   * identity the intent was prepared with.
   */
  insertPrepared(input: InsertPreparedIssuanceInput): Promise<InsertPreparedIssuanceResult>;
}

interface IntentRow {
  readonly intentId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
  readonly settingsRevision: number;
  readonly attemptLimit: number;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly action: string;
  readonly subjectActorId: string;
  readonly contactRef: string;
  readonly contactKeyVersion: string;
  readonly connectorId: string;
  readonly state: string;
  readonly startedAt: Date;
  readonly expiresAt: Date;
  readonly preparedAt: Date;
}

const INTENT_COLUMNS = Prisma.sql`
  "intentId", "companyId", "principalId", "conversationId", "clientMessageId", "caseId",
  "verificationId", "challengeAlias", "issueKey", "settingsRevision", "attemptLimit",
  "resourceType", "resourceId", "action", "subjectActorId", "contactRef", "contactKeyVersion",
  "connectorId", "state", "startedAt", "expiresAt", "preparedAt"`;

/**
 * The namespaces this one reads through, so the case anchor, its origin row and the case document
 * are locked and parsed exactly as every other case-scoped writer does.
 */
export interface IssuanceRepositories {
  readonly cases: ConciergeCaseRepository;
  readonly origin: ConciergeCaseOriginRepository;
}

export function createConversationIssuanceRepository(
  context: RepositoryContext,
  repositories: IssuanceRepositories,
): ConversationIssuanceRepository {
  const { tx, companyId } = context;
  const { cases, origin } = repositories;

  /**
   * Read the intent of one exact (C, M).
   *
   * `FOR UPDATE` is the issuance step of this module's lock order: it is taken after the case and its
   * origin and before any receipt-derived record, so two attempts at one turn serialise on the row
   * that decides whether an intent exists at all.
   */
  async function readIntent(input: {
    readonly conversationId: string;
    readonly clientMessageId: string;
    readonly lock: boolean;
  }): Promise<PreparedIssuanceIntent | null> {
    const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
      SELECT ${INTENT_COLUMNS}
      FROM "ConversationIssuanceIntent"
      WHERE "companyId" = ${companyId}::uuid
        AND "conversationId" = ${input.conversationId}::uuid
        AND "clientMessageId" = ${input.clientMessageId}::uuid
      ${input.lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
    const row = rows[0];
    return row === undefined ? null : toIntent(row);
  }

  return {
    async lockTarget(input) {
      assertCompany(context, input.companyId);

      // The case anchor, then its immutable origin, then the case as it now stands: the same order
      // every case-scoped writer of this transaction takes, and the order the first-case bind used
      // to write them.
      const originRow = await origin.lock(input.companyId, input.caseId);
      const serviceCase =
        originRow === null ? null : await cases.findById(input.companyId, input.caseId);
      const proven =
        originRow === null || serviceCase === null ? null : { serviceCase, origin: originRow };

      return {
        case: proven,
        intent: await readIntent({
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          lock: true,
        }),
      };
    },

    async insertPrepared(input) {
      assertCompany(context, input.companyId);
      const inserted = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
        INSERT INTO "ConversationIssuanceIntent" (
          "intentId", "companyId", "principalId", "conversationId", "clientMessageId", "caseId",
          "verificationId", "challengeAlias", "issueKey", "settingsRevision", "attemptLimit",
          "resourceType", "resourceId", "action", "subjectActorId", "contactRef", "contactKeyVersion",
          "connectorId", "state", "startedAt", "expiresAt", "preparedAt")
        VALUES (
          ${input.intentId}::uuid, ${input.companyId}::uuid, ${input.principalId}::uuid,
          ${input.conversationId}::uuid, ${input.clientMessageId}::uuid, ${input.caseId}::uuid,
          ${input.verificationId}::uuid, ${input.challengeAlias}::uuid, ${input.issueKey}::uuid,
          ${input.settingsRevision}, ${input.attemptLimit},
          ${input.resourceType}, ${input.resourceId}, ${input.action}, ${input.subjectActorId},
          ${input.contactRef}, ${input.contactKeyVersion}, ${input.connectorId},
          'prepared', ${input.startedAt}::timestamptz, ${input.expiresAt}::timestamptz,
          ${input.startedAt}::timestamptz)
        ON CONFLICT ("conversationId", "clientMessageId") DO NOTHING
        RETURNING ${INTENT_COLUMNS}`);
      const created = inserted[0];
      if (created !== undefined) return { kind: 'inserted', intent: toIntent(created) };

      // The conflict is this exact (C, M) already being prepared: the first row is the answer, and
      // nothing of it is rewritten.
      const existing = await readIntent({
        conversationId: input.conversationId,
        clientMessageId: input.clientMessageId,
        lock: false,
      });
      if (existing === null) {
        throw conflict('the prepared issuance intent conflicted with a row that is no longer visible', {
          conversationId: input.conversationId,
        });
      }
      return { kind: 'existing', intent: existing };
    },
  };
}

function toIntent(row: IntentRow): PreparedIssuanceIntent {
  if (row.state !== 'prepared') {
    throw contractViolation('a stored issuance intent is not in the prepared stage', {
      intentId: row.intentId,
    });
  }
  return {
    intentId: row.intentId,
    companyId: row.companyId,
    principalId: row.principalId,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    caseId: row.caseId,
    verificationId: row.verificationId,
    challengeAlias: row.challengeAlias,
    issueKey: row.issueKey,
    settingsRevision: row.settingsRevision,
    attemptLimit: row.attemptLimit,
    resourceType: resourceTypeSchema.parse(row.resourceType),
    resourceId: row.resourceId,
    action: actionKindSchema.parse(row.action),
    subjectActorId: row.subjectActorId,
    contactRef: row.contactRef,
    contactKeyVersion: row.contactKeyVersion,
    connectorId: row.connectorId,
    state: 'prepared',
    startedAt: row.startedAt,
    expiresAt: row.expiresAt,
    preparedAt: row.preparedAt,
  };
}
