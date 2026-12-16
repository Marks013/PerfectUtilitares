ALTER TABLE "UserInvitation"
  ADD COLUMN "invitationOrigin" TEXT,
  ADD COLUMN "deliveryFingerprint" TEXT,
  ADD COLUMN "deliverySentAt" TIMESTAMP(3);
