ALTER TYPE "AnalyticsQaReviewDisposition" ADD VALUE 'regrade_requested';
ALTER TABLE "AnalyticsAssessmentReview"
  ADD COLUMN "targetRubricId" varchar(64),
  ADD COLUMN "targetRubricVersion" varchar(20),
  ADD COLUMN "targetRubricDigest" varchar(71);
ALTER TABLE "AnalyticsAssessment"
  ADD COLUMN "regradeRequestId" uuid;
CREATE UNIQUE INDEX "AnalyticsAssessment_companyId_regradeRequestId_key"
  ON "AnalyticsAssessment" ("companyId", "regradeRequestId");
