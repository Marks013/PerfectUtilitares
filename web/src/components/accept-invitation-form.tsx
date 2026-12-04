"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, KeyRound } from "lucide-react";
import { signOut } from "next-auth/react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { BCRYPT_PASSWORD_MAX_LENGTH } from "@/lib/auth/password";
import styles from "./portal-auth.module.css";

type ApiErrorBody = {
  error?: string | { message?: string };
};

const acceptFormSchema = z
  .object({
    password: z
      .string()
      .min(1, "Informe a senha.")
      .min(8, "A senha deve ter pelo menos 8 caracteres.")
      .max(BCRYPT_PASSWORD_MAX_LENGTH, "A senha deve ter no máximo 72 caracteres."),
    confirmPassword: z
      .string()
      .min(1, "Confirme a senha.")
      .min(8, "A confirmação deve ter pelo menos 8 caracteres.")
      .max(BCRYPT_PASSWORD_MAX_LENGTH, "A senha deve ter no máximo 72 caracteres."),
  })
  .refine((value) => value.password === value.confirmPassword, {
    path: ["confirmPassword"],
    message: "As senhas não conferem. Digite a mesma senha nos dois campos.",
  });

type AcceptFormInput = z.input<typeof acceptFormSchema>;
type AcceptFormValues = z.output<typeof acceptFormSchema>;

async function getErrorMessage(response: Response) {
  const fallback = "Não foi possível definir a senha agora. Tente novamente em instantes.";
  if (response.status >= 500) return fallback;
  try {
    const data = (await response.json()) as ApiErrorBody;
    if (typeof data.error === "string") return data.error;
    return (
      data.error?.message ??
      "Não foi possível definir a senha. Verifique os dados e tente novamente."
    );
  } catch {
    return fallback;
  }
}

export function AcceptInvitationForm({ token }: { token: string }) {
  const form = useForm<AcceptFormInput, unknown, AcceptFormValues>({
    resolver: zodResolver(acceptFormSchema),
    defaultValues: { password: "", confirmPassword: "" },
  });

  const mutation = useMutation({
    mutationFn: async (values: AcceptFormValues) => {
      const response = await fetch("/api/invitations/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password: values.password }),
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      return response.json();
    },
    onSuccess() {
      form.reset();
      void signOut({ callbackUrl: "/login" });
    },
  });

  const submit = form.handleSubmit((values) => {
    if (!mutation.isPending && !mutation.isSuccess) mutation.mutate(values);
  });

  return (
    <form
      onSubmit={submit}
      aria-labelledby="set-password-title"
      className={styles.card}
    >
      <div className={styles.formHead}>
        <span className={styles.formIcon}><KeyRound size={20} aria-hidden="true" /></span>
        <h1 id="set-password-title">Definir senha</h1>
      </div>
      <p className={styles.description}>
        Crie ou redefina sua senha para acessar o sistema.
      </p>

      <label className={styles.field}>
        Senha
        <input
          type="password"
          autoComplete="new-password"
          maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
          aria-invalid={Boolean(form.formState.errors.password)}
          aria-describedby={form.formState.errors.password ? "set-password-error" : undefined}
          {...form.register("password")}
          placeholder="Mínimo de 8 caracteres"
        />
      </label>
      {form.formState.errors.password ? (
        <p id="set-password-error" role="alert" className="text-sm app-text-danger">
          {form.formState.errors.password.message}
        </p>
      ) : null}

      <label className={styles.field}>
        Confirmar senha
        <input
          type="password"
          autoComplete="new-password"
          maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
          aria-invalid={Boolean(form.formState.errors.confirmPassword)}
          aria-describedby={form.formState.errors.confirmPassword ? "confirm-password-error" : undefined}
          {...form.register("confirmPassword")}
          placeholder="Repita a senha"
        />
      </label>
      {form.formState.errors.confirmPassword ? (
        <p id="confirm-password-error" role="alert" className="text-sm app-text-danger">
          {form.formState.errors.confirmPassword.message}
        </p>
      ) : null}

      {mutation.isError ? (
        <p role="alert" className="app-radius-md border app-border-danger app-bg-danger-soft px-3 py-2 text-sm app-text-danger">
          {mutation.error instanceof TypeError
            ? "Falha de conexão. Verifique sua internet e tente salvar novamente."
            : mutation.error.message}
        </p>
      ) : null}

      {mutation.isSuccess ? (
        <p role="status" className="flex items-center gap-2 app-radius-md border app-border-success app-bg-success-soft px-3 py-2 text-sm app-text-success">
          <CheckCircle2 className="size-4" aria-hidden="true" />
          Senha definida.
        </p>
      ) : null}

      <button
        type="submit"
        disabled={mutation.isPending || mutation.isSuccess}
        className={styles.action}
      >
        {mutation.isPending ? "Salvando..." : "Salvar senha"}
      </button>

      <Link
        href="/login"
        className={styles.link}
      >
        Voltar ao login
      </Link>
    </form>
  );
}
