ALTER TABLE "AnalyticsAssessmentReview" ADD COLUMN "correctionPayload" jsonb;
ALTER TABLE "AnalyticsAssessmentReview" ADD CONSTRAINT "AnalyticsAssessmentReview_qa_correction_shape"
  CHECK ("correctionPayload" IS NULL OR (
    "disposition" = 'corrected' AND "publicationDeletionEpoch" IS NOT NULL
    AND jsonb_typeof("correctionPayload") = 'object'));

-- A pre-correction worker may share the upgraded database. Historical receipts and
-- publications are preserved, but an authorized correction needs its bound proof to insert.
CREATE FUNCTION "Analytics_require_bound_qa_correction"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "AnalyticsAssessmentReview" r
    WHERE r."companyId" = NEW."companyId"
      AND r."subjectId" = NEW."subjectId"
      AND r."reviewId" = NEW."authorizationReviewId"
      AND r."assessmentId" = NEW."supersedesAssessmentId"
      AND r."disposition" = 'corrected'
      AND r."evidenceGeneration" = NEW."generation"
      AND r."targetRubricDigest" = NEW."rubricDigest"
      AND r."correctionPayload"->>'digest' = NEW."inputDigest"
  ) THEN
    RAISE check_violation USING MESSAGE = 'an authorized QA correction needs a bound proof';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AnalyticsAssessment_require_bound_qa_correction"
  BEFORE INSERT ON "AnalyticsAssessment"
  FOR EACH ROW WHEN (NEW."kind" = 'correction' AND NEW."authorizationReviewId" IS NOT NULL)
  EXECUTE FUNCTION "Analytics_require_bound_qa_correction"();
