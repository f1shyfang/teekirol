-- PostgreSQL requires the enum addition to commit before this migration uses it.
-- A successful challenge may have committed before an older application wrote the step.
WITH first_verification AS (
  SELECT DISTINCT ON ("companyId", "caseId")
    "companyId", "caseId", "verificationId", "completedAt"
  FROM "VerificationRecord"
  WHERE "caseId" IS NOT NULL AND "status" = 'succeeded' AND "completedAt" IS NOT NULL
  ORDER BY "companyId", "caseId", "completedAt", "verificationId"
)
UPDATE "ServiceCase" c
SET "lastStepId" = 'identity-verified:' || v."verificationId",
    "lastStepRecordedAt" = v."completedAt",
    "lastStepOperationId" = NULL
FROM first_verification v
WHERE c."companyId" = v."companyId" AND c."caseId" = v."caseId"
  AND c."lastStepId" = 'case-opened' AND c."lastStep" = 'identity_verified';

UPDATE "ServiceCase"
SET "lastStep" = 'request_opened',
    "lastStepRecordedAt" = "createdAt",
    "lastStepOperationId" = NULL
WHERE "lastStepId" = 'case-opened' AND "lastStep" = 'identity_verified';
