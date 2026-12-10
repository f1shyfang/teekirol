ALTER TABLE "AnalyticsTopicAssignment" ADD COLUMN "secondaryTopicIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
