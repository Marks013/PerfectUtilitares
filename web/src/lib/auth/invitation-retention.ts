import { prisma } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;
const INVITATION_HISTORY_DAYS = 30;

export function invitationHistoryWhere(tenantId?: string, now = new Date()) {
  return {
    tenantId,
    purpose: "INVITATION",
    expiresAt: { gte: new Date(now.getTime() - INVITATION_HISTORY_DAYS * DAY_MS) },
  };
}

export async function cleanupExpiredAccountInvitations(now = new Date()) {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  return prisma.userInvitation.deleteMany({
    where: {
      OR: [
        { purpose: "INVITATION", expiresAt: { lt: before(INVITATION_HISTORY_DAYS) } },
        { purpose: "PASSWORD_RESET", expiresAt: { lt: before(1) } },
      ],
    },
  });
}
