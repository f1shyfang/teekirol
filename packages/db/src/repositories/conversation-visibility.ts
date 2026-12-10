/**
 * The persisted transcript index of one Conversations conversation.
 *
 * The page of an attached Conversations case is *membership*, not a query over whatever the case's
 * transcript happens to hold. This module owns the additive relation that records that membership and
 * the counter it is allocated from, and it is the only place that reads or writes either:
 *
 * - `Conversation.visibilityCounter` — the committed visibility order of one conversation. A stamp
 *   takes the conversation row lock, advances it and writes the member that cites the new value, so
 *   `sequence` follows the order writers actually committed in, not a business timestamp. A page can
 *   therefore seek strictly after the cursor's last position up to a watermark it captured, and a
 *   message attached later can never be spliced in front of a page already handed out;
 * - `ConversationMessageVisibility` — one member per exact stamped message, keyed by
 *   `(companyId, conversationId, sequence)` and unique by `(companyId, messageId)`. It holds the
 *   conversation, the case, the message, the proven role and provenance, and the message's own
 *   recorded instant. It holds no text, no claim and no projection: content is projected later, under
 *   the authorization and revision in force at that read.
 *
 * Two writers stamp, each in the transaction that already authorized the turn: the first-case bind
 * stamps the admitted inbound it attached, and the issuance lifecycle stamps the one prompt it
 * published. Nothing else writes here, no legacy writer is touched, and nothing is inferred from a
 * stored string or an unstamped row — a message whose direction and recorded producer do not prove
 * the claimed role is refused, so it never enters the index at all.
 *
 * The stamps are checked here *and* by the migration's trigger, in the codebase's established shape:
 * this module answers a typed refusal without aborting the caller's transaction, and the trigger is
 * the backstop no service can skip. Both compare exactly the same facts, and both are the authority
 * on them: the accepted receipt of this conversation, the committed issuance prompt, and the turn
 * provenance a trusted caller recorded in the message's own transaction.
 */
import { Prisma } from '@prisma/client';

import { readActiveHandoff } from '../read.js';
import { assertCompany, type RepositoryContext } from '../context.js';
import { contractViolation } from '../errors.js';

/** The role one member speaks as, as the page reports it. It is proven, never derived. */
export type TranscriptRole = 'customer' | 'assistant' | 'adviser';

/**
 * How the writer proved whose turn the member is.
 *
 * Each value names rows the stamping transaction committed: the accepted receipt that admitted the
 * inbound, the issuance intent whose prompt was published, or the producer of the outbound reply.
 */
export type TranscriptProvenance =
  | 'receipt_linked_inbound'
  | 'issued_prompt'
  | 'model_reply'
  | 'operator_reply';

/**
 * The one provenance each role can be stamped with.
 *
 * It mirrors the migration's `ConversationMessageVisibility_proven_role` check: a pair outside this
 * table has no meaning, so it is refused before anything is written rather than stored as a role
 * nobody proved.
 */
export const TRANSCRIPT_PROVENANCES: Readonly<Record<TranscriptRole, readonly TranscriptProvenance[]>> = {
  customer: ['receipt_linked_inbound'],
  assistant: ['issued_prompt', 'model_reply'],
  adviser: ['operator_reply'],
};

/** Whether a role and provenance pair is one the relation and the stamp accept. */
export function isStampedTranscriptPair(role: string, provenance: string): boolean {
  const proven = (TRANSCRIPT_PROVENANCES as Readonly<Record<string, readonly string[]>>)[role];
  return proven !== undefined && proven.includes(provenance);
}

/** The bounded page size a caller may ask for: one row at a time, up to a defensible maximum. */
export const MIN_TRANSCRIPT_PAGE = 1;
export const MAX_TRANSCRIPT_PAGE = 100;

/** The statuses a handoff may report: exactly the ones the contract admits. */
const REPORTABLE_HANDOFF_STATUSES = ['requested', 'accepted', 'in_progress', 'completed', 'cancelled'] as const;

