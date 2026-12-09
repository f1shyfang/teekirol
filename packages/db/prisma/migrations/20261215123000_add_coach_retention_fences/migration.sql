CREATE TABLE "AnalyticsDeletionClock" (
  "companyId" uuid PRIMARY KEY REFERENCES "Company" ("companyId") ON DELETE CASCADE ON UPDATE CASCADE,
  "lastEpoch" integer NOT NULL CHECK ("lastEpoch" > 0)
);

CREATE TABLE "AnalyticsDeletionFence" (
  "companyId" uuid NOT NULL REFERENCES "Company" ("companyId") ON DELETE CASCADE ON UPDATE CASCADE,
  "scope" "AnalyticsDeletionScope" NOT NULL,
  "scopeId" varchar(200) NOT NULL,
  "epoch" integer NOT NULL CHECK ("epoch" > 0),
  PRIMARY KEY ("companyId", "scope", "scopeId"),
  CHECK (("scope" = 'company' AND "scopeId" = '') OR ("scope" IN ('subject', 'case') AND "scopeId" <> ''))
);

INSERT INTO "AnalyticsDeletionClock" ("companyId", "lastEpoch")
  SELECT "companyId", max("epoch") FROM "AnalyticsDeletionEpoch" GROUP BY "companyId";

INSERT INTO "AnalyticsDeletionFence" ("companyId", "scope", "scopeId", "epoch")
  SELECT "companyId", "scope",
    CASE WHEN "scope" = 'company' THEN '' ELSE lower("scopeId") END,
    max("epoch")
  FROM "AnalyticsDeletionEpoch"
  WHERE "scope" <> 'expired_sources' AND ("scope" = 'company' OR "scopeId" IS NOT NULL)
  GROUP BY 1, 2, 3;

CREATE INDEX "AnalyticsDeletionEpoch_company_recorded_idx"
  ON "AnalyticsDeletionEpoch" ("companyId", "recordedAt", "epoch");

CREATE FUNCTION "Analytics_store_delete_fence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "AnalyticsDeletionClock" ("companyId", "lastEpoch")
    VALUES (NEW."companyId", NEW."epoch")
    ON CONFLICT ("companyId") DO UPDATE
      SET "lastEpoch" = greatest("AnalyticsDeletionClock"."lastEpoch", EXCLUDED."lastEpoch");
  IF NEW."scope" <> 'expired_sources' THEN
    INSERT INTO "AnalyticsDeletionFence" ("companyId", "scope", "scopeId", "epoch")
    VALUES (
      NEW."companyId", NEW."scope",
      CASE WHEN NEW."scope" = 'company' THEN '' ELSE lower(NEW."scopeId") END,
      NEW."epoch"
    )
    ON CONFLICT ("companyId", "scope", "scopeId") DO UPDATE
      SET "epoch" = greatest("AnalyticsDeletionFence"."epoch", EXCLUDED."epoch");
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AnalyticsDeletionEpoch_keep_fence"
  BEFORE INSERT ON "AnalyticsDeletionEpoch"
  FOR EACH ROW EXECUTE FUNCTION "Analytics_store_delete_fence"();
