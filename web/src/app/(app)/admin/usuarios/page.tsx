import { redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { UsersManager } from "@/components/users-manager";
import { UserUsagePanel } from "@/components/user-usage-panel";
import { prisma } from "@/lib/prisma";
import { invitationHistoryWhere } from "@/lib/auth/invitation-retention";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Usuários",
};

export default async function UsuariosPage() {
  const session = await auth();

  if (
    session?.user.status !== "ACTIVE" ||
    session.user.role !== "ADMIN"
  ) {
    redirect("/dashboard");
  }

  const [users, tenants, invitations] = await Promise.all([
    prisma.user.findMany({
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
      orderBy: [{ status: "asc" }, { name: "asc" }],
    }),
    prisma.tenant.findMany({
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

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold app-text">Usuários</h1>
        <p className="mt-1 text-sm app-text-muted">
          Administração de acesso ao sistema.
        </p>
      </div>

      <Providers>
        <UserUsagePanel />

        <UsersManager
          currentUserId={session.user.id}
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
        />
      </Providers>
    </div>
  );
}
