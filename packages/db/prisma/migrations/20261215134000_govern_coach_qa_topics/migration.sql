ALTER TABLE "AnalyticsAssessmentReview" ADD COLUMN "requestDigest" varchar(71);
ALTER TYPE "AnalyticsQaReviewDisposition" ADD VALUE 'disputed';

ALTER TABLE "AnalyticsTopicOverride"
  ADD COLUMN "requestKey" varchar(120),
  ADD COLUMN "requestDigest" varchar(71),
  ADD COLUMN "sourceGeneration" integer,
  ADD COLUMN "baseRevision" integer;
CREATE UNIQUE INDEX "AnalyticsTopicOverride_companyId_requestKey_key"
  ON "AnalyticsTopicOverride" ("companyId", "requestKey");
CREATE UNIQUE INDEX "AnalyticsTopicOverride_current_audited_idx"
  ON "AnalyticsTopicOverride" ("companyId", "assignmentId")
  WHERE "requestDigest" IS NOT NULL AND "revokedAt" IS NULL;

-- Case detail and the comparison use the same retained current override at the read watermark.
-- Former rows without a complete provenance pin remain in history only.
CREATE FUNCTION "Analytics_effective_topic_override"(
  p_company uuid, p_subject uuid, p_assignment uuid, p_as_of timestamptz
) RETURNS SETOF "AnalyticsTopicOverride" LANGUAGE sql STABLE AS $$
  SELECT o.* FROM "AnalyticsTopicOverride" o
  JOIN "AnalyticsSubject" s ON s."companyId" = o."companyId" AND s."subjectId" = o."subjectId"
  JOIN "AnalyticsTopicAssignment" a ON a."companyId" = o."companyId" AND a."subjectId" = o."subjectId"
    AND a."assignmentId" = o."assignmentId"
  JOIN "AnalyticsRetentionSchedule" schedule ON schedule."companyId" = o."companyId"
  WHERE o."companyId" = p_company AND o."subjectId" = p_subject AND o."assignmentId" = p_assignment
    AND o."sourceGeneration" = s."sourceGeneration" AND a."generation" = s."sourceGeneration"
    AND o."baseRevision" = a."revision" AND o."requestDigest" IS NOT NULL
    AND o."createdAt" <= p_as_of AND (o."revokedAt" IS NULL OR o."revokedAt" > p_as_of)
    AND NOT EXISTS (
      SELECT 1 FROM "AnalyticsDeletionFence" f WHERE f."companyId" = o."companyId" AND (
        f."scope" = 'company' OR (f."scope" = 'case' AND f."scopeId" = lower(s."caseId"::text))
        OR (f."scope" = 'subject' AND f."scopeId" = lower(s."subjectId"::text))
      )
    )
    AND jsonb_array_length(o."evidence") > 0
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(o."evidence") AS x(pointer)
      WHERE NOT EXISTS (
        SELECT 1 FROM "AnalyticsEvidenceLink" l JOIN "CaseMessage" m
          ON m."companyId" = l."companyId" AND lower(l."sourceId") = lower(m."messageId"::text)
            AND m."caseId" = s."caseId"
        WHERE l."companyId" = o."companyId" AND l."subjectId" = s."subjectId"
          AND l."source" = 'case_message' AND l."source" = x.pointer->>'source'
          AND lower(l."sourceId") = lower(x.pointer->>'sourceId')
          AND l."sourceVersion" = x.pointer->>'sourceVersion'
          AND l."deletedAt" IS NULL AND (l."expiresAt" IS NULL OR l."expiresAt" > p_as_of)
          AND m."createdAt" > p_as_of - schedule."sourceDays" * interval '1 day'
      )
    )
  ORDER BY o."createdAt" DESC, o."overrideId" DESC LIMIT 1;
$$;
