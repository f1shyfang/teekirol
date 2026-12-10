-- The persisted transcript visibility of one Conversations conversation.
--
-- Additive and forward-only, after 20261215200000_add_conversation_proof_settlement. No existing
-- column, row or trigger is changed: one new counter on `Conversation`, one new relation, two new
-- enum types, the triggers and checks described below, and the bounded backfill at the end.
--
-- What the database enforces here, so that no service can be written to skip it:
--   * a member only exists for a live conversation's own case: the row's `(companyId, conversationId,
--     caseId)` is a foreign key into the conversation's unique tuple, so it can only name the case of
--     the conversation it belongs to, and the insert refuses a retired conversation;
--   * the message has to be that conversation's own durable turn: the same case, on the
--     conversation's private web-chat address, with a recorded producer that proves the role the row
--     claims — the customer's authenticated inbound of this conversation's accepted receipt, the
--     system prompt or model reply whose turn provenance says so, or an operator's reply that
--     recorded the authenticated actor. A row whose producer is absent or of another kind is
--     excluded before membership: it cannot be stamped at all;
--   * the sequence is the committed visibility order: it is above every sequence the conversation
--     already has and never above the conversation's own counter, which the writer advances under the
--     conversation row lock before the member is written;
--   * the member is written once and is never rewritten or removed, and `(companyId, messageId)` is
--     unique, so an exact message belongs to at most one conversation's index in the whole tenant.
--
-- The relation holds opaque identifiers, a proven role and provenance, and the member's own recorded
-- instant. It has no column for text, a claim, a projection, a subject, a credential or a delivery.
--
-- The backfill at the end touches only rows this release can prove on its own: an API conversation,
-- the admitted inbound of its own accepted receipt, and the one prompt its issuance intent committed
-- and whose producer is the system prompt. Nothing generic, no legacy case and no unstamped row is
-- included, and a conversation whose members cannot be proven keeps none.

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "visibilityCounter" BIGINT NOT NULL DEFAULT 0;

-- CreateEnum
CREATE TYPE "ConversationTranscriptRole" AS ENUM ('customer', 'assistant', 'adviser');

-- CreateEnum
CREATE TYPE "ConversationTranscriptProvenance" AS ENUM ('receipt_linked_inbound', 'issued_prompt', 'model_reply', 'operator_reply');

-- CreateTable
-- One message of one conversation's transcript index, at its committed visibility sequence.
CREATE TABLE "ConversationMessageVisibility" (
    "companyId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "sequence" BIGINT NOT NULL,
    "messageId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "role" "ConversationTranscriptRole" NOT NULL,
    "provenance" "ConversationTranscriptProvenance" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationMessageVisibility_pkey" PRIMARY KEY ("companyId", "conversationId", "sequence"),
    -- The committed visibility order is positive and starts at one.
    CONSTRAINT "ConversationMessageVisibility_sequence_positive" CHECK ("sequence" >= 1),
    -- Exactly the four proven pairs: a customer turn is the receipt-linked inbound, an assistant turn
    -- is the published prompt or the model's reply, and an adviser turn is an operator's reply.
    CONSTRAINT "ConversationMessageVisibility_proven_role" CHECK (
      ("role" = 'customer'::"ConversationTranscriptRole"
        AND "provenance" = 'receipt_linked_inbound'::"ConversationTranscriptProvenance")
      OR ("role" = 'assistant'::"ConversationTranscriptRole"
        AND "provenance" IN ('issued_prompt'::"ConversationTranscriptProvenance",
                             'model_reply'::"ConversationTranscriptProvenance"))
      OR ("role" = 'adviser'::"ConversationTranscriptRole"
        AND "provenance" = 'operator_reply'::"ConversationTranscriptProvenance")
    )
);

-- CreateIndex
-- One membership per exact stamped message, in the whole tenant.
CREATE UNIQUE INDEX "ConversationMessageVisibility_message_key" ON "ConversationMessageVisibility"("companyId", "messageId");

