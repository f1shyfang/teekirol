-- Keep the lifecycle record and causal links immutable while scrubbing editorial content.
CREATE FUNCTION "Analytics_allow_lifecycle_redaction"() RETURNS trigger AS $$
BEGIN
  IF current_setting('teekirol.analytics_redact', true) = 'yes'
     AND OLD."kind" IN ('regrade_requested', 'adjudication_recorded', 'dispute_resolved', 'dispute_opened', 'correction_recorded')
     AND NEW."reason" IS NULL AND NEW."evidence" = '[]'::jsonb
     AND (to_jsonb(NEW) - 'reason' - 'evidence') = (to_jsonb(OLD) - 'reason' - 'evidence') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is immutable', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER "AnalyticsLifecycleEvent_immutable" ON "AnalyticsLifecycleEvent";
CREATE TRIGGER "AnalyticsLifecycleEvent_immutable"
  BEFORE UPDATE ON "AnalyticsLifecycleEvent"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_allow_lifecycle_redaction"();

CREATE TABLE "AnalyticsEvidenceReadAudit" (
  "auditId" uuid PRIMARY KEY,
  "companyId" uuid NOT NULL REFERENCES "Company"("companyId") ON DELETE CASCADE ON UPDATE CASCADE,
  "actorId" uuid NOT NULL,
  "purpose" varchar(30) NOT NULL CHECK ("purpose" IN ('case_detail', 'provisional_detail', 'proposal_detail', 'topic_examples')),
  "occurredAt" timestamptz(3) NOT NULL,
  "caseIds" uuid[] NOT NULL,
  "provisionalMessageId" uuid,
  "versions" jsonb NOT NULL
);
CREATE INDEX "AnalyticsEvidenceReadAudit_companyId_occurredAt_auditId_idx"
  ON "AnalyticsEvidenceReadAudit" ("companyId", "occurredAt", "auditId");
