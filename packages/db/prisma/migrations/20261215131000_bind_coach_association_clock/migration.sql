CREATE OR REPLACE FUNCTION "Analytics_retract_case_current"(
  p_company uuid,
  p_case_id uuid,
  p_reason varchar(64),
  p_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_at timestamptz := coalesce(p_at, transaction_timestamp());
  v_entitlement "AnalyticsEntitlement"%ROWTYPE;
  v_previous "AnalyticsShadowDecision"%ROWTYPE;
  v_found boolean := false;
  v_generation integer;
  v_revision integer;
  v_decision uuid;
BEGIN
  IF p_company IS NULL OR p_case_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- The row lock is what makes the new revision unique: two facts that falsify the same
  -- unit serialize here instead of minting the same revision number twice.
  SELECT * INTO v_entitlement
  FROM "AnalyticsEntitlement" e
  WHERE e."companyId" = p_company AND e."caseId" = p_case_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- With no standing unit there is nothing to withdraw.
  IF v_entitlement."unitCount" = 0 THEN
    RETURN NULL;
  END IF;

  IF v_entitlement."currentDecisionId" IS NOT NULL THEN
    SELECT * INTO v_previous
    FROM "AnalyticsShadowDecision" d
    WHERE d."companyId" = p_company
      AND d."caseId" = p_case_id
      AND d."decisionId" = v_entitlement."currentDecisionId";
    v_found := FOUND;
  ELSE
    SELECT * INTO v_previous
    FROM "AnalyticsShadowDecision" d
    WHERE d."companyId" = p_company
      AND d."caseId" = p_case_id
      AND d."unitCount" > 0
      AND d."retractedAt" IS NULL
    ORDER BY d."revision" DESC, d."recordedAt" DESC
    LIMIT 1;
    v_found := FOUND;
  END IF;

  IF NOT v_found THEN
    -- A positive unit with no decision behind it cannot stay positive. The claim is
    -- cleared fail closed rather than left standing on authority nothing can name.
    UPDATE "AnalyticsEntitlement"
    SET "state" = 'retracted',
        "unitCount" = 0,
        "updatedAt" = v_at
    WHERE "companyId" = p_company AND "caseId" = p_case_id;
    RETURN NULL;
  END IF;

  -- A late association or a compatibility writer's wall clock can be earlier than
  -- the logical ledger instant. Preserve its causal predecessor without rewriting it.
  v_at := greatest(v_at, v_previous."asOf", v_previous."evaluatedAt",
                   v_previous."recordedAt", v_entitlement."updatedAt");

  SELECT s."sourceGeneration" INTO v_generation
  FROM "AnalyticsSubject" s
  WHERE s."companyId" = p_company AND s."caseId" = p_case_id;
  v_generation := coalesce(v_generation, v_previous."generation", 1);

  SELECT coalesce(max(d."revision"), 0) + 1 INTO v_revision
  FROM "AnalyticsShadowDecision" d
  WHERE d."companyId" = p_company
    AND d."caseId" = p_case_id
    AND d."entitlementKey" = v_entitlement."entitlementKey";

  -- The retraction pins the agreement, rule and config versions the unit was granted
  -- under, reuses its input digest, and keeps the observation it was based on. It
  -- invents no text and evaluates nothing.
  INSERT INTO "AnalyticsShadowDecision" (
    "decisionId", "companyId", "caseId", "entitlementKey", "agreementId",
    "agreementVersion", "generation", "revision", "ruleVersion", "configVersion",
    "inputDigest", "state", "unitCount", "gates", "reasons", "observation",
    "observationHours", "authority", "supersedesDecisionId", "retractedAt",
    "retractionReason", "asOf", "evaluatedAt", "recordedAt"
  )
  VALUES (
    gen_random_uuid(), p_company, p_case_id, v_entitlement."entitlementKey",
    v_previous."agreementId", v_previous."agreementVersion", v_generation, v_revision,
    v_previous."ruleVersion", v_previous."configVersion", v_previous."inputDigest",
    'retracted', 0, v_previous."gates", ARRAY[p_reason::text], v_previous."observation",
    v_previous."observationHours", v_previous."authority", v_previous."decisionId", v_at,
    p_reason, v_at, v_at, v_at
  )
  RETURNING "decisionId" INTO v_decision;

  UPDATE "AnalyticsEntitlement"
  SET "state" = 'retracted',
      "unitCount" = 0,
      "currentDecisionId" = v_decision,
      "revision" = v_revision,
      "updatedAt" = v_at
  WHERE "companyId" = p_company AND "caseId" = p_case_id;

  RETURN v_decision;
END;
$$;

CREATE OR REPLACE FUNCTION "Analytics_open_resolution_hold"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_company uuid;
  v_case_id uuid;
  v_message uuid;
  v_status "CaseStatus";
  v_terminal boolean;
  v_resolved_at timestamptz;
  v_reopened_at timestamptz;
  v_ordered_after boolean;
  v_message_at timestamptz;
  v_associated_at timestamptz;
  v_generation integer;
  v_hold uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."direction" <> 'inbound' OR NEW."caseId" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW."direction" <> 'inbound'
       OR NEW."caseId" IS NULL
       OR NEW."caseId" IS NOT DISTINCT FROM OLD."caseId" THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  v_company := NEW."companyId";
  v_case_id := NEW."caseId";
  v_message := NEW."messageId";
  v_message_at := coalesce(NEW."receivedAt", NEW."createdAt");
  -- Only a trusted writer can set the transaction-local association clock. Legacy
  -- writers use transaction time. Arrival remains available on the inbound row.
  v_associated_at := greatest(v_message_at, coalesce(
    nullif(current_setting('teekirol.analytics_associated_at', true), '')::timestamptz,
    transaction_timestamp()
  ));

  SELECT c."status" INTO v_status
  FROM "ServiceCase" c
  WHERE c."companyId" = v_company AND c."caseId" = v_case_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_terminal := v_status IN ('resolved', 'closed');

  -- The last resolution and the last reopen decide whether this case is still inside a
  -- resolution epoch. A contact that arrived after that resolution, inside an epoch that
  -- has not been reopened since, contradicts the unit even when the case row has already
  -- moved on.
  SELECT max(e."effectiveAt") FILTER (WHERE e."kind" IN ('case_resolved', 'case_re_resolved')),
         max(e."effectiveAt") FILTER (WHERE e."kind" = 'case_reopened')
  INTO v_resolved_at, v_reopened_at
  FROM "AnalyticsLifecycleEvent" e
  WHERE e."companyId" = v_company AND e."caseId" = v_case_id;

  v_ordered_after := v_resolved_at IS NOT NULL
    AND (v_reopened_at IS NULL OR v_resolved_at >= v_reopened_at)
    AND (v_message_at IS NULL OR v_message_at >= v_resolved_at);

  IF NOT v_terminal AND NOT v_ordered_after THEN
    RETURN NULL;
  END IF;

  SELECT s."sourceGeneration" INTO v_generation
  FROM "AnalyticsSubject" s
  WHERE s."companyId" = v_company AND s."caseId" = v_case_id;

  -- The hold keeps the message identity and the authenticated delivery metadata it was
  -- given. It never reads the text: content kind is left to the disposition, so a
  -- mechanical receipt is distinguished by the stored row rather than by an exception.
  INSERT INTO "AnalyticsResolutionHold" (
    "holdId", "companyId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
    "deliveryAuthenticated", "state", "openedAt", "sourceGeneration"
  )
  VALUES (
    gen_random_uuid(), v_company, v_case_id, v_message, v_message, NEW."deliveryId",
    coalesce(NEW."deliveryAuthenticated", false), 'open',
    v_associated_at, coalesce(v_generation, 1)
  )
  ON CONFLICT ("companyId", "caseId", "canonicalMessageId") DO NOTHING
  RETURNING "holdId" INTO v_hold;

  IF v_hold IS NULL THEN
    RETURN NULL;
  END IF;

  -- The hold and the retraction it implies commit together: there is no window in which
  -- the database records the contradiction but still reports the unit as positive.
  PERFORM "Analytics_retract_case_current"(
    v_company, v_case_id, 'post_resolution_contact', v_associated_at
  );

  RETURN NULL;
END;
$$;
