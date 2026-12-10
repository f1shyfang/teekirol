-- Case origin and the booking-capability fence.
--
-- The migration runs over a populated parent database. It classifies every existing case from
-- positive, tenant-scoped creation/intake evidence, records the immutable evidence references,
-- quarantines the history it cannot prove and fences the effects that history already queued.
--
-- Evidence read for one case, all joined by (companyId, caseId):
--   * its original customer participant binding (channel and address);
--   * an authenticated inbound delivery on that channel and address whose receivedAt equals
--     the case's createdAt, with a delivery id;
--   * for web chat, the intake guard decision attached to that inbound whose previousDecisionId
--     is another decision of the same company (the checks the gateway actually wrote);
--   * for other channels, the same allowing or redacting intake decision together with its
--     previous decision on that channel, or the case's own message_received audit for that exact
--     opening message, at the opening instant, whose details name that message and that channel;
--   * for a non-web booking, the whole confirmed effect: a confirmed `booking.update` operation,
--     with a nonempty backend reference, that agrees with its own proposal on tenant, case,
--     action and parameters, whose proposal.confirmationId reaches the customer's confirmation on
--     the opening channel, and a positive result or reconciliation audit naming that same
--     operation and reference. A later event on the case, a bare status or a bare reference proves
--     nothing.
-- primaryChannel and the current owner are never used on their own.

CREATE TYPE "CaseOriginKind" AS ENUM ('conversations_v1', 'legacy_web_chat', 'legacy_channel', 'unproven');
CREATE TYPE "CaseCapability" AS ENUM ('read_and_handoff', 'legacy_booking', 'read_only');
CREATE TYPE "CaseOriginClassification" AS ENUM ('proven', 'ambiguous');
CREATE TYPE "CaseOriginEvidenceKind" AS ENUM (
  'writer_declaration', 'customer_participant', 'inbound_delivery', 'guard_decision',
  'audit_event', 'operation_chain'
);
CREATE TYPE "CaseOriginPurpose" AS ENUM (
  'prepare', 'confirmation', 'approval', 'effect_claim', 'dispatch', 'reconciliation',
  'projection', 'cutover'
);
CREATE TYPE "CaseOriginRefusal" AS ENUM (
  'conversations_v1_origin', 'ambiguous_origin', 'capability_exceeded', 'missing_origin'
);

CREATE TABLE "CaseOriginPolicy" (
  "policyId" varchar(32) NOT NULL,
  "minimumWriterGeneration" integer NOT NULL,
  "enforcedAt" timestamptz(3) NOT NULL,
  "updatedAt" timestamptz(3) NOT NULL,
  CONSTRAINT "CaseOriginPolicy_pkey" PRIMARY KEY ("policyId"),
  CONSTRAINT "CaseOriginPolicy_generation_positive" CHECK ("minimumWriterGeneration" >= 1)
);

-- Generation 1 is every writer that predates this migration, including binaries and local
-- adapters that will never learn about origin. Generation 2 is this release. The seed is the
-- cutover: from here on, an origin row may only be recorded by a generation-aware writer.
INSERT INTO "CaseOriginPolicy" ("policyId", "minimumWriterGeneration", "enforcedAt", "updatedAt")
VALUES ('case_origin', 2, now(), now());