-- AddForeignKey
-- The member names the exact case of the conversation it belongs to, never another.
ALTER TABLE "ConversationMessageVisibility" ADD CONSTRAINT "ConversationMessageVisibility_conversation_fkey"
  FOREIGN KEY ("companyId", "conversationId", "caseId") REFERENCES "Conversation"("companyId", "conversationId", "caseId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The member is that exact durable message, not a second row that repeats its id.
ALTER TABLE "ConversationMessageVisibility" ADD CONSTRAINT "ConversationMessageVisibility_message_fkey"
  FOREIGN KEY ("companyId", "messageId") REFERENCES "CaseMessage"("companyId", "messageId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- A member only exists for the turn its own producer proves.
--
-- Everything this trigger reads was committed in the writer's own transaction: the conversation and
-- its attached case, the message and its recorded turn provenance, the accepted receipt that admitted
-- the inbound, or the issuance intent that committed the prompt. The comparison is what makes a member
-- impossible to invent: a row cannot claim a role the direction and producer do not show, cannot join
-- another conversation's case or address, and cannot index a message whose provenance is unknown.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationMessageVisibility_require_proven_member"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  live_conversation boolean;
  committed_order bigint;
  proven_member boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM "Conversation" c
    WHERE c."companyId" = NEW."companyId"
      AND c."conversationId" = NEW."conversationId"
      AND c."caseId" = NEW."caseId"
      AND c."retiredAt" IS NULL
  ) INTO live_conversation;

  IF NOT live_conversation THEN
    RAISE EXCEPTION 'a transcript member only exists for the live conversation of its own case'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- The sequence is a committed position of this conversation: above every position it already has
  -- and never above the counter its writer advanced under the conversation row lock.
  SELECT c."visibilityCounter" INTO committed_order
  FROM "Conversation" c
  WHERE c."companyId" = NEW."companyId"
    AND c."conversationId" = NEW."conversationId";

  IF NEW."sequence" > committed_order OR NEW."sequence" <= COALESCE((
    SELECT max(v."sequence")
    FROM "ConversationMessageVisibility" v
    WHERE v."companyId" = NEW."companyId"
      AND v."conversationId" = NEW."conversationId"
  ), 0) THEN
    RAISE EXCEPTION 'a transcript member takes the next committed visibility sequence'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM "CaseMessage" m
    JOIN "Conversation" c
      ON c."companyId" = m."companyId"
     AND c."conversationId" = NEW."conversationId"
     AND c."caseId" = m."caseId"
    JOIN "AnalyticsTurnProvenance" p
      ON p."companyId" = m."companyId"
     AND p."messageId" = m."messageId"
     AND p."direction" = m."direction"
    WHERE m."companyId" = NEW."companyId"
      AND m."messageId" = NEW."messageId"
      AND m."caseId" = NEW."caseId"
      AND m."channel" = 'web_chat'::"Channel"
      AND m."address" = c."address"
      AND (
        (
          NEW."role" = 'customer'::"ConversationTranscriptRole"
          AND NEW."provenance" = 'receipt_linked_inbound'::"ConversationTranscriptProvenance"
          AND m."direction" = 'inbound'::"MessageDirection"
          AND m."deliveryAuthenticated" IS TRUE
          AND p."authorKind" = 'customer'::"AnalyticsAuthorKind"
          AND p."authenticated" IS TRUE
          AND EXISTS (
            SELECT 1
            FROM "ConversationReceipt" r
            WHERE r."companyId" = NEW."companyId"
              AND r."conversationId" = NEW."conversationId"
              AND r."messageId" = m."messageId"
              AND r."state" IN ('accepted'::"ConversationReceiptState", 'spent'::"ConversationReceiptState")
          )
        )
        OR (
          NEW."role" = 'assistant'::"ConversationTranscriptRole"
          AND NEW."provenance" = 'issued_prompt'::"ConversationTranscriptProvenance"
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'system'::"AnalyticsAuthorKind"
          AND EXISTS (
            SELECT 1
            FROM "CaseMessage" held
            JOIN "ConversationReceipt" r
              ON r."companyId" = held."companyId"
             AND r."conversationId" = NEW."conversationId"
             AND r."messageId" = held."messageId"
            JOIN "ConversationIssuanceIntent" i
              ON i."companyId" = NEW."companyId"
             AND i."conversationId" = NEW."conversationId"
             AND i."clientMessageId" = r."clientMessageId"
            WHERE held."companyId" = NEW."companyId"
              AND held."caseId" = NEW."caseId"
              AND held."direction" = 'inbound'::"MessageDirection"
              AND m."inReplyToMessageId" = held."messageId"
              AND i."caseId" = NEW."caseId"
              AND i."promptedAt" IS NOT NULL
          )
        )
        OR (
          NEW."role" = 'assistant'::"ConversationTranscriptRole"
          AND NEW."provenance" = 'model_reply'::"ConversationTranscriptProvenance"
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'automation'::"AnalyticsAuthorKind"
        )
        OR (
          NEW."role" = 'adviser'::"ConversationTranscriptRole"
          AND NEW."provenance" = 'operator_reply'::"ConversationTranscriptProvenance"
          AND m."direction" = 'outbound'::"MessageDirection"
          AND p."authorKind" = 'operator'::"AnalyticsAuthorKind"
          AND p."authorActorId" IS NOT NULL
        )
      )
  ) INTO proven_member;

  IF NOT proven_member THEN
    RAISE EXCEPTION 'a transcript member records the turn its own direction and producer prove'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationMessageVisibility_require_proven_member"
  BEFORE INSERT ON "ConversationMessageVisibility"
  FOR EACH ROW EXECUTE FUNCTION "ConversationMessageVisibility_require_proven_member"();

