-- Conversations API credentials, ownership, durable intake and the sole unresolved turn.
--
-- Additive only, after 20261215150000_bind_case_origin_capability. No existing column, trigger or
-- row is changed: the statements that touch an existing relation are new foreign keys into
-- Company, ServiceCase, GuardDecisionRecord, GuardInboxCheckpoint and CaseOriginRecord, one added
-- unique index on GuardInboxCheckpoint, and three narrow triggers that protect a row only once a
-- conversation depends on it.
--
-- What the database enforces here, so that a service cannot be written to skip it:
--   * credential and ownership scoping carries the *principal*, not just the company. A kid
--     belongs to exactly one principal's company and endpoint, an owner to exactly one principal,
--     a subject alias to the principal of the owner it names, a conversation to the principal of
--     its owner, and an admitted receipt to the principal of its conversation, its admitting kid
--     and every reauthorized kid. An alias for principal B cannot be hung off the owner of
--     principal A in the same company, and an admitting or retried kid cannot come from a sibling
--     principal, because the foreign keys overlap on (companyId, principalId);
--   * the internal session id and the address are independently generated random UUIDv4 values in
--     the reserved `conversations-session_` and `conversations-address_` namespaces, refused if
--     they are the public conversation id, so neither has the shape of a legacy session or address
--     and neither is predictable from C;
--   * a conversation keeps one start key K per owner for the owner's lifetime, and
--     (companyId, caseId) is unique: one case per API conversation and one conversation per API
--     case. The link is accepted only to a proven `conversations_v1` origin whose capability is
--     `read_and_handoff` and whose original customer participant carries exactly this
--     conversation's address, so the existing capability fence keeps every booking mutation
--     refused. The case link and that participant address are immutable afterwards;
--   * (conversationId, clientMessageId) is unique: one receipt per admitted M. An admitted receipt
--     carries its derived message id, delivery, acceptance time, admission ordinal, replay
--     deadline, admitting kid, decision, checkpoint and exact-text witness; a `negative` tombstone
--     carries none of them, and a `spent` receipt keeps identity and decision but loses payload,
--     witness and retry binding. The shape check makes each of those sets exact, so a missing retry
--     identity is never answered from a fabricated admission;
--   * the receipt's checkpoint is a tenant-scoped composite foreign key, and a deferred check
--     requires it to carry this receipt's own delivery, message and decision, with that decision
--     the bound intake verdict. Retention must clear the receipt before deleting the checkpoint;
--     the foreign key refuses the reverse order;
--   * the reauthorization history is append-only with one row per binding event, so A→B→A keeps
--     all three, and a deferred check ties the receipt's eligible kid to the highest sequence;
--   * the conversation's sole unresolved turn is a row keyed by the conversation whose foreign key
--     also carries the occupying receipt's state. Only `accepted` can be named, so a competing
--     message is refused by the primary key before it can consume a key, with or without a case,
--     and a receipt cannot be spent while its slot is still occupied.
--
-- Retention is expressed in columns the services can sweep: `Conversation.retireAt` and
-- `retiredAt`, `ConversationReceipt.replayExpiresAt`, `witnessExpiresAt` and `disposedAt`. The gate
-- window is bounded at 24 hours from acceptance, so no writer can make a witness or a replay access
-- more durable than that. At expiry the receipt loses its payload, checkpoint and witness and
-- becomes `spent`; the receipt and conversation rows themselves are retained as content-free
-- tombstones, which is why both are refused a DELETE. A guard refusal stays audit only: nothing
-- here writes a receipt, a decision or a checkpoint for one.

-- CreateEnum
CREATE TYPE "ConversationScope" AS ENUM ('conversations_start', 'conversations_send', 'conversations_read', 'conversations_verify');

-- CreateEnum
CREATE TYPE "ConversationReceiptState" AS ENUM ('accepted', 'negative', 'spent');

