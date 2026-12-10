-- Nullable causal facts. Older replies retain their original record and are never backfilled.
ALTER TABLE "AnalyticsReplyBasis"
  ADD COLUMN "observedSlot" jsonb,
  ADD COLUMN "expectedNextStep" jsonb;
ALTER TABLE "AnalyticsAssessment" ADD COLUMN "projectionVersion" varchar(20);
