import { redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { AccountDeletePanel } from "@/components/account-delete-panel";
import { AccountProfilePanel } from "@/components/account-profile-panel";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Minha conta",
};

export default async function ContaPage() {
  const session = await auth();

  if (session?.user.status !== "ACTIVE") {
    redirect("/login");
  }

  return (
    <div className="max-w-4xl space-y-4">
      <div>
        <h1 className="text-2xl font-semibold app-text">Conta</h1>
        <p className="mt-1 text-sm app-text-muted">
          Gerencie seu perfil, senha e acesso à plataforma.
        </p>
      </div>

      <Providers>
        <AccountProfilePanel
          name={session.user.name ?? ""}
          email={session.user.email ?? ""}
          role={session.user.role}
        />
        <AccountDeletePanel email={session.user.email ?? ""} />
      </Providers>
    </div>
  );
}
