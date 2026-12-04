"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, Mail } from "lucide-react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { z } from "zod";
import styles from "./portal-auth.module.css";

const schema = z.object({
  email: z
    .string()
    .trim()
    .min(1, "Informe o e-mail cadastrado.")
    .check(z.email("Informe um e-mail válido, como nome@empresa.com.")),
});

type FormInput = z.input<typeof schema>;
type FormValues = z.output<typeof schema>;

export function ForgotPasswordForm() {
  const form = useForm<FormInput, unknown, FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { email: "" },
  });
  const mutation = useMutation({
    mutationFn: async (values: FormValues) => {
      const response = await fetch("/api/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      if (!response.ok) {
        throw new Error(
          response.status === 429
            ? "Muitas tentativas. Aguarde alguns minutos e tente novamente."
            : response.status === 503
              ? "A recuperação por e-mail está indisponível. Solicite ajuda ao administrador."
              : "Não foi possível enviar o pedido. Tente novamente em instantes.",
        );
      }
    },
  });

  return (
    <form
      aria-labelledby="recovery-title"
      noValidate
      onSubmit={form.handleSubmit((values) => {
        if (!mutation.isPending) mutation.mutate(values);
      })}
      className={styles.card}
    >
      <div className={styles.formHead}>
        <span className={styles.formIcon}><Mail size={20} aria-hidden="true" /></span>
        <h1 id="recovery-title">
          Recuperar senha
        </h1>
      </div>
      <p className={styles.description}>
        Solicite instruções para definir uma nova senha.
      </p>

      <label className={styles.field}>
        E-mail
        <input
          type="email"
          autoComplete="username"
          maxLength={254}
          required
          aria-invalid={Boolean(form.formState.errors.email)}
          aria-describedby={form.formState.errors.email ? "recovery-email-error" : undefined}
          {...form.register("email")}
          placeholder="nome@empresa.com"
        />
      </label>
      {form.formState.errors.email ? (
        <p id="recovery-email-error" role="alert" className="mt-1 text-xs app-text-danger">
          {form.formState.errors.email.message}
        </p>
      ) : null}

      {mutation.isError ? (
        <p
          role="alert"
          className="mt-4 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger"
        >
          {mutation.error instanceof TypeError
            ? "Não foi possível conectar. Verifique sua conexão e tente novamente."
            : mutation.error.message}
        </p>
      ) : null}

      {mutation.isSuccess ? (
        <p
          role="status"
          className="mt-4 flex items-center gap-2 app-radius-md border app-border-success app-bg-success-soft p-3 text-sm app-text-success"
        >
          <CheckCircle2 className="size-4" aria-hidden="true" />
          Pedido recebido. Se o e-mail estiver cadastrado e ativo, você receberá as instruções para redefinir a senha.
        </p>
      ) : null}

      <button
        type="submit"
        disabled={mutation.isPending}
        className={styles.action}
      >
        {mutation.isPending ? "Enviando..." : "Enviar link"}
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
