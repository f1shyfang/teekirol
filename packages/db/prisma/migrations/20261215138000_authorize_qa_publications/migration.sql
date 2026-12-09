BEGIN;

ALTER TABLE "AnalyticsAssessmentReview" ADD COLUMN "publicationDeletionEpoch" integer;
ALTER TABLE "AnalyticsAssessment" ADD COLUMN "authorizationReviewId" uuid;
ALTER TABLE "AnalyticsWorkItem" ADD COLUMN "authorizationReviewId" uuid;

CREATE UNIQUE INDEX "AnalyticsAssessmentReview_qa_work_scope_key"
  ON "AnalyticsAssessmentReview" ("companyId", "subjectId", "reviewId");
CREATE UNIQUE INDEX "AnalyticsAssessmentReview_qa_parent_scope_key"
  ON "AnalyticsAssessmentReview" ("companyId", "subjectId", "assessmentId", "reviewId");

-- An explicit, matching historic regrade link is enough to classify the existing result.
-- Neither the clock nor an authorization for an unpublished legacy request can be inferred.
UPDATE "AnalyticsAssessment" AS a
SET "authorizationReviewId" = r."reviewId"
FROM "AnalyticsAssessmentReview" AS r, "AnalyticsAssessment" AS parent
WHERE r."companyId" = a."companyId"
  AND r."subjectId" = a."subjectId"
  AND r."reviewId" = a."regradeRequestId"
  AND r."assessmentId" = a."supersedesAssessmentId"
  AND r."disposition" = 'regrade_requested'
  AND r."evidenceGeneration" = a."generation"
  AND r."targetRubricId" = a."rubricId"
  AND r."targetRubricVersion" = a."rubricVersion"
  AND r."targetRubricDigest" = a."rubricDigest"
  AND parent."companyId" = a."companyId" AND parent."subjectId" = a."subjectId"
  AND parent."assessmentId" = a."supersedesAssessmentId"
  AND parent."revision" < a."revision" AND parent."generation" = a."generation"
  AND (parent."rubricId", parent."rubricVersion") IS DISTINCT FROM (a."rubricId", a."rubricVersion")
  AND a."kind" = 'regrade';

CREATE UNIQUE INDEX "AnalyticsAssessment_qa_authorization_key"
  ON "AnalyticsAssessment" ("companyId", "authorizationReviewId");
CREATE UNIQUE INDEX "AnalyticsAssessment_ordinary_identity_key"
  ON "AnalyticsAssessment" ("companyId", "subjectId", "generation", "rubricId", "rubricVersion", "evaluatorBuild", "rulesVersion")
  WHERE "authorizationReviewId" IS NULL;

ALTER TABLE "AnalyticsAssessment" ADD CONSTRAINT "AnalyticsAssessment_qa_authorization_fkey"
  FOREIGN KEY ("companyId", "subjectId", "supersedesAssessmentId", "authorizationReviewId")
  REFERENCES "AnalyticsAssessmentReview" ("companyId", "subjectId", "assessmentId", "reviewId");
ALTER TABLE "AnalyticsWorkItem" ADD CONSTRAINT "AnalyticsWorkItem_qa_authorization_fkey"
  FOREIGN KEY ("companyId", "subjectId", "authorizationReviewId")
  REFERENCES "AnalyticsAssessmentReview" ("companyId", "subjectId", "reviewId");
ALTER TABLE "AnalyticsAssessment" ADD CONSTRAINT "AnalyticsAssessment_qa_authorization_shape"
  CHECK ("authorizationReviewId" IS NULL OR (
    "supersedesAssessmentId" IS NOT NULL AND "kind" IN ('correction', 'regrade')));
ALTER TABLE "AnalyticsWorkItem" ADD CONSTRAINT "AnalyticsWorkItem_qa_authorization_shape"
  CHECK ("authorizationReviewId" IS NULL OR "component" = 'qa');
ALTER TABLE "AnalyticsAssessmentReview" ADD CONSTRAINT "AnalyticsAssessmentReview_qa_authorization_shape"
  CHECK ("publicationDeletionEpoch" IS NULL OR (
    "publicationDeletionEpoch" >= 0 AND "disposition" IN ('corrected', 'regrade_requested')
    AND "targetRubricId" IS NOT NULL AND "targetRubricVersion" IS NOT NULL AND "targetRubricDigest" IS NOT NULL));

-- Normal source capture replaces the generation. A queued review never transfers to
-- that generation. Explicit source deletion also cancels the queued authorization.
CREATE FUNCTION "Analytics_clear_stale_qa_authorization"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."authorizationReviewId" IS NOT NULL
     AND NEW."authorizationReviewId" IS NOT DISTINCT FROM OLD."authorizationReviewId"
     AND (NEW."generation" IS DISTINCT FROM OLD."generation"
       OR (NEW."state" = 'unscored' AND NEW."lastError" = 'source_unavailable')) THEN
    NEW."authorizationReviewId" := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "AnalyticsWorkItem_clear_stale_qa_authorization"
  BEFORE UPDATE OF "generation", "state" ON "AnalyticsWorkItem"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_clear_stale_qa_authorization"();

DROP INDEX "AnalyticsAssessment_subject_generation_key";
COMMIT;