-- ---------------------------------------------------------------------------
-- A member is written once and is never rewritten or removed.
--
-- No update and no delete of a committed member is possible. A disposable-database reset is not a row
-- mutation and stays available to the operator — `TRUNCATE "Company" CASCADE`, the reset the
-- repository harness performs, reaches this table through its foreign keys — so no TRUNCATE guard is
-- added here. Nothing in a running composition ever truncates it.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationMessageVisibility_write_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a transcript member is written once and never rewritten or removed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationMessageVisibility_write_once"
  BEFORE UPDATE OR DELETE ON "ConversationMessageVisibility"
  FOR EACH ROW EXECUTE FUNCTION "ConversationMessageVisibility_write_once"();

-- ---------------------------------------------------------------------------
-- The bounded backfill of members this release can prove on its own.
--
-- It is deliberately narrow. A candidate exists only for an API conversation that already has a case,
-- and only in one of two shapes:
--   * the customer's admitted inbound: a receipt of this exact conversation names the message, the
--     receipt is accepted or spent, and the message is that case's inbound on the conversation's own
--     private web-chat address, authenticated by the intake, with the recorded customer producer;
--   * the challenge prompt the issuance committed: it replies to that exact admitted inbound, the
--     active issuance intent of the same `(C, M)` and case carries `promptedAt`, and the recorded
--     producer of the reply is the system prompt.
--
-- Nothing else is backfilled: no legacy case has a `Conversation` row at all, an API row without a
-- receipt or without the committed prompt and its exact producer is left out, and a conversation
-- whose members cannot be proven keeps none rather than a guess. The sequence is deterministic — the
-- member's own recorded instant, then its id — so a rerun of this migration on the same rows assigns
-- the same positions.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE "conversation_visibility_backfill" AS
SELECT DISTINCT
  candidate."companyId",
  candidate."conversationId",
  candidate."caseId",
  candidate."messageId",
  candidate."role",
  candidate."provenance",
  candidate."createdAt"
