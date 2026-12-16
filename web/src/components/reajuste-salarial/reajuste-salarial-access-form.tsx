"use client";

import { LockKeyhole, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import styles from "./reajuste-salarial.module.css";

export function ReajusteSalarialAccessForm({
  nextPath,
}: {
  nextPath: string;
}) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/reajuste-salarial/access/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(
          response.status >= 500
            ? "O acesso está indisponível. Tente novamente em instantes ou fale com o administrador."
            : payload?.error?.message ?? "Não foi possível liberar o módulo. Confira a senha e tente novamente.",
        );
        return;
      }
      router.replace(nextPath);
      router.refresh();
    } catch {
      setError("Falha de conexão. Verifique sua internet e tente novamente.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className={styles.access} aria-labelledby="reajuste-access-title">
      <div className="mb-5 flex items-start gap-3">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-[color:var(--app-teal-soft)] text-[color:var(--app-teal)]">
          <LockKeyhole className="size-6" aria-hidden="true" />
        </span>
        <div>
          <h1 className={styles.accessTitle} id="reajuste-access-title">
            Reajuste salarial
          </h1>
          <p className={styles.description}>
            Para entrar, use a senha do usuário padrão do módulo Unimed.
          </p>
        </div>
      </div>

      <form onSubmit={unlock} aria-labelledby="reajuste-access-title" className={styles.accessForm}>
        <label
          htmlFor="reajuste-access-password"
          className="block text-sm font-bold text-[color:var(--app-fg)]"
        >
          Senha padrão
        </label>
        <input
          id="reajuste-access-password"
          aria-describedby={error ? "reajuste-access-error" : undefined}
          aria-invalid={error ? true : undefined}
          autoComplete="current-password"
          className="app-input w-full"
          maxLength={72}
          onChange={(event) => setPassword(event.target.value)}
          required
          type="password"
          value={password}
        />
        {error ? (
          <p
            id="reajuste-access-error"
            role="alert"
            className="rounded-xl border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger"
          >
            {error}
          </p>
        ) : null}
        <button
          className={styles.action}
          disabled={submitting}
          type="submit"
        >
          <ShieldCheck className="size-4" aria-hidden="true" />
          {submitting ? "Verificando..." : "Desbloquear módulo"}
        </button>
      </form>
    </section>
  );
}
