import { redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { AccountDeletePanel } from "@/components/account-delete-panel";
import { AccountProfilePanel } from "@/components/account-profile-panel";
import styles from "@/components/account.module.css";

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
    <div className={styles.workspace}>
      <header className={styles.header}>
        <h1>Conta</h1>
        <p>Atualize seu nome ou troque sua senha.</p>
      </header>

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
