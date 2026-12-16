-- AlterTable
ALTER TABLE "PresenceEvent" ADD COLUMN     "coverPhotoId" TEXT;

-- CreateTable
CREATE TABLE "PresenceCoverPhoto" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PresenceCoverPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PresenceInvitationTemplate" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "theme" JSONB NOT NULL,
    "content" JSONB,
    "coverPhotoId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PresenceInvitationTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PresenceCoverPhoto_createdAt_idx" ON "PresenceCoverPhoto"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PresenceCoverPhoto_tenantId_id_key" ON "PresenceCoverPhoto"("tenantId", "id");

-- CreateIndex
CREATE INDEX "PresenceInvitationTemplate_tenantId_coverPhotoId_idx" ON "PresenceInvitationTemplate"("tenantId", "coverPhotoId");

-- CreateIndex
CREATE UNIQUE INDEX "PresenceInvitationTemplate_tenantId_name_key" ON "PresenceInvitationTemplate"("tenantId", "name");

-- CreateIndex
CREATE INDEX "PresenceEvent_tenantId_coverPhotoId_idx" ON "PresenceEvent"("tenantId", "coverPhotoId");

-- AddForeignKey
ALTER TABLE "PresenceCoverPhoto" ADD CONSTRAINT "PresenceCoverPhoto_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceInvitationTemplate" ADD CONSTRAINT "PresenceInvitationTemplate_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceInvitationTemplate" ADD CONSTRAINT "PresenceInvitationTemplate_tenantId_coverPhotoId_fkey" FOREIGN KEY ("tenantId", "coverPhotoId") REFERENCES "PresenceCoverPhoto"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "PresenceEvent" ADD CONSTRAINT "PresenceEvent_tenantId_coverPhotoId_fkey" FOREIGN KEY ("tenantId", "coverPhotoId") REFERENCES "PresenceCoverPhoto"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
