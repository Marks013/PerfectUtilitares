import { AcceptInvitationForm } from "@/components/auth/accept-invitation-form";
import { Providers } from "@/app/providers";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import styles from "@/components/auth/portal-auth.module.css";

type ConvitePageProps = {
  params: Promise<{ token: string }>;
};

export default async function ConvitePage({ params }: ConvitePageProps) {
  const { token } = await params;

  return (
    <main className={styles.gateway}>
      <div className={styles.theme}>
        <ThemeToggle />
      </div>
      <Providers>
        <AcceptInvitationForm token={token} />
      </Providers>
    </main>
  );
}
