ALTER TABLE "InboundDelivery" ADD COLUMN "confirmationProposalId" UUID;
CREATE INDEX "CaseMessage_companyId_inReplyToMessageId_idx" ON "CaseMessage"("companyId", "inReplyToMessageId");
