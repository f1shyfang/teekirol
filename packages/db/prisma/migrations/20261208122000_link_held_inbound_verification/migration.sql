ALTER TABLE "InboundDelivery" ADD COLUMN "heldVerificationId" UUID;
CREATE INDEX "InboundDelivery_companyId_heldVerificationId_idx" ON "InboundDelivery"("companyId", "heldVerificationId");
