"use client";

import { LockKeyhole, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import styles from "./unimed.module.css";

type UnimedAccessFormProps = {
  nextPath: string;
};

export function UnimedAccessForm({ nextPath }: UnimedAccessFormProps) {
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
      const response = await fetch("/api/unimed/access/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (response.status >= 500) {
        setError("O acesso ao Unimed está indisponível. Tente novamente em instantes.");
        return;
      }
      const payload = (await response.json()) as {
        error?: { message?: string };
      };
      if (!response.ok) {
        setError(
          payload.error?.message ?? "Não foi possível liberar o módulo.",
        );
        return;
      }
      router.replace(nextPath);
      router.refresh();
    } catch {
      setError("Falha de conexão. Tente novamente.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className={styles.accessPanel} aria-labelledby="unimed-access-title">
      <div className="mb-6 flex items-start gap-4">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-[color:var(--app-teal-soft)] text-[color:var(--app-teal)]">
          <LockKeyhole className="size-6" aria-hidden="true" />
        </span>
        <div>
          <h1 id="unimed-access-title" className="text-2xl font-black text-[color:var(--app-fg)]">
            Acesso Unimed
          </h1>
          <p className="mt-1 text-sm text-[color:var(--app-muted)]">
            Digite a senha do módulo. O acesso será identificado e
            registrado automaticamente.
          </p>
        </div>
      </div>

      <form onSubmit={unlock} className="space-y-4">
        <label className="block text-sm font-bold text-[color:var(--app-fg)]">
          Senha
          <input
            autoComplete="current-password"
            className="app-input mt-2 w-full"
            maxLength={72}
            onChange={(event) => setPassword(event.target.value)}
            required
            type="password"
            value={password}
          />
        </label>
        {error ? (
          <p role="alert" className="rounded-lg border border-[color:var(--app-danger-border)] bg-[color:var(--app-danger-soft)] p-3 text-sm text-[color:var(--app-danger-text)]">
            {error}
          </p>
        ) : null}
        <button
          className={`${styles.primaryAction} w-full`}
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
