-- Give the bounded receipt sweep its own durable cursor.
--
-- The sweep that asks the provider about one case's unresolved sends reads a bounded page,
-- and it used to order that page by "lastAttemptAt". That column is the send's own timeline:
-- a claim and a result write move it. A lookup that settles nothing wrote nothing at all, so
-- twenty-five sends nobody could settle stayed at the front of every page and hid a newer
-- send whose receipt the provider could prove. Nothing about the send changes here: this is
-- the moment a sweep last asked, written before it asks.
--
-- The column is additive and nullable. An existing row keeps NULL, which is the honest value
-- for a row nobody has looked up since this column existed: it means "asked about by nobody
-- yet", not "asked about at the Unix epoch". The page orders by
-- COALESCE("reconciliationAttemptedAt", "lastAttemptAt", "preparedAt"), so a row with no cursor
-- is ordered by the age of the send it belongs to instead of ahead of every row that was tried.
-- `lastAttemptAt` keeps its meaning and is never written by a sweep or by a reconciliation.

-- AlterTable
ALTER TABLE "OutreachDelivery" ADD COLUMN "reconciliationAttemptedAt" TIMESTAMPTZ(3);

-- CreateIndex
-- Scopes the tenant's deliveries by their cursor for the stamp's compare-and-set and for any
-- tenant-wide read of the column. The page itself sorts by the COALESCE above, which no
-- single-column index expresses, so the sweep's ordering is a sort over the qualifying rows of
-- one company — bounded by the page and filtered before the cut.
CREATE INDEX "OutreachDelivery_companyId_reconciliationAttemptedAt_idx"
  ON "OutreachDelivery" ("companyId", "reconciliationAttemptedAt");
