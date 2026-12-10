-- CreateTable
CREATE TABLE "LegacySanitationCursor" (
    "companyId" UUID NOT NULL,
    "entity" VARCHAR(32) NOT NULL,
    "cursor" VARCHAR(200),
    "stateVersion" INTEGER NOT NULL DEFAULT 1,
    "leaseOwner" VARCHAR(64),
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "batches" INTEGER NOT NULL DEFAULT 0,
    "scanned" INTEGER NOT NULL DEFAULT 0,
    "sanitized" INTEGER NOT NULL DEFAULT 0,
    "quarantined" INTEGER NOT NULL DEFAULT 0,
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LegacySanitation_company_entity_key" PRIMARY KEY ("companyId","entity")
);

-- CreateTable
CREATE TABLE "LegacyContentQuarantine" (
    "companyId" UUID NOT NULL,
    "entity" VARCHAR(32) NOT NULL,
    "targetId" UUID NOT NULL,
    "field" VARCHAR(64) NOT NULL,
    "reason" "GuardReasonCode" NOT NULL,
    "settingsRevision" INTEGER NOT NULL,
    "decisionId" UUID NOT NULL,
    "quarantinedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LegacyQuarantine_target_key" PRIMARY KEY ("companyId","entity","targetId","field")
);

-- CreateTable
CREATE TABLE "LegacyIdAlias" (
    "companyId" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "storedId" UUID NOT NULL,
    "publicId" UUID NOT NULL,
    "mappingVersion" VARCHAR(16) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LegacyAlias_company_kind_stored_key" PRIMARY KEY ("companyId","kind","storedId")
);

-- CreateTable
CREATE TABLE "LegacySanitationFixture" (
    "dataset" VARCHAR(64) NOT NULL,
    "note" VARCHAR(200) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LegacySanitationFixture_pkey" PRIMARY KEY ("dataset")
);

-- CreateIndex
CREATE INDEX "LegacyQuarantine_company_entity_idx" ON "LegacyContentQuarantine"("companyId", "entity", "quarantinedAt");

-- CreateIndex
CREATE UNIQUE INDEX "LegacyAlias_company_kind_public_key" ON "LegacyIdAlias"("companyId", "kind", "publicId");







-- AddForeignKey
ALTER TABLE "LegacySanitationCursor" ADD CONSTRAINT "LegacySanitationCursor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyContentQuarantine" ADD CONSTRAINT "LegacyContentQuarantine_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyContentQuarantine" ADD CONSTRAINT "LegacyContentQuarantine_companyId_decisionId_fkey" FOREIGN KEY ("companyId", "decisionId") REFERENCES "GuardDecisionRecord"("companyId", "decisionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegacyIdAlias" ADD CONSTRAINT "LegacyIdAlias_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