-- CreateTable
CREATE TABLE "ConversationPrincipal" (
    "principalId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "endpoint" VARCHAR(120) NOT NULL,
    "scopeCeiling" "ConversationScope"[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "retiredAt" TIMESTAMPTZ(3),

    CONSTRAINT "ConversationPrincipal_pkey" PRIMARY KEY ("principalId"),
    CONSTRAINT "ConversationPrincipal_endpoint_present"
      CHECK (char_length("endpoint") > 0),
    CONSTRAINT "ConversationPrincipal_scope_ceiling_present"
      CHECK ("scopeCeiling" IS NOT NULL AND cardinality("scopeCeiling") > 0),
    CONSTRAINT "ConversationPrincipal_retired_after_creation"
      CHECK ("retiredAt" IS NULL OR "retiredAt" >= "createdAt")
);

-- CreateTable
CREATE TABLE "ConversationKid" (
    "kidId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "endpoint" VARCHAR(120) NOT NULL,
    "keyDigest" VARCHAR(80) NOT NULL,
    "digestKeyVersion" VARCHAR(32) NOT NULL,
    "scopes" "ConversationScope"[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ConversationKid_pkey" PRIMARY KEY ("kidId"),
    CONSTRAINT "ConversationKid_key_version_present"
      CHECK (char_length("digestKeyVersion") > 0),
    CONSTRAINT "ConversationKid_scopes_present"
      CHECK ("scopes" IS NOT NULL AND cardinality("scopes") > 0),
    -- An expiry is always in the future of creation, whether it is written with the kid or
    -- tightened later for an explicit overlap.
    CONSTRAINT "ConversationKid_expiry_after_creation"
      CHECK ("expiresAt" IS NULL OR "expiresAt" > "createdAt"),
    CONSTRAINT "ConversationKid_revoked_after_creation"
      CHECK ("revokedAt" IS NULL OR "revokedAt" >= "createdAt")
);

-- CreateTable
CREATE TABLE "ConversationOwner" (
    "ownerId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationOwner_pkey" PRIMARY KEY ("ownerId")
);

-- CreateTable
CREATE TABLE "ConversationSubjectAlias" (
    "aliasId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "endpoint" VARCHAR(120) NOT NULL,
    "hmacKeyVersion" VARCHAR(32) NOT NULL,
    "subjectHmac" VARCHAR(80) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationSubjectAlias_pkey" PRIMARY KEY ("aliasId"),
    CONSTRAINT "ConversationAlias_hmac_present"
      CHECK (char_length("subjectHmac") > 0 AND char_length("hmacKeyVersion") > 0)
);

-- CreateTable
CREATE TABLE "Conversation" (
    "conversationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "startKey" UUID NOT NULL,
    "sessionId" VARCHAR(64) NOT NULL,
    "address" VARCHAR(64) NOT NULL,
    "caseId" UUID,
    "admissionCounter" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "retireAt" TIMESTAMPTZ(3) NOT NULL,
    "retiredAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("conversationId"),
    -- K is the partner's UUIDv4 idempotency key; it is stored as a UUID, not as text.
    CONSTRAINT "Conversation_start_key_uuidv4" CHECK (
      substring("startKey"::text, 15, 1) = '4'
      AND substring("startKey"::text, 20, 1) IN ('8', '9', 'a', 'b')
    ),
    -- The internal session id is private and namespaced: a random UUIDv4 under a prefix that no
    -- legacy session id and no client-chosen value can take, and never derived from C. A bare
    -- UUID would be indistinguishable from a legacy session id.
    CONSTRAINT "Conversation_session_namespace" CHECK (
      "sessionId" ~
        '^conversations-session_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND "sessionId" <> 'conversations-session_' || "conversationId"::text
    ),
    -- The address is its own independent random value in the reserved namespace, so it is neither
    -- adoptable by the legacy address resolver nor predictable from the public identifier.
    CONSTRAINT "Conversation_address_namespace" CHECK (
      "address" ~
        '^conversations-address_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND "address" <> 'conversations-address_' || "conversationId"::text
    ),
    CONSTRAINT "Conversation_admission_counter_nonnegative" CHECK ("admissionCounter" >= 0),
    CONSTRAINT "Conversation_retire_after_creation" CHECK ("retireAt" > "createdAt"),
    CONSTRAINT "Conversation_retired_after_creation"
      CHECK ("retiredAt" IS NULL OR "retiredAt" >= "createdAt")
);

-- CreateTable
CREATE TABLE "ConversationReceipt" (
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "messageId" UUID,
    "inboundRef" VARCHAR(200),
    "acceptedAt" TIMESTAMPTZ(3),
    "admissionOrdinal" BIGINT,
    "admittingKidId" UUID,
    "eligibleKidId" UUID,
    "witnessDigest" VARCHAR(80),
    "witnessKeyVersion" VARCHAR(32),
    "witnessExpiresAt" TIMESTAMPTZ(3),
    "checkpointId" UUID,
    "decisionId" UUID,
    "state" "ConversationReceiptState" NOT NULL DEFAULT 'accepted',
    "replayExpiresAt" TIMESTAMPTZ(3),
    "disposedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ConversationReceipt_pkey" PRIMARY KEY ("conversationId","clientMessageId"),
    -- M is the partner's UUIDv4 client message id, stored as a UUID rather than as text.
    CONSTRAINT "ConversationReceipt_client_message_uuidv4" CHECK (
      substring("clientMessageId"::text, 15, 1) = '4'
      AND substring("clientMessageId"::text, 20, 1) IN ('8', '9', 'a', 'b')
    ),
    -- A witness is a complete triple or nothing: digest, key version and lifetime together.
    CONSTRAINT "ConversationReceipt_witness_complete"
      CHECK (("witnessDigest" IS NULL) = ("witnessKeyVersion" IS NULL)
         AND ("witnessDigest" IS NULL) = ("witnessExpiresAt" IS NULL)),
    -- The recovery window never exceeds the gate's 24 hours, and no witness outlives it. A writer
    -- cannot extend what retention has to keep by writing a later deadline.
    CONSTRAINT "ConversationReceipt_replay_window_bounded" CHECK (
      "acceptedAt" IS NULL
      OR ("replayExpiresAt" > "acceptedAt"
          AND "replayExpiresAt" <= "acceptedAt" + INTERVAL '24 hours')
    ),
    CONSTRAINT "ConversationReceipt_witness_window_bounded" CHECK (
      "witnessExpiresAt" IS NULL
      OR ("witnessExpiresAt" >= "acceptedAt" AND "witnessExpiresAt" <= "replayExpiresAt")
    ),
    CONSTRAINT "ConversationReceipt_disposed_after_acceptance"
      CHECK ("disposedAt" IS NULL OR "acceptedAt" IS NULL OR "disposedAt" >= "acceptedAt"),
    CONSTRAINT "ConversationReceipt_admission_ordinal_positive"
      CHECK ("admissionOrdinal" IS NULL OR "admissionOrdinal" > 0),
    -- The three shapes are exact, so a state cannot be used to smuggle a partial admission.
    --
    -- `accepted` is admitted work: identity, acceptance, admission order, admitting kid, bound
    -- decision and checkpoint, and the exact-text witness for its 24 hours. `spent` keeps the
    -- identity, the admission order, the admitting kid and the decision it will be asked about, and
    -- has lost the payload, the witness, the checkpoint pointer and the retry binding. `negative`
    -- is only an occupied key: it fabricated no acceptance time, message id, admitting kid,
    -- admission order, replay deadline, decision, checkpoint or work slot, so a bodyless retry for
    -- a message id that never committed cannot be answered from it as if it had.
    CONSTRAINT "ConversationReceipt_disposition_shape" CHECK (
      CASE "state"
        WHEN 'accepted' THEN
          "messageId" IS NOT NULL AND "inboundRef" IS NOT NULL
          AND "acceptedAt" IS NOT NULL AND "admissionOrdinal" IS NOT NULL
          AND "admittingKidId" IS NOT NULL AND "decisionId" IS NOT NULL
          AND "checkpointId" IS NOT NULL AND "replayExpiresAt" IS NOT NULL
          AND "witnessDigest" IS NOT NULL AND "witnessKeyVersion" IS NOT NULL
          AND "witnessExpiresAt" IS NOT NULL AND "disposedAt" IS NULL
        WHEN 'spent' THEN
          "messageId" IS NOT NULL AND "inboundRef" IS NOT NULL
          AND "acceptedAt" IS NOT NULL AND "admissionOrdinal" IS NOT NULL
          AND "admittingKidId" IS NOT NULL AND "decisionId" IS NOT NULL
          AND "replayExpiresAt" IS NOT NULL AND "disposedAt" IS NOT NULL
          AND "checkpointId" IS NULL AND "eligibleKidId" IS NULL
          AND "witnessDigest" IS NULL AND "witnessKeyVersion" IS NULL
          AND "witnessExpiresAt" IS NULL
        WHEN 'negative' THEN
          "messageId" IS NULL AND "inboundRef" IS NULL
          AND "acceptedAt" IS NULL AND "admissionOrdinal" IS NULL
          AND "admittingKidId" IS NULL AND "eligibleKidId" IS NULL
          AND "decisionId" IS NULL AND "checkpointId" IS NULL
          AND "replayExpiresAt" IS NULL AND "disposedAt" IS NOT NULL
          AND "witnessDigest" IS NULL AND "witnessKeyVersion" IS NULL
          AND "witnessExpiresAt" IS NULL
      END
    )
);

-- CreateTable
CREATE TABLE "ConversationReceiptAuthority" (
    "authorityId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "kidId" UUID NOT NULL,
    "boundAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationReceiptAuthority_pkey" PRIMARY KEY ("authorityId"),
    CONSTRAINT "ConversationAuthority_sequence_positive" CHECK ("sequence" >= 1)
);

-- CreateTable
CREATE TABLE "ConversationTurn" (
    "conversationId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "state" "ConversationReceiptState" NOT NULL DEFAULT 'accepted',
    "reservedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationTurn_pkey" PRIMARY KEY ("conversationId"),
    -- The slot is only ever occupied by an admitted message, and a negative tombstone therefore
    -- cannot hold one.
    CONSTRAINT "ConversationTurn_state_admitted" CHECK ("state" = 'accepted')
);

-- CreateIndex
CREATE INDEX "ConversationPrincipal_company_retired_idx" ON "ConversationPrincipal"("companyId", "retiredAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationPrincipal_company_key" ON "ConversationPrincipal"("companyId", "principalId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationPrincipal_scope_key" ON "ConversationPrincipal"("companyId", "principalId", "endpoint");

-- CreateIndex
CREATE INDEX "ConversationKid_company_revoked_idx" ON "ConversationKid"("companyId", "revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationKid_company_key" ON "ConversationKid"("companyId", "kidId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationKid_principal_kid_key" ON "ConversationKid"("companyId", "principalId", "kidId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationOwner_principal_owner_key" ON "ConversationOwner"("companyId", "principalId", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationAlias_scope_key" ON "ConversationSubjectAlias"("companyId", "principalId", "endpoint", "hmacKeyVersion", "subjectHmac");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_sessionId_key" ON "Conversation"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_address_key" ON "Conversation"("address");

-- CreateIndex
CREATE INDEX "Conversation_retire_idx" ON "Conversation"("retireAt");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_owner_start_key" ON "Conversation"("companyId", "ownerId", "startKey");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_company_key" ON "Conversation"("companyId", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_company_principal_key" ON "Conversation"("companyId", "principalId", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_company_case_key" ON "Conversation"("companyId", "caseId");

-- CreateIndex
CREATE INDEX "ConversationReceipt_company_expires_idx" ON "ConversationReceipt"("companyId", "replayExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationReceipt_company_message_key" ON "ConversationReceipt"("companyId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationReceipt_inbound_key" ON "ConversationReceipt"("conversationId", "inboundRef");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationReceipt_admission_order_key" ON "ConversationReceipt"("conversationId", "admissionOrdinal");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationReceipt_state_key" ON "ConversationReceipt"("conversationId", "clientMessageId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationAuthority_sequence_key" ON "ConversationReceiptAuthority"("conversationId", "clientMessageId", "sequence");

-- CreateIndex
CREATE INDEX "ConversationAuthority_company_kid_idx" ON "ConversationReceiptAuthority"("companyId", "kidId");

-- CreateIndex
-- The one index added to an existing table. It is what lets an admitted receipt cite its
-- checkpoint with a tenant-scoped composite foreign key instead of a global row id.
CREATE UNIQUE INDEX "GuardInbox_company_checkpoint_key" ON "GuardInboxCheckpoint"("companyId", "checkpointId");

-- AddForeignKey
ALTER TABLE "ConversationPrincipal" ADD CONSTRAINT "ConversationPrincipal_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationKid" ADD CONSTRAINT "ConversationKid_principal_fkey" FOREIGN KEY ("companyId", "principalId", "endpoint") REFERENCES "ConversationPrincipal"("companyId", "principalId", "endpoint") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationOwner" ADD CONSTRAINT "ConversationOwner_principal_fkey" FOREIGN KEY ("companyId", "principalId") REFERENCES "ConversationPrincipal"("companyId", "principalId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The alias names an owner and a principal together: the owner has to be an owner of that exact
-- principal, so the two edges cannot be crossed inside one company.
ALTER TABLE "ConversationSubjectAlias" ADD CONSTRAINT "ConversationAlias_owner_fkey" FOREIGN KEY ("companyId", "principalId", "ownerId") REFERENCES "ConversationOwner"("companyId", "principalId", "ownerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationSubjectAlias" ADD CONSTRAINT "ConversationAlias_principal_fkey" FOREIGN KEY ("companyId", "principalId", "endpoint") REFERENCES "ConversationPrincipal"("companyId", "principalId", "endpoint") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_owner_fkey" FOREIGN KEY ("companyId", "principalId", "ownerId") REFERENCES "ConversationOwner"("companyId", "principalId", "ownerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_company_case_fkey" FOREIGN KEY ("companyId", "caseId") REFERENCES "ServiceCase"("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceipt" ADD CONSTRAINT "ConversationReceipt_conversation_fkey" FOREIGN KEY ("companyId", "principalId", "conversationId") REFERENCES "Conversation"("companyId", "principalId", "conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- Admitting and reauthorized kids are bound to the conversation's exact principal, not just to its
-- company, so a sibling principal's kid cannot admit or retry this conversation's work.
ALTER TABLE "ConversationReceipt" ADD CONSTRAINT "ConversationReceipt_admitting_kid_fkey" FOREIGN KEY ("companyId", "principalId", "admittingKidId") REFERENCES "ConversationKid"("companyId", "principalId", "kidId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceipt" ADD CONSTRAINT "ConversationReceipt_eligible_kid_fkey" FOREIGN KEY ("companyId", "principalId", "eligibleKidId") REFERENCES "ConversationKid"("companyId", "principalId", "kidId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- Tenant-scoped, and RESTRICT rather than SET NULL: retention has to clear the receipt before it
-- may delete the checkpoint, which is the order that keeps the disposition durable.
ALTER TABLE "ConversationReceipt" ADD CONSTRAINT "ConversationReceipt_checkpoint_fkey" FOREIGN KEY ("companyId", "checkpointId") REFERENCES "GuardInboxCheckpoint"("companyId", "checkpointId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceipt" ADD CONSTRAINT "ConversationReceipt_decision_fkey" FOREIGN KEY ("companyId", "decisionId") REFERENCES "GuardDecisionRecord"("companyId", "decisionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceiptAuthority" ADD CONSTRAINT "ConversationAuthority_receipt_fkey" FOREIGN KEY ("conversationId", "clientMessageId") REFERENCES "ConversationReceipt"("conversationId", "clientMessageId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceiptAuthority" ADD CONSTRAINT "ConversationAuthority_conversation_fkey" FOREIGN KEY ("companyId", "principalId", "conversationId") REFERENCES "Conversation"("companyId", "principalId", "conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationReceiptAuthority" ADD CONSTRAINT "ConversationAuthority_kid_fkey" FOREIGN KEY ("companyId", "principalId", "kidId") REFERENCES "ConversationKid"("companyId", "principalId", "kidId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationTurn" ADD CONSTRAINT "ConversationTurn_conversation_fkey" FOREIGN KEY ("companyId", "conversationId") REFERENCES "Conversation"("companyId", "conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- The occupying receipt's state travels in the foreign key and is pinned to `accepted` above, so
-- the slot cannot name a negative tombstone and cannot outlive the admission it holds.
ALTER TABLE "ConversationTurn" ADD CONSTRAINT "ConversationTurn_receipt_fkey" FOREIGN KEY ("conversationId", "clientMessageId", "state") REFERENCES "ConversationReceipt"("conversationId", "clientMessageId", "state") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- ---------------------------------------------------------------------------
-- Ownership-sensitive fields are immutable, the admission order only advances, and a conversation
-- is never deleted.
--
-- The owner, its principal, the start key, the internal session, the address and the deadlines are
-- what scoping, replay and retention are computed from; letting an update rewrite them would let a
-- caller re-point a conversation at another owner or principal, or extend its own recovery window.
-- The case link may be written once, never moved, and retirement is one-way.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_ownership"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a conversation is retained as a content-free tombstone'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."ownerId" IS DISTINCT FROM OLD."ownerId"
     OR NEW."principalId" IS DISTINCT FROM OLD."principalId"
     OR NEW."startKey" IS DISTINCT FROM OLD."startKey"
     OR NEW."sessionId" IS DISTINCT FROM OLD."sessionId"
     OR NEW."address" IS DISTINCT FROM OLD."address"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."retireAt" IS DISTINCT FROM OLD."retireAt" THEN
    RAISE EXCEPTION 'a conversation keeps its owner, principal, start key, session, address and deadlines'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."caseId" IS NOT NULL AND NEW."caseId" IS DISTINCT FROM OLD."caseId" THEN
    RAISE EXCEPTION 'a conversation keeps the case it was bound to'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."admissionCounter" < OLD."admissionCounter" THEN
    RAISE EXCEPTION 'the committed admission order only advances'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."retiredAt" IS NOT NULL AND NEW."retiredAt" IS DISTINCT FROM OLD."retiredAt" THEN
    RAISE EXCEPTION 'a retired conversation cannot be reopened'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_guard_ownership"
  BEFORE UPDATE OR DELETE ON "Conversation"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_ownership"();

-- ---------------------------------------------------------------------------
-- A conversation may only bind an original conversations_v1 case, at its own customer address.
--
-- Deferred to commit so the case, its immutable origin, its evidence, its original customer
-- participant and the link can be written in one transaction in any order, including recovery
-- after the first inbound message committed without a case. A legacy, ambiguous or
-- booking-capable case is refused: the capability fence in 20261215150000 refuses proposals,
-- confirmations, approvals and operations on anything that is not `legacy_booking`, so requiring
-- `read_and_handoff` here keeps every case mutation prohibited.
--
-- The customer binding is not optional and not approximate. The case has to prove its original
-- customer participant, that participant has to be a web_chat customer, and its stored address has
-- to be exactly this conversation's private address, so a conversation can never attach itself to a
-- case that was opened by another address, channel, session or principal's subject.
--
-- This reads CaseOriginRecord, CaseOriginEvidence, CaseParticipant and ServiceCase without
-- changing them.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_require_api_case_origin"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  permitted boolean;
BEGIN
  IF NEW."caseId" IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT (r."origin" = 'conversations_v1'
          AND r."classification" = 'proven'
          AND r."capability" = 'read_and_handoff'
          AND EXISTS (
            SELECT 1
            FROM "CaseOriginEvidence" e
            JOIN "CaseParticipant" p
              ON p."companyId" = e."companyId"
             AND p."caseId" = e."caseId"
             AND p."participantId"::text = e."reference"
            WHERE e."companyId" = NEW."companyId"
              AND e."caseId" = NEW."caseId"
              AND e."kind" = 'customer_participant'
              AND p."role" = 'customer'
              AND p."channel" = 'web_chat'
              AND p."address" = NEW."address"
          ))
    INTO permitted
  FROM "CaseOriginRecord" r
  WHERE r."companyId" = NEW."companyId" AND r."caseId" = NEW."caseId";

  IF permitted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'a conversation may only bind a proven conversations_v1 case opened at its own customer address'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "Conversation_require_api_case_origin"
  AFTER INSERT OR UPDATE ON "Conversation"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "Conversation_require_api_case_origin"();

-- ---------------------------------------------------------------------------
-- The original customer binding of a bound case is immutable.
--
-- A conversation depends on the customer participant its case evidence names, so that row's
-- identity — participantId, company, case, channel, role and address — may not be re-pointed,
-- re-channelled or deleted after attachment. Re-pointing it at another address or channel would
-- silently detach the case from the conversation the commit proved, and deleting it would leave the
-- binding with no customer at all. The evidence row is what identifies the participant, so only the
-- exact evidenced `customer_participant` of a case a conversation is bound to is protected, and
-- unrelated participant maintenance, verification and actor bookkeeping stay writable.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_keep_participant_address"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "CaseOriginEvidence" e
    JOIN "Conversation" c
      ON c."companyId" = e."companyId"
     AND c."caseId" = e."caseId"
    WHERE e."companyId" = OLD."companyId"
      AND e."caseId" = OLD."caseId"
      AND e."kind" = 'customer_participant'
      AND e."reference" = OLD."participantId"::text
  ) THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'the original customer participant of a bound conversation cannot be deleted'
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NEW."participantId" IS DISTINCT FROM OLD."participantId"
       OR NEW."companyId" IS DISTINCT FROM OLD."companyId"
       OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
       OR NEW."channel" IS DISTINCT FROM OLD."channel"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."address" IS DISTINCT FROM OLD."address" THEN
      RAISE EXCEPTION 'the original customer participant of a bound conversation is immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_keep_participant_address"
  BEFORE UPDATE OR DELETE ON "CaseParticipant"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_keep_participant_address"();

-- ---------------------------------------------------------------------------
-- Credential identity is written once, narrowed only by revocation and by a tighter expiry.
--
-- The digest, its key version, the scopes, the endpoint and the principal are what a constant-time
-- check is run against, so a later write may only set `revokedAt`, and may never clear it. An
-- expiry may be introduced on an originally indefinite kid or moved earlier for an explicit
-- overlap, and never removed or pushed later: no write may make a credential more durable.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_kid"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a kid is revoked, never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW."kidId" IS DISTINCT FROM OLD."kidId"
     OR NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."principalId" IS DISTINCT FROM OLD."principalId"
     OR NEW."endpoint" IS DISTINCT FROM OLD."endpoint"
     OR NEW."keyDigest" IS DISTINCT FROM OLD."keyDigest"
     OR NEW."digestKeyVersion" IS DISTINCT FROM OLD."digestKeyVersion"
     OR NEW."scopes" IS DISTINCT FROM OLD."scopes"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'a kid keeps its principal, endpoint, digest and grants'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    IF NEW."expiresAt" IS NULL
       OR (OLD."expiresAt" IS NOT NULL AND NEW."expiresAt" >= OLD."expiresAt") THEN
      RAISE EXCEPTION 'a kid expiry may only be introduced or tightened'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'a revocation is never lifted' USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_guard_kid"
  BEFORE INSERT OR UPDATE OR DELETE ON "ConversationKid"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_kid"();

-- ---------------------------------------------------------------------------
-- A principal is retired, never re-scoped and never deleted.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_principal"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a principal is retired, never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."endpoint" IS DISTINCT FROM OLD."endpoint"
     OR NEW."scopeCeiling" IS DISTINCT FROM OLD."scopeCeiling"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'a principal keeps its company, endpoint and scope ceiling'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."retiredAt" IS NOT NULL AND NEW."retiredAt" IS DISTINCT FROM OLD."retiredAt" THEN
    RAISE EXCEPTION 'a retirement is never lifted' USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_guard_principal"
  BEFORE INSERT OR UPDATE OR DELETE ON "ConversationPrincipal"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_principal"();

-- ---------------------------------------------------------------------------
-- A receipt keeps its identity, and survives the deletion of its payload and witness.
--
-- What may move is the state, its disposal, the retried kid and the nullable checkpoint link. A
-- witness is written once at admission and may only be cleared, so an occupied message id is never
-- rewritten even when the same text would now redact differently. A disposition only advances:
-- accepted or negative to spent, never back. The retry binding may only be cleared as part of
-- spending the receipt, and an admission ordinal has to come from the conversation's committed
-- counter taken under its row lock.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_receipt"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a receipt outlives its payload, checkpoint and witness'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW."admissionOrdinal" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "Conversation" c
      WHERE c."companyId" = NEW."companyId"
        AND c."conversationId" = NEW."conversationId"
        AND c."admissionCounter" >= NEW."admissionOrdinal"
    ) THEN
      RAISE EXCEPTION 'an admission ordinal must be allocated from the conversation counter'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."principalId" IS DISTINCT FROM OLD."principalId"
     OR NEW."conversationId" IS DISTINCT FROM OLD."conversationId"
     OR NEW."clientMessageId" IS DISTINCT FROM OLD."clientMessageId"
     OR NEW."messageId" IS DISTINCT FROM OLD."messageId"
     OR NEW."inboundRef" IS DISTINCT FROM OLD."inboundRef"
     OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt"
     OR NEW."admissionOrdinal" IS DISTINCT FROM OLD."admissionOrdinal"
     OR NEW."admittingKidId" IS DISTINCT FROM OLD."admittingKidId"
     OR NEW."replayExpiresAt" IS DISTINCT FROM OLD."replayExpiresAt"
     OR NEW."decisionId" IS DISTINCT FROM OLD."decisionId" THEN
    RAISE EXCEPTION 'a receipt keeps its identity, admitting kid, decision and deadline'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."witnessDigest" IS NULL AND NEW."witnessDigest" IS NOT NULL THEN
    RAISE EXCEPTION 'a replay witness is written at admission, never afterwards'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."witnessDigest" IS NOT NULL AND NEW."witnessDigest" IS NOT NULL
     AND NEW."witnessDigest" IS DISTINCT FROM OLD."witnessDigest" THEN
    RAISE EXCEPTION 'an occupied message id is never rewritten'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."checkpointId" IS NULL AND NEW."checkpointId" IS NOT NULL THEN
    RAISE EXCEPTION 'a checkpoint is bound at admission, never afterwards'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."checkpointId" IS NOT NULL AND NEW."checkpointId" IS NOT NULL
     AND NEW."checkpointId" IS DISTINCT FROM OLD."checkpointId" THEN
    RAISE EXCEPTION 'a receipt keeps its checkpoint, or loses it to retention'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."state" IS DISTINCT FROM OLD."state" AND NEW."state" <> 'spent' THEN
    RAISE EXCEPTION 'a receipt disposition can only advance to spent'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."eligibleKidId" IS DISTINCT FROM OLD."eligibleKidId" AND OLD."state" <> 'accepted' THEN
    RAISE EXCEPTION 'the retry binding only moves on a live admission'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."eligibleKidId" IS NULL AND OLD."eligibleKidId" IS NOT NULL
     AND NEW."state" <> 'spent' THEN
    RAISE EXCEPTION 'the retry binding is only cleared when the receipt is spent'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_guard_receipt"
  BEFORE INSERT OR UPDATE OR DELETE ON "ConversationReceipt"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_receipt"();

-- ---------------------------------------------------------------------------
-- An admitted receipt cites its own checkpoint, message, delivery and intake decision.
--
-- Deferred to commit, because the decision, the sanitized checkpoint, the derived message and the
-- receipt commit together in either order. The checkpoint is bound by a tenant-scoped foreign key,
-- and here it has to agree on the delivery and the derived message, and to name the same decision
-- the receipt claims; that decision has to be the bound intake verdict, not an unrelated allow from
-- another request or another channel.
--
-- A `negative` tombstone admitted nothing, so it is not asked for evidence it must not have. A
-- `spent` receipt has already lost its payload to retention; its identity and decision are what
-- survive, and the foreign key made sure the pointer was cleared before the checkpoint was deleted.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationReceipt_require_admission_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  checkpoint_matches boolean;
  decision_matches boolean;
BEGIN
  IF NEW."state" <> 'accepted' THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM "Conversation" c
    WHERE c."companyId" = NEW."companyId"
      AND c."principalId" = NEW."principalId"
      AND c."conversationId" = NEW."conversationId"
      AND NEW."inboundRef" = c."sessionId" || ':' || NEW."clientMessageId"::text
  ) THEN
    RAISE EXCEPTION 'an admitted receipt must cite its own scoped conversation session and client message'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT (k."deliveryRef" = NEW."inboundRef"
          AND k."messageId" IS NOT DISTINCT FROM NEW."messageId"
          AND k."decisionId" = NEW."decisionId")
    INTO checkpoint_matches
  FROM "GuardInboxCheckpoint" k
  WHERE k."companyId" = NEW."companyId"
    AND k."channel" = 'web_chat'
    AND k."checkpointId" = NEW."checkpointId";

  IF checkpoint_matches IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'an admitted receipt must cite its own sanitized checkpoint, message and delivery'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT (d."logicalRequestId" = k."logicalRequestId"
          AND d."channel" = k."channel"
          AND d."stage" = 'intake'
          AND d."direction" = 'inbound'
          AND d."outcome" <> 'block'
          AND d."messageId" = NEW."messageId")
    INTO decision_matches
  FROM "GuardDecisionRecord" d
  JOIN "GuardInboxCheckpoint" k
    ON k."companyId" = d."companyId"
   AND k."checkpointId" = NEW."checkpointId"
  WHERE d."companyId" = NEW."companyId"
    AND k."channel" = 'web_chat'
    AND d."decisionId" = NEW."decisionId";

  IF decision_matches IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'an admitted receipt must cite the intake decision that authorized it'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "ConversationReceipt_require_admission_evidence"
  AFTER INSERT OR UPDATE ON "ConversationReceipt"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ConversationReceipt_require_admission_evidence"();

-- ---------------------------------------------------------------------------
-- The receipt's retry binding is the latest recorded reauthorization.
--
-- Deferred to commit so one transaction can append the binding event and move the pointer. Reading
-- the highest sequence rather than the last row per kid is what makes an A→B→A history work: all
-- three events are kept, and the pointer still has to equal the third.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationReceipt_require_latest_authority"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bound_conversation uuid;
  bound_message uuid;
  bound_kid uuid;
  latest_kid uuid;
BEGIN
  IF TG_TABLE_NAME = 'ConversationReceiptAuthority' THEN
    bound_conversation := NEW."conversationId";
    bound_message := NEW."clientMessageId";
    SELECT r."eligibleKidId" INTO bound_kid
    FROM "ConversationReceipt" r
    WHERE r."conversationId" = NEW."conversationId"
      AND r."clientMessageId" = NEW."clientMessageId";
  ELSE
    bound_conversation := NEW."conversationId";
    bound_message := NEW."clientMessageId";
    bound_kid := NEW."eligibleKidId";
  END IF;

  IF bound_kid IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT a."kidId" INTO latest_kid
  FROM "ConversationReceiptAuthority" a
  WHERE a."conversationId" = bound_conversation
    AND a."clientMessageId" = bound_message
  ORDER BY a."sequence" DESC
  LIMIT 1;

  IF latest_kid IS DISTINCT FROM bound_kid THEN
    RAISE EXCEPTION 'the retry binding must be the latest recorded reauthorization'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "ConversationReceipt_require_latest_authority"
  AFTER INSERT OR UPDATE ON "ConversationReceipt"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ConversationReceipt_require_latest_authority"();

CREATE CONSTRAINT TRIGGER "ConversationReceiptAuthority_require_latest_authority"
  AFTER INSERT ON "ConversationReceiptAuthority"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ConversationReceipt_require_latest_authority"();

-- ---------------------------------------------------------------------------
-- A reauthorization binds only an admitted, unspent receipt.
--
-- The history is written while the receipt is live; after the replay window closes the answer is
-- `409 replay_unavailable`, not a new binding. Both ends are already scoped to the conversation's
-- exact principal by the foreign keys.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_authority"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  admitted boolean;
BEGIN
  SELECT (r."state" = 'accepted' AND r."messageId" IS NOT NULL) INTO admitted
  FROM "ConversationReceipt" r
  WHERE r."conversationId" = NEW."conversationId"
    AND r."clientMessageId" = NEW."clientMessageId";

  IF admitted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'a reauthorization binds only an admitted, unspent receipt'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationReceiptAuthority_guard_binding"
  BEFORE INSERT ON "ConversationReceiptAuthority"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_authority"();

-- ---------------------------------------------------------------------------
-- Identity, alias, ownership and authority history are append-only.
--
-- A subject alias is migrated by writing the new key version for the same owner, and a retry
-- binding is appended beside the receipt's pointer, so neither is ever rewritten. A retired owner
-- stays as the anchored parent of its conversations.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationSubjectAlias_append_only"
  BEFORE UPDATE OR DELETE ON "ConversationSubjectAlias"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_append_only"();

CREATE TRIGGER "ConversationReceiptAuthority_append_only"
  BEFORE UPDATE OR DELETE ON "ConversationReceiptAuthority"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_append_only"();

CREATE TRIGGER "ConversationOwner_append_only"
  BEFORE UPDATE OR DELETE ON "ConversationOwner"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_append_only"();

-- ---------------------------------------------------------------------------
-- An admitted checkpoint keeps the message, delivery and decision it proved.
--
-- `fields` and the intake disposition may still move, and retention may delete the row once no
-- receipt is bound to it; only the admitted identity is frozen, and only while a receipt cites it.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_checkpoint"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF (NEW."companyId" IS DISTINCT FROM OLD."companyId"
      OR NEW."logicalRequestId" IS DISTINCT FROM OLD."logicalRequestId"
      OR NEW."channel" IS DISTINCT FROM OLD."channel"
      OR NEW."deliveryRef" IS DISTINCT FROM OLD."deliveryRef"
      OR NEW."messageId" IS DISTINCT FROM OLD."messageId"
      OR NEW."decisionId" IS DISTINCT FROM OLD."decisionId")
     AND EXISTS (
       SELECT 1 FROM "ConversationReceipt" r
       WHERE r."companyId" = OLD."companyId"
         AND r."checkpointId" = OLD."checkpointId"
     ) THEN
    RAISE EXCEPTION 'an admitted checkpoint keeps its message, delivery and decision'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "Conversation_guard_checkpoint"
  BEFORE UPDATE ON "GuardInboxCheckpoint"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_checkpoint"();

-- ---------------------------------------------------------------------------
-- The unresolved turn is released by deleting it for the occupying M only.
--
-- Rewriting the row instead would let a release be replayed onto a different message, or a second
-- message take over a slot that is still holding a prompt or an interrupted proof. The foreign key
-- already refuses a write that names a receipt other than the occupying admitted one.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "Conversation_guard_turn"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the unresolved turn is released by a conditional delete, never rewritten'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "ConversationTurn_no_rewrite"
  BEFORE UPDATE ON "ConversationTurn"
  FOR EACH ROW EXECUTE FUNCTION "Conversation_guard_turn"();