/** One member of one conversation's transcript index: membership and its stable metadata only. */
export interface TranscriptMember {
  /** The committed visibility position, allocated from the conversation's own counter. */
  readonly sequence: bigint;
  /** The exact message this member is. The projection later reads its content under its own checks. */
  readonly messageId: string;
  readonly caseId: string;
  readonly role: TranscriptRole;
  readonly provenance: TranscriptProvenance;
  /** The message's own recorded instant, copied at stamp time and never rewritten. */
  readonly createdAt: Date;
}

/**
 * One stamp.
 *
 * The caller names the conversation, its case, the exact message and the role it proved; it never
 * supplies the sequence, the instant or an address. Every one of those is read from the rows the
 * stamp already depends on.
 */
export interface StampTranscriptMemberInput {
  readonly companyId: string;
  readonly conversationId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly role: TranscriptRole;
  readonly provenance: TranscriptProvenance;
}

/**
 * Why a stamp wrote nothing.
 *
 * `not_a_pair` is a role and provenance that never go together; `conversation_absent` a conversation
 * that is gone, retired, or no longer naming this case; `message_not_proven` a message that is not
 * this conversation's own turn in the shape the role claims. None of them is retryable as it stands,
 * and none of them writes anything.
 */
export type TranscriptStampRefusal = 'not_a_pair' | 'conversation_absent' | 'message_not_proven';

/**
 * The typed outcome of one stamp.
 *
 * `already_stamped` is the idempotent answer for a message this conversation already indexes: a
 * retried writer learns the position it has and writes nothing. `sequence` is the committed position
 * either way.
 */
export type StampTranscriptMemberResult =
  | { readonly kind: 'stamped'; readonly sequence: bigint }
  | { readonly kind: 'already_stamped'; readonly sequence: bigint }
  | { readonly kind: 'refused'; readonly reason: TranscriptStampRefusal };

/**
 * The first page's watermark: the conversation's committed visibility order when the page started.
 *
 * A cursor carries this number, so every later page of the same walk reads only members that were
 * already committed when the walk began. `retiredAt` is reported so a caller refuses a retired
 * conversation rather than paginating one that retired underneath it.
 */
export interface TranscriptWatermark {
  readonly conversationId: string;
  readonly caseId: string | null;
  readonly committed: bigint;
  readonly retiredAt: Date | null;
}

/** One page request: the position to read after, the watermark it may not cross, and its size. */
export interface ReadTranscriptPageInput {
  readonly companyId: string;
  readonly conversationId: string;
  /** The last scanned sequence of the previous page, or null for the first page. */
  readonly after: bigint | null;
  /** The committed high water the first page captured. No member above it is ever returned. */
  readonly watermark: bigint;
  readonly limit: number;
}

/** One page of members, in committed order, and whether a later page has any. */
export interface TranscriptMemberPage {
  readonly members: readonly TranscriptMember[];
  readonly hasMore: boolean;
}

/**
 * The handoff a state read may report: the active row, then the latest by creation and id, limited to
 * the contract's own statuses. Its request and next-step summaries are withheld here — a projection
 * reads them later under the revision in force, never this port.
 */
export interface TranscriptHandoff {
  readonly handoffId: string;
  readonly status: (typeof REPORTABLE_HANDOFF_STATUSES)[number];
  readonly createdAt: Date;
}