FROM (
  SELECT
    c."companyId",
    c."conversationId",
    c."caseId",
    m."messageId",
    'customer'::"ConversationTranscriptRole" AS "role",
    'receipt_linked_inbound'::"ConversationTranscriptProvenance" AS "provenance",
    m."createdAt"
  FROM "Conversation" c
  JOIN "ConversationReceipt" r
    ON r."companyId" = c."companyId"
   AND r."conversationId" = c."conversationId"
   AND r."messageId" IS NOT NULL
   AND r."state" IN ('accepted'::"ConversationReceiptState", 'spent'::"ConversationReceiptState")
  JOIN "CaseMessage" m
    ON m."companyId" = c."companyId"
   AND m."messageId" = r."messageId"
   AND m."caseId" = c."caseId"
   AND m."direction" = 'inbound'::"MessageDirection"
   AND m."channel" = 'web_chat'::"Channel"
   AND m."address" = c."address"
   AND m."deliveryAuthenticated" IS TRUE
  JOIN "AnalyticsTurnProvenance" p
    ON p."companyId" = m."companyId"
   AND p."messageId" = m."messageId"
   AND p."direction" = 'inbound'::"MessageDirection"
   AND p."authorKind" = 'customer'::"AnalyticsAuthorKind"
   AND p."authenticated" IS TRUE
  WHERE c."caseId" IS NOT NULL
    AND c."retiredAt" IS NULL

  UNION

  SELECT
    c."companyId",
    c."conversationId",
    c."caseId",
    prompt."messageId",
    'assistant'::"ConversationTranscriptRole" AS "role",
    'issued_prompt'::"ConversationTranscriptProvenance" AS "provenance",
    prompt."createdAt"
  FROM "Conversation" c
  JOIN "ConversationReceipt" r
    ON r."companyId" = c."companyId"
   AND r."conversationId" = c."conversationId"
   AND r."messageId" IS NOT NULL
  JOIN "ConversationIssuanceIntent" i
    ON i."companyId" = c."companyId"
   AND i."conversationId" = c."conversationId"
   AND i."clientMessageId" = r."clientMessageId"
   AND i."caseId" = c."caseId"
   AND i."promptedAt" IS NOT NULL
  JOIN "CaseMessage" held
    ON held."companyId" = c."companyId"
   AND held."messageId" = r."messageId"
   AND held."caseId" = c."caseId"
   AND held."direction" = 'inbound'::"MessageDirection"
  JOIN "CaseMessage" prompt
    ON prompt."companyId" = c."companyId"
   AND prompt."caseId" = c."caseId"
   AND prompt."direction" = 'outbound'::"MessageDirection"
   AND prompt."channel" = 'web_chat'::"Channel"
   AND prompt."address" = c."address"
   AND prompt."inReplyToMessageId" = held."messageId"
  JOIN "AnalyticsTurnProvenance" p
    ON p."companyId" = prompt."companyId"
   AND p."messageId" = prompt."messageId"
   AND p."direction" = 'outbound'::"MessageDirection"
   AND p."authorKind" = 'system'::"AnalyticsAuthorKind"
  WHERE c."caseId" IS NOT NULL
    AND c."retiredAt" IS NULL
) candidate;

-- The counter is set before the members are written, because the insert trigger refuses a sequence
-- that is above the conversation's committed order.
UPDATE "Conversation" c
SET "visibilityCounter" = counted."memberCount"
FROM (
  SELECT b."companyId", b."conversationId", count(*)::bigint AS "memberCount"
  FROM "conversation_visibility_backfill" b
  GROUP BY b."companyId", b."conversationId"
) counted
WHERE c."companyId" = counted."companyId"
  AND c."conversationId" = counted."conversationId";

INSERT INTO "ConversationMessageVisibility" (
  "companyId", "conversationId", "sequence", "messageId", "caseId", "role", "provenance", "createdAt"
)
SELECT
  b."companyId",
  b."conversationId",
  row_number() OVER (
    PARTITION BY b."companyId", b."conversationId"
    ORDER BY b."createdAt", b."messageId"
  ),
  b."messageId",
  b."caseId",
  b."role",
  b."provenance",
  b."createdAt"
FROM "conversation_visibility_backfill" b;

DROP TABLE "conversation_visibility_backfill";
