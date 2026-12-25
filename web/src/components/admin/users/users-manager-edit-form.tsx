"use client";

import { Save } from "lucide-react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { getFormErrorMessages } from "./users-manager-model";
import type { UsersManagerState } from "./use-users-manager";
import styles from "../portal-admin.module.css";
import { dangerNotice } from "@/components/ui/classes";
import { Button } from "@/components/ui/button";
import { LabelField } from "@/components/ui/field";

export function ManagedUserEditForm({ model }: { model: Pick<UsersManagerState, "submitEdit" | "editForm" | "tenantOptions" | "saveMutation"> }) {
  const { submitEdit, editForm, tenantOptions, saveMutation } = model;
  return (
    <form onSubmit={submitEdit} className="space-y-4">
      <LabelField label="Nome">
        <input {...editForm.register("name")} className={styles.control} />
      </LabelField>
      <LabelField label="E-mail">
        <input type="email" {...editForm.register("email")} className={styles.control} />
      </LabelField>
      <LabelField label="Empresa">
        <select {...editForm.register("tenantId")} disabled={!tenantOptions.length} className={styles.control}>
          {tenantOptions.map(tenant => (
            <option key={tenant.value} value={tenant.value}>
              {tenant.label}
            </option>
          ))}
        </select>
      </LabelField>
      <div className="grid gap-3 sm:grid-cols-2">
        <LabelField label="Perfil">
          <select {...editForm.register("role")} className={styles.control}>
            <option value="OPERATOR">Operador</option>
            <option value="ADMIN">Administrador</option>
          </select>
        </LabelField>
        <LabelField label="Status">
          <select {...editForm.register("status")} className={styles.control}>
            <option value="ACTIVE">Ativo</option>
            <option value="BLOCKED">Bloqueado temporariamente</option>
            <option value="BANNED">Banido</option>
          </select>
        </LabelField>
      </div>
      <p className="app-radius-md border app-border app-bg-surface p-3 text-xs app-text-muted">
        Para recuperar a senha, use a recuperação de acesso na tela de login.
      </p>
      <p className="text-xs app-text-muted">Bloquear suspende o acesso temporariamente. Banir impede novos acessos até que um administrador altere o status.</p>
      {getFormErrorMessages(editForm.formState.errors).length ? (
        <div role="alert" className={dangerNotice}>
          <p className="font-medium">Revise o cadastro do usuário:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {getFormErrorMessages(editForm.formState.errors).map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {saveMutation.isError ? (
        <p role="alert" className={dangerNotice}>
          {clientErrorMessage(saveMutation.error)}
        </p>
      ) : null}
      {saveMutation.isSuccess ? (
        <p role="status" className="app-radius-md border app-border-success app-bg-success-soft p-3 text-sm app-text-success">
          Usuário atualizado.
        </p>
      ) : null}
      <Button type="submit" disabled={saveMutation.isPending} variant="action" className="w-full">
        <Save className="size-4" aria-hidden="true" />
        {saveMutation.isPending ? "Salvando..." : "Salvar alterações"}
      </Button>
    </form>
  );
}