/** The exact response of `readPage` before the transport decides what to do with it. */
export function assembleTranscriptPage(
  rows: readonly TranscriptMember[],
  limit: number,
): TranscriptMemberPage {
  // The seek asks for one row more than the page, so a full page that has a successor is told apart
  // from a page that happens to end exactly at the last member.
  return { members: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** Whether a caller's page size is one this port reads. */
export function isTranscriptPageSize(limit: number): boolean {
  return Number.isInteger(limit) && limit >= MIN_TRANSCRIPT_PAGE && limit <= MAX_TRANSCRIPT_PAGE;
}

export interface ConversationVisibilityRepository {
  /**
   * Make one message a member of its conversation's transcript, in this transaction.
   *
   * The conversation row is locked and its counter advanced only for a message whose role the rows
   * prove, so the sequence is the committed order and a refused stamp leaves no gap and writes
   * nothing. A message this conversation already indexes answers with the position it has.
   */
  stamp(input: StampTranscriptMemberInput): Promise<StampTranscriptMemberResult>;
  /** The committed visibility order of one conversation, or null when it does not exist here. */
  readWatermark(input: { readonly companyId: string; readonly conversationId: string }): Promise<TranscriptWatermark | null>;
  /**
   * One page of members, ascending, strictly after `after` and never above `watermark`.
   *
   * The read is membership only: no text, no claim and no projection leaves the database.
   */
  readPage(input: ReadTranscriptPageInput): Promise<TranscriptMemberPage>;
  /** The handoff a state read may report, or null when this conversation has none. */
  readLatestHandoff(input: { readonly companyId: string; readonly conversationId: string }): Promise<TranscriptHandoff | null>;
}

interface ConversationRow {
  readonly caseId: string | null;
  readonly address: string;
  readonly visibilityCounter: bigint;
  readonly retiredAt: Date | null;
}

interface ExistingMemberRow {
  readonly conversationId: string;
  readonly sequence: bigint;
}

interface MemberRow {
  readonly sequence: bigint;
  readonly messageId: string;
  readonly caseId: string;
  readonly role: string;
  readonly provenance: string;
  readonly createdAt: Date;
}

interface WatermarkRow {
  readonly conversationId: string;
  readonly caseId: string | null;
  readonly visibilityCounter: bigint;
  readonly retiredAt: Date | null;
}

const ROLES: ReadonlySet<string> = new Set<TranscriptRole>(['customer', 'assistant', 'adviser']);
const PROVENANCES: ReadonlySet<string> = new Set<TranscriptProvenance>([
  'receipt_linked_inbound',
  'issued_prompt',
  'model_reply',
  'operator_reply',
]);

function toMember(row: MemberRow): TranscriptMember {
  if (!ROLES.has(row.role) || !PROVENANCES.has(row.provenance)) {
    // The relation's check constraint only admits the four proven pairs, so a row outside them is a
    // schema disagreement rather than a member this port may hand on.
    throw contractViolation('a transcript member carries a role and provenance the relation admits', {
      role: row.role,
      provenance: row.provenance,
    });
  }
  return {
    sequence: row.sequence,
    messageId: row.messageId,
    caseId: row.caseId,
    role: row.role as TranscriptRole,
    provenance: row.provenance as TranscriptProvenance,
    createdAt: row.createdAt,
  };
}

export function createConversationVisibilityRepository(
  context: RepositoryContext,
): ConversationVisibilityRepository {
  const { tx } = context;

  /**
   * The proof one message is the turn a role claims.
   *
   * It repeats the migration's own comparison rather than a weaker one: the message is this
   * conversation's turn on its own private web-chat address, its recorded producer agrees with the
   * direction, and the role-specific fact the writer committed is present. `$role`/`$provenance` are
   * bound parameters, so the branch is chosen by the called pair and not by string concatenation.
   */
  function provenMemberFilter(input: StampTranscriptMemberInput): Prisma.Sql {
    const customer = input.role === 'customer';
    const prompt = input.provenance === 'issued_prompt';
    const model = input.provenance === 'model_reply';
    const adviser = input.provenance === 'operator_reply';
    return Prisma.sql`
      m."companyId" = ${input.companyId}::uuid
      AND m."messageId" = ${input.messageId}::uuid
      AND m."caseId" = c."caseId"
      AND m."caseId" = ${input.caseId}::uuid
      AND m."channel" = 'web_chat'::"Channel"
      AND m."address" = c."address"
      AND p."companyId" = m."companyId"
      AND p."messageId" = m."messageId"
      AND p."direction" = m."direction"
      AND (
        (
          ${customer}::boolean
          AND m."direction" = 'inbound'::"MessageDirection"
          AND m."deliveryAuthenticated" IS TRUE
          AND p."authorKind" = 'customer'::"AnalyticsAuthorKind"
          AND p."authenticated" IS TRUE
          AND EXISTS (
            SELECT 1
            FROM "ConversationReceipt" r
            WHERE r."companyId" = c."companyId"
              AND r."conversationId" = c."conversationId"
              AND r."messageId" = m."messageId"
              AND r."state" IN ('accepted'::"ConversationReceiptState", 'spent'::"ConversationReceiptState")
          )
        )
        OR (
          ${prompt}::boolean
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'system'::"AnalyticsAuthorKind"
          AND EXISTS (
            SELECT 1
            FROM "CaseMessage" held
            JOIN "ConversationReceipt" r
              ON r."companyId" = held."companyId"
             AND r."conversationId" = c."conversationId"
             AND r."messageId" = held."messageId"
            JOIN "ConversationIssuanceIntent" i
              ON i."companyId" = c."companyId"
             AND i."conversationId" = c."conversationId"
             AND i."clientMessageId" = r."clientMessageId"
            WHERE held."companyId" = c."companyId"
              AND held."caseId" = c."caseId"
              AND held."direction" = 'inbound'::"MessageDirection"
              AND m."inReplyToMessageId" = held."messageId"
              AND i."caseId" = c."caseId"
              AND i."promptedAt" IS NOT NULL
          )
        )
        OR (
          ${model}::boolean
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'automation'::"AnalyticsAuthorKind"
        )
        OR (
          ${adviser}::boolean
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'operator'::"AnalyticsAuthorKind"
          AND p."authorActorId" IS NOT NULL
        )
      )
    `;
  }

  return {
    async stamp(input: StampTranscriptMemberInput): Promise<StampTranscriptMemberResult> {
      assertCompany(context, input.companyId);
      if (!isStampedTranscriptPair(input.role, input.provenance)) {
        return { kind: 'refused', reason: 'not_a_pair' };
      }

      // The conversation is locked first, and for the whole stamp: the sequence it is given is the
      // next committed position, so nothing else may advance the counter between that read and the
      // member that cites it. It is also where a retired or re-linked conversation is refused.
      const conversations = await tx.$queryRaw<ConversationRow[]>`
        SELECT "caseId", "address", "visibilityCounter", "retiredAt"
        FROM "Conversation"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
        FOR UPDATE
      `;
      const conversation = conversations[0];
      if (conversation === undefined || conversation.retiredAt !== null) {
        return { kind: 'refused', reason: 'conversation_absent' };
      }
      if (conversation.caseId === null || conversation.caseId !== input.caseId) {
        return { kind: 'refused', reason: 'conversation_absent' };
      }

      // A message is one member of one index: an existing row is the answer for a repeated stamp,
      // and a row of another conversation means this id is not this conversation's to index.
      const existing = await tx.$queryRaw<ExistingMemberRow[]>`
        SELECT "conversationId", "sequence"
        FROM "ConversationMessageVisibility"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "messageId" = ${input.messageId}::uuid
      `;
      const stamped = existing[0];
      if (stamped !== undefined) {
        return stamped.conversationId === input.conversationId
          ? { kind: 'already_stamped', sequence: stamped.sequence }
          : { kind: 'refused', reason: 'message_not_proven' };
      }

      // The proof, read under the conversation lock this call holds. The migration repeats exactly
      // this comparison as a trigger, so a stamp that skipped it could not commit either.
      const proven = await tx.$queryRaw<{ createdAt: Date }[]>`
        SELECT m."createdAt"
        FROM "CaseMessage" m
        JOIN "Conversation" c
          ON c."companyId" = m."companyId"
         AND c."conversationId" = ${input.conversationId}::uuid
         AND c."caseId" = m."caseId"
         AND c."retiredAt" IS NULL
        JOIN "AnalyticsTurnProvenance" p
          ON p."companyId" = m."companyId"
         AND p."messageId" = m."messageId"
         AND p."direction" = m."direction"
        WHERE ${provenMemberFilter(input)}
      `;
      const member = proven[0];
      if (member === undefined) {
        return { kind: 'refused', reason: 'message_not_proven' };
      }

      // The counter is advanced before the member is written, because the migration refuses a
      // sequence above the conversation's committed order. Both writes commit with the caller's
      // transaction, so a refused or aborted stamp leaves no position allocated.
      const advanced = await tx.$queryRaw<{ visibilityCounter: bigint }[]>`
        UPDATE "Conversation"
        SET "visibilityCounter" = "visibilityCounter" + 1
        WHERE "companyId" = ${input.companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
        RETURNING "visibilityCounter"
      `;
      const sequence = advanced[0]?.visibilityCounter;
      if (sequence === undefined) {
        throw contractViolation('the conversation disappeared while its transcript was stamped', {
          conversationId: input.conversationId,
        });
      }

      await tx.$executeRaw`
        INSERT INTO "ConversationMessageVisibility" (
          "companyId", "conversationId", "sequence", "messageId", "caseId", "role", "provenance", "createdAt"
        )
        VALUES (
          ${input.companyId}::uuid,
          ${input.conversationId}::uuid,
          ${sequence.toString()}::bigint,
          ${input.messageId}::uuid,
          ${input.caseId}::uuid,
          ${input.role}::"ConversationTranscriptRole",
          ${input.provenance}::"ConversationTranscriptProvenance",
          ${member.createdAt.toISOString()}::timestamptz
        )
      `;
      return { kind: 'stamped', sequence };
    },

    async readWatermark(input: {
      readonly companyId: string;
      readonly conversationId: string;
    }): Promise<TranscriptWatermark | null> {
      assertCompany(context, input.companyId);
      const rows = await tx.$queryRaw<WatermarkRow[]>`
        SELECT "conversationId", "caseId", "visibilityCounter", "retiredAt"
        FROM "Conversation"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
      `;
      const row = rows[0];
      if (row === undefined) return null;
      return {
        conversationId: row.conversationId,
        caseId: row.caseId,
        committed: row.visibilityCounter,
        retiredAt: row.retiredAt,
      };
    },

    async readPage(input: ReadTranscriptPageInput): Promise<TranscriptMemberPage> {
      assertCompany(context, input.companyId);
      if (!isTranscriptPageSize(input.limit)) {
        throw contractViolation('a transcript page size is a positive integer within its bound', {
          limit: input.limit,
        });
      }
      if (input.after !== null && input.after < 0n) {
        throw contractViolation('a transcript page starts after a committed position', {
          after: input.after.toString(),
        });
      }
      const afterFilter =
        input.after === null ? Prisma.empty : Prisma.sql`AND "sequence" > ${input.after.toString()}::bigint`;
      // One row beyond the page is read so the caller learns whether a successor exists, without a
      // second count and without ever reading past the watermark the first page captured.
      const rows = await tx.$queryRaw<MemberRow[]>`
        SELECT "sequence", "messageId", "caseId", "role", "provenance", "createdAt"
        FROM "ConversationMessageVisibility"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
          AND "sequence" <= ${input.watermark.toString()}::bigint
          ${afterFilter}
        ORDER BY "sequence" ASC
        LIMIT ${input.limit + 1}
      `;
      return assembleTranscriptPage(rows.map(toMember), input.limit);
    },

    async readLatestHandoff(input: {
      readonly companyId: string;
      readonly conversationId: string;
    }): Promise<TranscriptHandoff | null> {
      assertCompany(context, input.companyId);
      // The conversation's own case is the only way to its handoffs, so the case is read from the
      // conversation rather than taken from the caller.
      const rows = await tx.$queryRaw<{ caseId: string | null }[]>`
        SELECT "caseId"
        FROM "Conversation"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "conversationId" = ${input.conversationId}::uuid
      `;
      const caseId = rows[0]?.caseId ?? null;
      if (caseId === null) return null;

      // The active row first, through the existing read helper, so a state read never reports an
      // older request while one is being worked. Otherwise the latest by creation time and id.
      const active = await readActiveHandoff(tx, input.companyId, caseId);
      const stored =
        active ??
        (await tx.handoffRecord.findFirst({
          where: { companyId: input.companyId, caseId, status: { in: [...REPORTABLE_HANDOFF_STATUSES] } },
          orderBy: [{ createdAt: 'desc' }, { handoffId: 'asc' }],
        }));
      if (stored === null) return null;
      const status = REPORTABLE_HANDOFF_STATUSES.find((value) => value === stored.status);
      if (status === undefined) return null;
      // The shared read helper answers in the contract's own instant format and the row read here in
      // the stored one, so both are reported as the same type.
      const createdAt =
        typeof stored.createdAt === 'string' ? new Date(stored.createdAt) : stored.createdAt;
      return { handoffId: stored.handoffId, status, createdAt };
    },
  };
}
