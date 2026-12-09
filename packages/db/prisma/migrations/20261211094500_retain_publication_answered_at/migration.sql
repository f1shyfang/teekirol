-- Retain the received time of an answered publication.
--
-- The publication is the customer-facing result and it already keeps the attributed answer
-- and its provenance when retention purges the evidence behind it. The time the merchant
-- answered was only readable from that evidence row, so a purged evidence row left the
-- answer with no time and the status panel suppressed it. The column is additive: every
-- existing row keeps NULL, which is the honest value for an outcome that carries no answer
-- and for a result recorded before this column existed.

-- AlterTable
ALTER TABLE "OutreachPublication" ADD COLUMN "answeredAt" TIMESTAMPTZ(3);

-- backfill:answeredAt
-- An answered publication may take the received time of the evidence it names, and only
-- from that row: a retained evidence row is the authoritative record of when the answer
-- arrived. `publishedAt` is when the join wrote the result, not when the merchant replied,
-- so it is never used to invent a received time. A publication whose evidence was already
-- purged, whose evidence is missing, or whose outcome is not `answered` stays NULL.
UPDATE "OutreachPublication" AS p
SET "answeredAt" = e."receivedAt"
FROM "OutreachEvidence" AS e
WHERE p."outcome" = 'answered'
  AND p."evidenceId" IS NOT NULL
  AND e."companyId" = p."companyId"
  AND e."runId" = p."runId"
  AND e."evidenceId" = p."evidenceId";

-- CreateIndex
-- The durable disposition a purged answer keeps is its inbox event, and the read that asks
-- "did a supported, timely reply arrive for this send?" is an existence probe on
-- (company, intent, state). Without the index that probe falls back to a scan of the
-- tenant's events, including the quarantined ones nobody is asking about.
CREATE INDEX "OutreachInboxEvent_companyId_intentId_state_idx"
  ON "OutreachInboxEvent" ("companyId", "intentId", "state");
