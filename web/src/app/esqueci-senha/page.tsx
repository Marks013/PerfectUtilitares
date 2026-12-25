import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { Providers } from "@/app/providers";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import styles from "@/components/auth/portal-auth.module.css";

export default function EsqueciSenhaPage() {
  return (
    <main className={styles.gateway}>
      <div className={styles.theme}>
        <ThemeToggle />
      </div>
      <Providers>
        <ForgotPasswordForm />
      </Providers>
    </main>
  );
}
