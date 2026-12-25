"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { KeyRound, Save, UserRound } from "lucide-react";
import { signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { readResponseErrorMessage } from "@/lib/api/response-error-message";
import { BCRYPT_PASSWORD_MAX_LENGTH, fitsBcryptPassword } from "@/lib/auth/password";
import styles from "./account.module.css";
import { dangerNotice } from "@/components/ui/classes";
import { Button } from "@/components/ui/button";

const profileSchema = z.object({
  name: z.string().trim().min(1, "Informe seu nome.").min(2, "O nome deve ter pelo menos 2 caracteres.").max(80, "O nome deve ter no máximo 80 caracteres."),
});

const passwordSchema = z
  .object({
    currentPassword: z.string().min(1, "Digite a senha atual"),
    newPassword: z
      .string()
      .min(1, "Digite a nova senha.")
      .min(8, "A nova senha deve ter pelo menos 8 caracteres.")
      .max(BCRYPT_PASSWORD_MAX_LENGTH, "A senha deve ter no máximo 72 caracteres")
      .refine(fitsBcryptPassword, "A nova senha deve ter no máximo 72 bytes em UTF-8; acentos e emojis ocupam mais de um byte."),
    confirmPassword: z.string().min(1, "Confirme a nova senha."),
  })
  .refine(value => value.newPassword === value.confirmPassword, {
    path: ["confirmPassword"],
    error: "As senhas não conferem. Digite a mesma senha nos dois campos.",
  });

type ProfileValues = z.infer<typeof profileSchema>;
type PasswordValues = z.infer<typeof passwordSchema>;

async function getErrorMessage(response: Response) {
  if (response.status >= 500) return "Não foi possível atualizar sua conta agora. Tente novamente em instantes.";
  return readResponseErrorMessage(response, "Não foi possível atualizar sua conta. Revise os dados e tente novamente.");
}

export function AccountProfilePanel({ name, email, role }: { name: string; email: string; role: "ADMIN" | "OPERATOR" }) {
  const router = useRouter();
  const profileForm = useForm<ProfileValues>({
    resolver: zodResolver(profileSchema),
    defaultValues: { name },
  });
  const passwordForm = useForm<PasswordValues>({
    resolver: zodResolver(passwordSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  const profileMutation = useMutation({
    mutationFn: async (values: ProfileValues) => {
      const response = await fetch("/api/account", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: values.name }),
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }

      return response.json() as Promise<{ name: string }>;
    },
    onSuccess(data) {
      profileForm.reset({ name: data.name });
      router.refresh();
    },
  });

  const passwordMutation = useMutation({
    mutationFn: async (values: PasswordValues) => {
      const response = await fetch("/api/account", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: values.currentPassword,
          newPassword: values.newPassword,
        }),
      });

      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }
    },
    onSuccess() {
      passwordForm.reset();
      // A troca de senha encerra a sessão no servidor; sem isto, a próxima ação falharia sem explicação.
      void signOut({ redirectTo: "/login" });
    },
  });

  return (
    <div className={styles.panels}>
      <form onSubmit={profileForm.handleSubmit(values => profileMutation.mutate(values))} aria-labelledby="account-profile-title" className={styles.panel}>
        <div className={styles.panelHead}>
          <span className={styles.icon}>
            <UserRound className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 id="account-profile-title" className="text-base font-semibold app-text">
              Perfil
            </h2>
            <p className="mt-1 text-sm app-text-muted">{email}</p>
            <p className="mt-1 text-xs font-medium uppercase app-text-muted">{role === "ADMIN" ? "Administrador" : "Operador"}</p>
          </div>
        </div>

        <label className={styles.field}>
          Nome do usuário
          <input
            {...profileForm.register("name")}
            autoComplete="name"
            aria-invalid={Boolean(profileForm.formState.errors.name)}
            aria-describedby={profileForm.formState.errors.name ? "account-name-error" : undefined}
          />
        </label>
        {profileForm.formState.errors.name ? (
          <p id="account-name-error" role="alert" className="mt-1 text-sm app-text-danger">
            {profileForm.formState.errors.name.message}
          </p>
        ) : null}
        {profileMutation.isError ? (
          <p role="alert" className={`mt-4 ${dangerNotice}`}>
            {profileMutation.error instanceof TypeError
              ? "Falha de conexão. Verifique sua internet e tente salvar o nome novamente."
              : profileMutation.error.message}
          </p>
        ) : null}
        {profileMutation.isSuccess ? (
          <p role="status" className="mt-4 app-radius-md border app-border-success app-bg-success-soft p-3 text-sm app-text-success">
            Nome atualizado.
          </p>
        ) : null}

        <Button variant="plain" type="submit" disabled={profileMutation.isPending} className={styles.action}>
          <Save className="size-4" aria-hidden="true" />
          {profileMutation.isPending ? "Salvando..." : "Salvar nome"}
        </Button>
      </form>

      <form onSubmit={passwordForm.handleSubmit(values => passwordMutation.mutate(values))} aria-labelledby="account-password-title" className={styles.panel}>
        <div className={styles.panelHead}>
          <span className={styles.icon}>
            <KeyRound className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 id="account-password-title" className="text-base font-semibold app-text">
              Senha
            </h2>
            <p className="mt-1 text-sm app-text-muted">Confirme sua senha atual antes de trocar.</p>
          </div>
        </div>

        <label className={styles.field}>
          Senha atual
          <input
            type="password"
            autoComplete="current-password"
            maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
            {...passwordForm.register("currentPassword")}
            aria-invalid={Boolean(passwordForm.formState.errors.currentPassword)}
            aria-describedby={passwordForm.formState.errors.currentPassword ? "account-current-password-error" : undefined}
          />
        </label>
        {passwordForm.formState.errors.currentPassword ? (
          <p id="account-current-password-error" role="alert" className="mt-1 text-xs app-text-danger">
            {passwordForm.formState.errors.currentPassword.message}
          </p>
        ) : null}

        <label className={styles.field}>
          Nova senha
          <input
            type="password"
            autoComplete="new-password"
            maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
            {...passwordForm.register("newPassword")}
            aria-invalid={Boolean(passwordForm.formState.errors.newPassword)}
            aria-describedby={passwordForm.formState.errors.newPassword ? "account-new-password-error" : undefined}
          />
        </label>
        {passwordForm.formState.errors.newPassword ? (
          <p id="account-new-password-error" role="alert" className="mt-1 text-xs app-text-danger">
            {passwordForm.formState.errors.newPassword.message}
          </p>
        ) : null}

        <label className={styles.field}>
          Confirmar nova senha
          <input
            type="password"
            autoComplete="new-password"
            maxLength={BCRYPT_PASSWORD_MAX_LENGTH}
            {...passwordForm.register("confirmPassword")}
            aria-invalid={Boolean(passwordForm.formState.errors.confirmPassword)}
            aria-describedby={passwordForm.formState.errors.confirmPassword ? "account-confirm-password-error" : undefined}
          />
        </label>
        {passwordForm.formState.errors.confirmPassword ? (
          <p id="account-confirm-password-error" role="alert" className="mt-1 text-xs app-text-danger">
            {passwordForm.formState.errors.confirmPassword.message}
          </p>
        ) : null}

        {passwordMutation.isError ? (
          <p role="alert" className={`mt-4 ${dangerNotice}`}>
            {passwordMutation.error instanceof TypeError
              ? "Falha de conexão. Verifique sua internet e tente trocar a senha novamente."
              : passwordMutation.error.message}
          </p>
        ) : null}
        {passwordMutation.isSuccess ? (
          <p role="status" className="mt-4 app-radius-md border app-border-success app-bg-success-soft p-3 text-sm app-text-success">
            Senha atualizada. Entre de novo com a nova senha.
          </p>
        ) : null}

        <Button variant="plain" type="submit" disabled={passwordMutation.isPending} className={styles.action}>
          <KeyRound className="size-4" aria-hidden="true" />
          {passwordMutation.isPending ? "Atualizando..." : "Trocar senha"}
        </Button>
      </form>
    </div>
  );
}
