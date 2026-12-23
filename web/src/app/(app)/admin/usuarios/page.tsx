import { redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { UsersManager } from "@/components/users-manager";
import { UserUsagePanel } from "@/components/user-usage-panel";
import styles from "@/components/portal-admin.module.css";
import { adminUserPageQuery, adminUserPageResult, adminUserPaginationSchema } from "@/lib/admin-user-pagination";
import { invitationHistory } from "@/lib/auth/invitation-retention";
import { db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Usuários",
};

export default async function UsuariosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await auth();

  if (session?.user.status !== "ACTIVE" || session.user.role !== "ADMIN") {
    redirect("/dashboard");
  }

  const { q, after, before } = await searchParams;
  const parsed = adminUserPaginationSchema.safeParse({ q, after, before });
  const pagination = parsed.success ? parsed.data : { q: "" };
  const [rows, tenants, invitations] = await Promise.all([
    adminUserPageQuery(pagination)
      .select("id", "tenantId", "email", "name", "role", "status", "createdAt", "updatedAt")
      .include("tenant", tenant => tenant.select("id", "name", "slug"))
      .all(),
    db.orm.public.Tenant.select("id", "name", "slug", "createdAt", "updatedAt")
      .orderBy(tenant => tenant.name.asc())
      .limit(200)
      .all(),
    invitationHistory()
      .select("id", "tenantId", "email", "name", "role", "expiresAt", "acceptedAt", "createdAt")
      .include("tenant", tenant => tenant.select("name", "slug"))
      .orderBy(invitation => invitation.createdAt.desc())
      .limit(50)
      .all(),
  ]);
  const { users, nextCursor, previousCursor } = adminUserPageResult(rows, pagination);

  return (
    <div className={styles.workspace}>
      <header className={styles.header}>
        <h1>Usuários</h1>
        <p>Gerencie contas, convites e empresas. Consulte o uso por usuário.</p>
      </header>

      <Providers key={session.user.id}>
        <UsersManager
          key={JSON.stringify(pagination)}
          currentUserId={session.user.id}
          userPage={{
            q: pagination.q,
            nextCursor,
            previousCursor,
            invalidPage: !parsed.success || Boolean((after || before) && !users.length),
          }}
          initialInvitations={invitations.map(invitation => ({
            ...invitation,
            // A empresa do convite é obrigatória no banco; o tipo do include é que admite nulo.
            tenant: requireRecord(invitation.tenant),
            createdAt: invitation.createdAt.toISOString(),
            expiresAt: invitation.expiresAt.toISOString(),
            acceptedAt: invitation.acceptedAt?.toISOString() ?? null,
          }))}
          initialTenants={tenants.map(tenant => ({
            ...tenant,
            createdAt: tenant.createdAt.toISOString(),
            updatedAt: tenant.updatedAt.toISOString(),
          }))}
          initialUsers={users.map(user => ({
            ...user,
            createdAt: user.createdAt.toISOString(),
            updatedAt: user.updatedAt.toISOString(),
          }))}
          usage={<UserUsagePanel />}
        />
      </Providers>
    </div>
  );
}
