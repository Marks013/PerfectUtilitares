"use client";

import { useMutation } from "@tanstack/react-query";
import { LockKeyhole, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { failureMessages, unlockReajuste } from "./reajuste-requests";
import styles from "./reajuste-salarial.module.css";

export function ReajusteSalarialAccessForm({
  nextPath,
}: {
  nextPath: string;
}) {
  const router = useRouter();
  const { register, handleSubmit } = useForm({ defaultValues: { password: "" } });
  const unlock = useMutation({
    mutationFn: unlockReajuste,
    onSuccess: () => {
      router.replace(nextPath);
      router.refresh();
    },
    gcTime: 0,
  });
  const submitting = unlock.isPending;
  const error = unlock.isError ? failureMessages(unlock.error, "Não foi possível liberar o módulo. Confira a senha e tente novamente.")[0] : null;

  return (
    <section className={styles.access} aria-labelledby="reajuste-access-title">
      <div className="mb-5 flex items-start gap-3">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-app-teal-soft text-app-teal">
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

      <form
        onSubmit={handleSubmit(({ password }) => {
          if (!submitting) unlock.mutate(password);
        })}
        aria-labelledby="reajuste-access-title" className={styles.accessForm}>
        <label
          htmlFor="reajuste-access-password"
          className="block text-sm font-bold text-app-fg"
        >
          Senha padrão
        </label>
        <input
          id="reajuste-access-password"
          aria-describedby={error ? "reajuste-access-error" : undefined}
          aria-invalid={error ? true : undefined}
          autoComplete="current-password"
          className="app-input w-full"
          type="password"
          {...register("password")}
          maxLength={72}
          required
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
