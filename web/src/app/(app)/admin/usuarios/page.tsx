import { redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { UsersManager } from "@/components/users-manager";
import { UserUsagePanel } from "@/components/user-usage-panel";
import styles from "@/components/portal-admin.module.css";
import {
  adminUserPageArgs,
  adminUserPageResult,
  adminUserPaginationSchema,
} from "@/lib/admin-user-pagination";
import { invitationHistoryWhere } from "@/lib/auth/invitation-retention";
import { prisma } from "@/lib/prisma";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Usuários",
};

export default async function UsuariosPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth();

  if (
    session?.user.status !== "ACTIVE" ||
    session.user.role !== "ADMIN"
  ) {
    redirect("/dashboard");
  }

  const { q, after, before } = await searchParams;
  const parsed = adminUserPaginationSchema.safeParse({ q, after, before });
  const pagination = parsed.success ? parsed.data : { q: "" };
  const [rows, tenants, invitations] = await Promise.all([
    prisma.user.findMany({
      ...adminUserPageArgs(pagination),
      select: {
        id: true,
        tenantId: true,
        tenant: { select: { id: true, name: true, slug: true } },
        email: true,
        name: true,
        role: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.tenant.findMany({
      select: { id: true, name: true, slug: true, createdAt: true, updatedAt: true },
      orderBy: { name: "asc" },
      take: 200,
    }),
    prisma.userInvitation.findMany({
      where: invitationHistoryWhere(),
      select: {
        id: true,
        tenantId: true,
        tenant: { select: { name: true, slug: true } },
        email: true,
        name: true,
        role: true,
        expiresAt: true,
        acceptedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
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
          initialInvitations={invitations.map((invitation) => ({
            ...invitation,
            createdAt: invitation.createdAt.toISOString(),
            expiresAt: invitation.expiresAt.toISOString(),
            acceptedAt: invitation.acceptedAt?.toISOString() ?? null,
          }))}
          initialTenants={tenants.map((tenant) => ({
            ...tenant,
            createdAt: tenant.createdAt.toISOString(),
            updatedAt: tenant.updatedAt.toISOString(),
          }))}
          initialUsers={users.map((user) => ({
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
