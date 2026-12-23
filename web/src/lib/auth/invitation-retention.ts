import { and, db, or } from "@/lib/db";

const DAY_MS = 24 * 60 * 60 * 1000;
const INVITATION_HISTORY_DAYS = 30;

/** Consulta dos convites exibidos no histórico; quem chama escolhe campos, ordem e limite. */
export function invitationHistory(tenantId?: string, now = new Date()) {
  const since = new Date(now.getTime() - INVITATION_HISTORY_DAYS * DAY_MS);
  const history = db.orm.public.UserInvitation.where({ purpose: "INVITATION" }).where(invitation => invitation.expiresAt.gte(since));
  return tenantId === undefined ? history : history.where({ tenantId });
}

export async function cleanupExpiredAccountInvitations(now = new Date()) {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const count = await db.orm.public.UserInvitation.where(invitation =>
    or(
      and(invitation.purpose.eq("INVITATION"), invitation.expiresAt.lt(before(INVITATION_HISTORY_DAYS))),
      and(invitation.purpose.eq("PASSWORD_RESET"), invitation.expiresAt.lt(before(1))),
    ),
  ).deleteAndCount();
  return { count };
}
