ALTER TABLE "AnalyticsProposalRevision"
  ADD COLUMN "editRequestKey" varchar(120),
  ADD COLUMN "editRequestDigest" varchar(71);
CREATE UNIQUE INDEX "AnalyticsProposalRevision_companyId_editRequestKey_key"
  ON "AnalyticsProposalRevision" ("companyId", "editRequestKey");
