import { redirect } from "next/navigation";
import { KeyRound } from "lucide-react";
import Link from "next/link";
import { auth } from "@/auth";
import styles from "@/components/auth/portal-auth.module.css";
import { BCRYPT_PASSWORD_MAX_LENGTH } from "@/lib/auth/password";
import { parseRetryAfterSeconds, retryAfterInstruction } from "@/lib/api/retry-after";
import { loginAction } from "./actions";
import { LoginSubmitButton } from "./login-submit-button";
import { safeCallbackUrl } from "./safe-callback-url";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Entrar",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ callbackUrl?: string; error?: string; code?: string }> }) {
  const session = await auth();
  if (session?.user.status === "ACTIVE") {
    redirect("/dashboard");
  }

  const params = await searchParams;
  const callbackUrl = safeCallbackUrl(params.callbackUrl);
  const errorMessageByCode: Record<string, string> = {
    missing: "Informe o e-mail e a senha para acessar o sistema.",
    email: "Informe um e-mail válido, como nome@empresa.com.",
    password: "Informe sua senha.",
    rate: "Muitas tentativas de acesso. Aguarde alguns minutos e tente novamente.",
    unavailable: "O acesso está temporariamente indisponível. Aguarde alguns instantes e tente novamente.",
    "rate-unavailable": "O controle de tentativas está temporariamente indisponível. Tente novamente em instantes.",
    credentials: "E-mail ou senha não conferem. Revise os dados ou use a recuperação de senha.",
  };
  const retrySeconds =
    params.error === "CredentialsSignin" && typeof params.code === "string" && params.code.startsWith("rate-")
      ? parseRetryAfterSeconds(params.code.slice(5))
      : undefined;
  const errorMessage =
    retrySeconds !== undefined
      ? `Muitas tentativas de acesso. ${retryAfterInstruction(retrySeconds)}`
      : params.error
        ? (errorMessageByCode[params.error] ?? errorMessageByCode.credentials)
        : null;

  return (
    <main className={styles.gateway}>
      <div className={styles.frame}>
        <div className={styles.intro}>
          <Link className={styles.brand} href="/dashboard">
            PerfectUtilitares
          </Link>
          <h1>Acesse sua conta</h1>
          <p>Consulte seu histórico de validações e use as ferramentas disponíveis para o seu perfil.</p>
        </div>
        <form action={loginAction} aria-labelledby="login-title" className={styles.card}>
          <div className={styles.formHead}>
            <span className={styles.formIcon}>
              <KeyRound size={20} aria-hidden="true" />
            </span>
            <h2 id="login-title">Entrar</h2>
          </div>
          <input type="hidden" name="callbackUrl" value={callbackUrl} />

          {errorMessage ? (
            <p role="alert" className="app-radius-md border app-border-danger app-bg-danger-soft px-3 py-2 text-sm app-text-danger">
              {errorMessage}
            </p>
          ) : null}

          <label className={styles.field}>
            E-mail
            <input name="email" type="email" autoComplete="username" maxLength={254} required placeholder="nome@empresa.com" />
          </label>

          <label className={styles.field}>
            Senha
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
              required
              placeholder="Digite sua senha"
            />
          </label>

          <Link href="/esqueci-senha" className={styles.recoveryLink}>
            Esqueci minha senha
          </Link>
          <LoginSubmitButton />
          <Link href="/dashboard" className={styles.link}>
            Continuar sem entrar
          </Link>
        </form>
      </div>
    </main>
  );
}