CREATE TABLE "CaseOriginRecord" (
  "companyId" uuid NOT NULL,
  "caseId" uuid NOT NULL,
  "origin" "CaseOriginKind" NOT NULL,
  "capability" "CaseCapability" NOT NULL,
  "classification" "CaseOriginClassification" NOT NULL,
  "writerGeneration" integer NOT NULL,
  "classifiedAt" timestamptz(3) NOT NULL,
  "updatedAt" timestamptz(3) NOT NULL,
  CONSTRAINT "CaseOriginRecord_pkey" PRIMARY KEY ("companyId", "caseId"),
  CONSTRAINT "CaseOriginRecord_writer_generation_positive" CHECK ("writerGeneration" >= 1),
  -- The pairs the application derives, enforced as pairs. A caller cannot pick a classification or
  -- a capability its origin does not imply: the two proven causes of an assisted booking keep that
  -- ceiling, another established channel is proven and read-only unless its own chain proved it
  -- books, and history that could not be proven is ambiguous and read-only without exception.
  CONSTRAINT "CaseOriginRecord_capability_by_origin" CHECK (
    CASE "origin"
      WHEN 'conversations_v1' THEN
        "classification" = 'proven' AND "capability" = 'read_and_handoff'
      WHEN 'legacy_web_chat' THEN
        "classification" = 'proven' AND "capability" = 'legacy_booking'
      WHEN 'legacy_channel' THEN
        "classification" = 'proven' AND "capability" IN ('read_only', 'legacy_booking')
      WHEN 'unproven' THEN
        "classification" = 'ambiguous' AND "capability" = 'read_only'
    END
  ),
  CONSTRAINT "CaseOriginRecord_company_case_fkey" FOREIGN KEY ("companyId", "caseId")
    REFERENCES "ServiceCase" ("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "CaseOriginEvidence" (
  "companyId" uuid NOT NULL,
  "caseId" uuid NOT NULL,
  "kind" "CaseOriginEvidenceKind" NOT NULL,
  "reference" varchar(200) NOT NULL,
  "observedAt" timestamptz(3),
  CONSTRAINT "CaseOriginEvidence_pkey" PRIMARY KEY ("companyId", "caseId", "kind", "reference"),
  CONSTRAINT "CaseOriginEvidence_origin_fkey" FOREIGN KEY ("companyId", "caseId")
    REFERENCES "CaseOriginRecord" ("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "CaseOriginQuarantine" (
  "quarantineId" uuid NOT NULL,
  "companyId" uuid NOT NULL,
  "caseId" uuid NOT NULL,
  "purpose" "CaseOriginPurpose" NOT NULL,
  "targetKey" varchar(80) NOT NULL,
  "refusal" "CaseOriginRefusal" NOT NULL,
  "operationId" uuid,
  "detectedAt" timestamptz(3) NOT NULL,
  CONSTRAINT "CaseOriginQuarantine_pkey" PRIMARY KEY ("quarantineId"),
  CONSTRAINT "CaseOriginQuarantine_target_key" UNIQUE ("companyId", "caseId", "purpose", "targetKey"),
  CONSTRAINT "CaseOriginQuarantine_company_case_fkey" FOREIGN KEY ("companyId", "caseId")
    REFERENCES "ServiceCase" ("companyId", "caseId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "CaseOriginQuarantine_company_case_detected_idx"
  ON "CaseOriginQuarantine" ("companyId", "caseId", "detectedAt");

-- ---------------------------------------------------------------------------
-- Mandatory origin, and its evidence.
--
-- Deferred to commit, so the origin row and the case are written in one transaction in either
-- order, while a writer that has never heard of origin cannot commit a case at all. A proven
-- origin must commit with the evidence it was proven from; the create path writes the case, the
-- origin and that evidence inside the same transaction.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "CaseOrigin_require_case_origin"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  proven boolean;
BEGIN
  SELECT r."classification" = 'proven' INTO proven
  FROM "CaseOriginRecord" r
  WHERE r."companyId" = NEW."companyId" AND r."caseId" = NEW."caseId";

  IF proven IS NULL THEN
    RAISE EXCEPTION 'a case must commit with a durable origin' USING ERRCODE = 'restrict_violation';
  END IF;
  IF proven AND NOT EXISTS (
    SELECT 1 FROM "CaseOriginEvidence" e
    WHERE e."companyId" = NEW."companyId" AND e."caseId" = NEW."caseId"
  ) THEN
    RAISE EXCEPTION 'a proven case origin must commit with its evidence'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "ServiceCase_require_origin"
  AFTER INSERT ON "ServiceCase"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_case_origin"();

-- ---------------------------------------------------------------------------
-- Immutability of the origin row, and the writer generation fence.
--
-- The origin, its ceiling, the case and company binding, the generation and the classification
-- are write-once. There is no downgrade route: an ambiguous verdict is reached when the origin is
-- first recorded, never by rewriting a proven one. The only column a later write may carry is
-- `updatedAt`, so a no-op update from an untouched writer still commits.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "CaseOrigin_guard_record"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  minimum integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT p."minimumWriterGeneration" INTO minimum
    FROM "CaseOriginPolicy" p WHERE p."policyId" = 'case_origin';
    IF minimum IS NULL THEN
      RAISE EXCEPTION 'the case origin policy row is missing' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."writerGeneration" < minimum THEN
      RAISE EXCEPTION 'writer generation % is below the cutover minimum %',
        NEW."writerGeneration", minimum USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a case origin can never be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
     OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."capability" IS DISTINCT FROM OLD."capability"
     OR NEW."classification" IS DISTINCT FROM OLD."classification"
     OR NEW."writerGeneration" IS DISTINCT FROM OLD."writerGeneration"
     OR NEW."classifiedAt" IS DISTINCT FROM OLD."classifiedAt" THEN
    RAISE EXCEPTION 'a case origin is immutable once it is written'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CaseOriginRecord_guard_write"
  BEFORE INSERT OR UPDATE OR DELETE ON "CaseOriginRecord"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_guard_record"();

CREATE FUNCTION "CaseOrigin_guard_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'the case origin policy row can never be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."minimumWriterGeneration" < OLD."minimumWriterGeneration" THEN
    RAISE EXCEPTION 'the cutover writer generation may only rise'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."policyId" <> OLD."policyId" THEN
    RAISE EXCEPTION 'the case origin policy row keeps its identity'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CaseOriginPolicy_guard_write"
  BEFORE UPDATE OR DELETE ON "CaseOriginPolicy"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_guard_policy"();

-- ---------------------------------------------------------------------------
-- The booking capability fence.
--
-- An old binary never reads a flag. It does write rows, and PostgreSQL refuses the row when the
-- case's origin does not permit a booking mutation: a proposal, a confirmation, an approval, a
-- new operation, or any later transition of an operation's status or external reference.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "CaseOrigin_require_booking_capability"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  permitted boolean;
BEGIN
  SELECT (r."classification" = 'proven' AND r."capability" = 'legacy_booking') INTO permitted
  FROM "CaseOriginRecord" r
  WHERE r."companyId" = NEW."companyId" AND r."caseId" = NEW."caseId";

  IF permitted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'the case origin does not permit a booking mutation'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ActionProposalRecord_require_booking_capability"
  BEFORE INSERT ON "ActionProposalRecord"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_booking_capability"();

CREATE TRIGGER "ConfirmationRecord_require_booking_capability"
  BEFORE INSERT ON "ConfirmationRecord"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_booking_capability"();

CREATE TRIGGER "ApprovalRecord_require_booking_capability"
  BEFORE INSERT ON "ApprovalRecord"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_booking_capability"();

CREATE TRIGGER "Operation_require_booking_capability"
  BEFORE INSERT ON "Operation"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_booking_capability"();

CREATE TRIGGER "Operation_keep_booking_capability"
  BEFORE UPDATE ON "Operation"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_require_booking_capability"();

-- The capability check on an update reads the new row, so the row itself must not move: an
-- operation keeps the company, case, proposal, action, key and digest it was created with.
-- Without this, an update could carry an allowed operation onto a different case and the check
-- above would pass on the new case alone. Outcome columns — status, status detail, external
-- reference, reconciliation, the lease and the execution link — keep moving freely.
CREATE FUNCTION "CaseOrigin_keep_operation_binding"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."companyId" IS DISTINCT FROM OLD."companyId"
     OR NEW."caseId" IS DISTINCT FROM OLD."caseId"
     OR NEW."proposalId" IS DISTINCT FROM OLD."proposalId"
     OR NEW."action" IS DISTINCT FROM OLD."action"
     OR NEW."operationKey" IS DISTINCT FROM OLD."operationKey"
     OR NEW."parametersDigest" IS DISTINCT FROM OLD."parametersDigest" THEN
    RAISE EXCEPTION 'an operation keeps the case, proposal, action, key and digest it was created with'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Operation_keep_binding"
  BEFORE UPDATE ON "Operation"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_keep_operation_binding"();

-- ---------------------------------------------------------------------------
-- Evidence and refusals are append-only.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "CaseOrigin_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'case origin evidence and refusals are append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "CaseOriginEvidence_append_only"
  BEFORE UPDATE OR DELETE ON "CaseOriginEvidence"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_append_only"();

CREATE TRIGGER "CaseOriginQuarantine_append_only"
  BEFORE UPDATE OR DELETE ON "CaseOriginQuarantine"
  FOR EACH ROW EXECUTE FUNCTION "CaseOrigin_append_only"();

-- ---------------------------------------------------------------------------
-- Populated classification.
--
-- One row per existing case, with the facts the classification is derived from. Nothing here
-- reads primaryChannel, the current owner, a session file or a transport header.
-- ---------------------------------------------------------------------------
CREATE TEMPORARY TABLE "case_origin_facts" AS
WITH customer AS (
  SELECT
    p."companyId",
    p."caseId",
    count(DISTINCT p."channel"::text || '|' || p."address") AS "bindings",
    min(p."participantId"::text) AS "participantId",
    min(p."channel"::text || '|' || p."address") AS "binding"
  FROM "CaseParticipant" p
  WHERE p."role" = 'customer'
  GROUP BY p."companyId", p."caseId"
),
matched_inbound AS (
  -- The original delivery itself is required, not just the message row that names it: a message
  -- keeps its delivery fields when the delivery record is gone, so the carrier must still exist
  -- and agree with the authenticated message on tenant, message, channel, address, delivery id
  -- and receive time. Exactly one such delivery joins the sole customer binding; a second join,
  -- a missing row, a conflicting value or a mismatch against the binding is not proof of origin.
  SELECT
    c."companyId",
    c."caseId",
    min(m."messageId"::text) AS "messageId",
    min(m."channel"::text) AS "channel",
    count(*) AS "deliveries"
  FROM "ServiceCase" c
  JOIN customer cu
    ON cu."companyId" = c."companyId" AND cu."caseId" = c."caseId" AND cu."bindings" = 1
  JOIN "CaseMessage" m
    ON m."companyId" = c."companyId" AND m."caseId" = c."caseId"
  JOIN "InboundDelivery" d
    ON d."companyId" = m."companyId"
   AND d."messageId" = m."messageId"
   AND d."channel" = m."channel"
   AND d."address" = m."address"
   AND d."deliveryId" = m."deliveryId"
   AND d."receivedAt" = m."receivedAt"
  WHERE m."direction" = 'inbound'
    AND m."deliveryAuthenticated" IS TRUE
    AND m."deliveryId" IS NOT NULL
    AND m."receivedAt" = c."createdAt"
    AND (m."channel"::text || '|' || m."address") = cu."binding"
  GROUP BY c."companyId", c."caseId"
  HAVING count(*) = 1
),
conflicting AS (
  SELECT c."companyId", c."caseId", count(*) AS "others"
  FROM "ServiceCase" c
  JOIN customer cu
    ON cu."companyId" = c."companyId" AND cu."caseId" = c."caseId" AND cu."bindings" = 1
  JOIN "CaseMessage" m
    ON m."companyId" = c."companyId" AND m."caseId" = c."caseId"
  WHERE m."direction" = 'inbound'
    AND m."deliveryAuthenticated" IS TRUE
    AND m."receivedAt" <= c."createdAt"
    AND (m."channel"::text || '|' || m."address") <> cu."binding"
  GROUP BY c."companyId", c."caseId"
),
intake AS (
  -- The previous decision is evidence only as tenant intake that admitted this original message
  -- on this original channel, and only an allowing or redacting intake does that. A checkpoint
  -- recorded before the message id was carried still counts, but only when that checkpoint is
  -- itself tied to the same restricted intake: tenant, channel, message and decision.
  -- Both decisions must belong to this case, except the previous one, which may predate it: an
  -- intake refusal is written before the case exists, so a null caseId there is expected and the
  -- attachment decision itself must be the opening, allowing or redacting intake on this channel.
  SELECT g."companyId", g."caseId", count(*) AS "decisions", min(g."decisionId"::text) AS "decisionId"
  FROM "GuardDecisionRecord" g
  JOIN matched_inbound mi
    ON mi."companyId" = g."companyId" AND mi."caseId" = g."caseId" AND g."messageId"::text = mi."messageId"
  WHERE g."stage" = 'intake'
    AND g."direction" = 'inbound'
    AND g."previousDecisionId" IS NOT NULL
    AND g."channel"::text = mi."channel"
    AND g."outcome" IN ('allow', 'redact')
    AND EXISTS (
      SELECT 1 FROM "GuardDecisionRecord" previous
      WHERE previous."companyId" = g."companyId"
        AND previous."decisionId" = g."previousDecisionId"
        AND previous."stage" = 'intake'
        AND previous."direction" = 'inbound'
        AND (previous."caseId" IS NULL OR previous."caseId" = g."caseId")
        AND previous."outcome" IN ('allow', 'redact')
        AND previous."channel"::text = mi."channel"
        AND (
          previous."messageId"::text = mi."messageId"
          OR (
            previous."messageId" IS NULL
            AND EXISTS (
              SELECT 1 FROM "GuardInboxCheckpoint" checkpoint
              WHERE checkpoint."companyId" = previous."companyId"
                AND checkpoint."decisionId" = previous."decisionId"
                AND checkpoint."channel"::text = mi."channel"
                AND checkpoint."messageId"::text = mi."messageId"
            )
          )
        )
    )
  GROUP BY g."companyId", g."caseId"
),
opening_audit AS (
  -- The other proof of a non-web channel: the case's own `message_received` audit for the exact
  -- opening message, at the instant the case was opened, whose details name that same message
  -- and that same channel. An event that merely sits on the case — any later kind, any later
  -- instant, or an opening-kind event whose details name nothing — says nothing about what
  -- opened the case on what channel, so it cannot stand in for this one.
  SELECT
    a."companyId",
    a."caseId",
    count(*) AS "events",
    min(a."eventId"::text) AS "eventId"
  FROM "AuditEventRecord" a
  JOIN "ServiceCase" c ON c."companyId" = a."companyId" AND c."caseId" = a."caseId"
  JOIN matched_inbound mi
    ON mi."companyId" = a."companyId" AND mi."caseId" = a."caseId"
  WHERE a."kind" = 'message_received'
    AND a."occurredAt" = c."createdAt"
    AND a."details"->>'messageId' = mi."messageId"
    AND a."details"->>'channel' = mi."channel"
  GROUP BY a."companyId", a."caseId"
),
observed_inbound AS (
  -- What was there to look at, whether or not it proves the case. The ambiguous classification
  -- records this so the refusal can be explained from stored references, not from a re-inspection
  -- that the data may no longer support.
  SELECT c."companyId", c."caseId", min(m."messageId"::text) AS "messageId"
  FROM "ServiceCase" c
  JOIN "CaseMessage" m ON m."companyId" = c."companyId" AND m."caseId" = c."caseId"
  WHERE m."direction" = 'inbound'
    AND m."deliveryAuthenticated" IS TRUE
    AND m."deliveryId" IS NOT NULL
  GROUP BY c."companyId", c."caseId"
),
observed_intake AS (
  SELECT g."companyId", g."caseId", min(g."decisionId"::text) AS "decisionId"
  FROM "GuardDecisionRecord" g
  JOIN "CaseMessage" m
    ON m."companyId" = g."companyId" AND m."caseId" = g."caseId" AND m."messageId" = g."messageId"
  WHERE g."stage" = 'intake'
    AND g."direction" = 'inbound'
    AND g."previousDecisionId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "GuardDecisionRecord" previous
      WHERE previous."companyId" = g."companyId"
        AND previous."decisionId" = g."previousDecisionId"
        AND previous."stage" = 'intake'
        AND previous."direction" = 'inbound'
        AND previous."outcome" IN ('allow', 'redact')
        AND previous."channel" = m."channel"
        AND (
          previous."messageId" = m."messageId"
          OR (
            previous."messageId" IS NULL
            AND EXISTS (
              SELECT 1 FROM "GuardInboxCheckpoint" checkpoint
              WHERE checkpoint."companyId" = previous."companyId"
                AND checkpoint."decisionId" = previous."decisionId"
                AND checkpoint."channel" = m."channel"
                AND checkpoint."messageId" = m."messageId"
            )
          )
        )
    )
  GROUP BY g."companyId", g."caseId"
),
effect AS (
  -- What makes a historical non-web booking effect evidence rather than a bare status or a bare
  -- reference: one confirmed operation whose nonempty backend reference is carried by its whole
  -- chain. The operation is exactly a `booking.update`: a confirmed refund or card replacement on
  -- the same chain executed something, but not the booking capability this evidence is used to
  -- grant, so it proves nothing here. The operation agrees with the proposal it names on tenant,
  -- case, action and parameters; that proposal's own confirmationId reaches the customer's
  -- confirmation, on the same case, for the same parameters and on the same channel as the opening
  -- message; and a positive result or reconciliation audit names the same tenant, case and
  -- operation with the same status and the same reference. A pending or unknown operation, an
  -- operation whose proposal or confirmation no longer agrees, a reference with no result behind
  -- it, and a confirmation on another channel are each not evidence.
  SELECT
    o."companyId",
    o."caseId",
    count(*) AS "chains",
    min(o."operationId"::text) AS "operationId",
    min(a."eventId"::text) AS "eventId"
  FROM "Operation" o
  JOIN "ActionProposalRecord" p
    ON p."companyId" = o."companyId"
   AND p."proposalId" = o."proposalId"
   AND p."caseId" = o."caseId"
   AND p."action" = o."action"
   AND p."parametersDigest" = o."parametersDigest"
  JOIN "ConfirmationRecord" cf
    ON cf."companyId" = p."companyId"
   AND cf."confirmationId" = p."confirmationId"
   AND cf."caseId" = o."caseId"
   AND cf."proposalId" = p."proposalId"
   AND cf."parametersDigest" = p."parametersDigest"
   AND cf."confirmedByKind" = 'customer'
  JOIN matched_inbound mi
    ON mi."companyId" = o."companyId"
   AND mi."caseId" = o."caseId"
   AND cf."channel"::text = mi."channel"
  JOIN "AuditEventRecord" a
    ON a."companyId" = o."companyId"
   AND a."caseId" = o."caseId"
   AND a."operationId" = o."operationId"
   AND a."kind" IN ('operation_result_recorded', 'operation_reconciled')
   AND a."details"->>'status' = o."status"::text
   AND a."details"->>'externalReference' = o."externalReference"
  WHERE o."status" = 'confirmed'
    AND o."action" = 'booking.update'
    AND o."externalReference" IS NOT NULL
    AND btrim(o."externalReference") <> ''
  GROUP BY o."companyId", o."caseId"
)
SELECT
  c."companyId",
  c."caseId",
  split_part(COALESCE(cu."binding", ''), '|', 1) AS "channel",
  cu."participantId",
  COALESCE(cu."bindings", 0) AS "bindings",
  mi."messageId",
  COALESCE(mi."deliveries", 0) AS "deliveries",
  COALESCE(i."decisions", 0) AS "intake",
  i."decisionId",
  COALESCE(oa."events", 0) AS "openingAudit",
  oa."eventId" AS "openingEventId",
  COALESCE(cf."others", 0) AS "conflicts",
  COALESCE(x."chains", 0) AS "effect",
  x."operationId" AS "effectOperationId",
  x."eventId" AS "effectEventId",
  oi."messageId" AS "observedMessageId",
  od."decisionId" AS "observedDecisionId"
FROM "ServiceCase" c
LEFT JOIN customer cu
  ON cu."companyId" = c."companyId" AND cu."caseId" = c."caseId"
LEFT JOIN matched_inbound mi
  ON mi."companyId" = c."companyId" AND mi."caseId" = c."caseId"
LEFT JOIN conflicting cf
  ON cf."companyId" = c."companyId" AND cf."caseId" = c."caseId"
LEFT JOIN intake i
  ON i."companyId" = c."companyId" AND i."caseId" = c."caseId"
LEFT JOIN opening_audit oa
  ON oa."companyId" = c."companyId" AND oa."caseId" = c."caseId"
LEFT JOIN effect x
  ON x."companyId" = c."companyId" AND x."caseId" = c."caseId"
LEFT JOIN observed_inbound oi
  ON oi."companyId" = c."companyId" AND oi."caseId" = c."caseId"
LEFT JOIN observed_intake od
  ON od."companyId" = c."companyId" AND od."caseId" = c."caseId";

ALTER TABLE "case_origin_facts" ADD COLUMN "proven" boolean;
UPDATE "case_origin_facts" SET "proven" =
  "bindings" = 1
  AND "messageId" IS NOT NULL
  AND "conflicts" = 0
  AND (
    ("channel" = 'web_chat' AND "intake" > 0)
    OR (
      "channel" <> 'web_chat' AND "channel" <> ''
      AND ("intake" > 0 OR "openingEventId" IS NOT NULL)
    )
  );

INSERT INTO "CaseOriginRecord" (
  "companyId", "caseId", "origin", "capability", "classification", "writerGeneration",
  "classifiedAt", "updatedAt"
)
SELECT
  f."companyId",
  f."caseId",
  CASE
    WHEN NOT f."proven" THEN 'unproven'::"CaseOriginKind"
    WHEN f."channel" = 'web_chat' THEN 'legacy_web_chat'::"CaseOriginKind"
    ELSE 'legacy_channel'::"CaseOriginKind"
  END,
  CASE
    WHEN NOT f."proven" THEN 'read_only'::"CaseCapability"
    WHEN f."channel" = 'web_chat' OR f."effect" > 0 THEN 'legacy_booking'::"CaseCapability"
    ELSE 'read_only'::"CaseCapability"
  END,
  CASE WHEN f."proven" THEN 'proven'::"CaseOriginClassification" ELSE 'ambiguous'::"CaseOriginClassification" END,
  2,
  c."createdAt",
  c."createdAt"
FROM "case_origin_facts" f
JOIN "ServiceCase" c ON c."companyId" = f."companyId" AND c."caseId" = f."caseId";

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'customer_participant', f."participantId", c."createdAt"
FROM "case_origin_facts" f
JOIN "ServiceCase" c ON c."companyId" = f."companyId" AND c."caseId" = f."caseId"
WHERE f."participantId" IS NOT NULL;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'inbound_delivery',
       COALESCE(f."messageId", f."observedMessageId"), c."createdAt"
FROM "case_origin_facts" f
JOIN "ServiceCase" c ON c."companyId" = f."companyId" AND c."caseId" = f."caseId"
WHERE COALESCE(f."messageId", f."observedMessageId") IS NOT NULL;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'guard_decision',
       COALESCE(f."decisionId", f."observedDecisionId"), NULL
FROM "case_origin_facts" f
WHERE COALESCE(f."decisionId", f."observedDecisionId") IS NOT NULL;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'audit_event', f."openingEventId", c."createdAt"
FROM "case_origin_facts" f
JOIN "ServiceCase" c ON c."companyId" = f."companyId" AND c."caseId" = f."caseId"
WHERE f."openingEventId" IS NOT NULL;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'audit_event', f."effectEventId", NULL
FROM "case_origin_facts" f
WHERE f."effectEventId" IS NOT NULL;

INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference", "observedAt")
SELECT f."companyId", f."caseId", 'operation_chain', f."effectOperationId", NULL
FROM "case_origin_facts" f
WHERE f."effectOperationId" IS NOT NULL;

-- Ambiguous history is quarantined, and so is the work it already queued: a pending, in-flight
-- or unknown operation on an ambiguous case is fenced here rather than discovered later by a
-- recovery sweep that might already have mutated something.
INSERT INTO "CaseOriginQuarantine" (
  "quarantineId", "companyId", "caseId", "purpose", "targetKey", "refusal", "operationId", "detectedAt"
)
SELECT gen_random_uuid(), r."companyId", r."caseId", 'cutover', 'case', 'ambiguous_origin', NULL, now()
FROM "CaseOriginRecord" r
WHERE r."classification" = 'ambiguous';

INSERT INTO "CaseOriginQuarantine" (
  "quarantineId", "companyId", "caseId", "purpose", "targetKey", "refusal", "operationId", "detectedAt"
)
SELECT gen_random_uuid(), o."companyId", o."caseId", 'cutover', o."operationId"::text,
       'ambiguous_origin', o."operationId", now()
FROM "Operation" o
JOIN "CaseOriginRecord" r ON r."companyId" = o."companyId" AND r."caseId" = o."caseId"
WHERE r."classification" = 'ambiguous'
  AND o."status" IN ('pending', 'in_flight', 'unknown');
