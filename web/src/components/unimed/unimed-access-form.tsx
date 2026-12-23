"use client";

import { useMutation } from "@tanstack/react-query";
import { LockKeyhole, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import styles from "./unimed.module.css";

type UnimedAccessFormProps = {
  nextPath: string;
};

async function unlockModule(password: string) {
  const response = await fetch("/api/unimed/access/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  }).catch(() => null);
  if (!response) throw new Error("Falha de conexão. Tente novamente.");
  if (response.status >= 500) throw new Error("O acesso ao Unimed está indisponível. Tente novamente em instantes.");
  if (response.ok) return;
  const payload = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(payload?.error?.message ?? "Não foi possível liberar o módulo.");
}

export function UnimedAccessForm({ nextPath }: UnimedAccessFormProps) {
  const router = useRouter();
  const { register, handleSubmit } = useForm({ defaultValues: { password: "" } });
  const unlock = useMutation({
    mutationFn: unlockModule,
    onSuccess: () => {
      router.replace(nextPath);
      router.refresh();
    },
  });
  const submitting = unlock.isPending;
  const error = unlock.error?.message;

  return (
    <section className={styles.accessPanel} aria-labelledby="unimed-access-title">
      <div className="mb-6 flex items-start gap-4">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-app-teal-soft text-app-teal">
          <LockKeyhole className="size-6" aria-hidden="true" />
        </span>
        <div>
          <h1 id="unimed-access-title" className="text-2xl font-black text-app-fg">
            Acesso Unimed
          </h1>
          <p className="mt-1 text-sm text-app-muted">
            Digite a senha do módulo. O acesso será identificado e
            registrado automaticamente.
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit(({ password }) => { if (!submitting) unlock.mutate(password); })} className="space-y-4">
        <label className="block text-sm font-bold text-app-fg">
          Senha
          <input
            autoComplete="current-password"
            className="app-input mt-2 w-full"
            maxLength={72}
            required
            type="password"
            {...register("password")}
          />
        </label>
        {error ? (
          <p role="alert" className="rounded-lg border border-app-danger-border bg-app-danger-soft p-3 text-sm text-app-danger-text">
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
