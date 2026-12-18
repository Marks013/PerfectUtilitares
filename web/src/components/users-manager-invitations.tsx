"use client";

import { MailPlus, CheckCircle2, Copy } from "lucide-react";
import { getFormErrorMessages, formatDate } from "./users-manager-model";
import type { UsersManagerState } from "./use-users-manager";
import styles from "./portal-admin.module.css";

export function UserInvitationForm({
  model,
}: {
  model: Pick<
    UsersManagerState,
    | "submitInvitation"
    | "invitationForm"
    | "tenantOptions"
    | "inviteMutation"
    | "inviteSent"
    | "copyInviteLink"
    | "copiedInvite"
    | "copyInviteError"
  >;
}) {
  const {
    submitInvitation,
    invitationForm,
    tenantOptions,
    inviteMutation,
    inviteSent,
    copyInviteLink,
    copiedInvite,
    copyInviteError,
  } = model;
  return (
    <section className={`${styles.panel} p-5`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold app-text">Convidar usuário</h2>
          <p className="mt-1 max-w-2xl text-sm app-text-muted">
            O administrador define perfil e módulos. A senha é criada pelo
            próprio usuário no link de convite. Para uma conta já cadastrada,
            use a recuperação de senha na tela de login.
          </p>
        </div>
        <MailPlus className="size-5 app-text-muted" aria-hidden="true" />
      </div>

      <form
        onSubmit={submitInvitation}
        className="mt-5 grid gap-3 lg:grid-cols-6"
      >
        <label className="block text-sm font-medium app-text lg:col-span-2">
          Nome
          <input
            {...invitationForm.register("name")}
            className={styles.control}
          />
        </label>
        <label className="block text-sm font-medium app-text lg:col-span-2">
          E-mail
          <input
            type="email"
            {...invitationForm.register("email")}
            className={styles.control}
          />
        </label>
        <label className="block text-sm font-medium app-text">
          Empresa
          <select
            {...invitationForm.register("tenantId")}
            disabled={!tenantOptions.length}
            className={styles.control}
          >
            {tenantOptions.map((tenant) => (
              <option key={tenant.value} value={tenant.value}>
                {tenant.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium app-text">
          Perfil
          <select
            {...invitationForm.register("role")}
            className={styles.control}
          >
            <option value="OPERATOR">Operador</option>
            <option value="ADMIN">Administrador</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={inviteMutation.isPending || !tenantOptions.length}
          className="inline-flex items-center justify-center gap-2 app-radius-md app-action-fill px-4 py-2 text-sm font-medium text-white app-hover-action disabled:opacity-60"
        >
          <MailPlus className="size-4" aria-hidden="true" />
          {inviteMutation.isPending ? "Gerando..." : "Gerar convite"}
        </button>
      </form>
      {getFormErrorMessages(invitationForm.formState.errors).length ? (
        <div role="alert" className="mt-3 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
          <p className="font-medium">Revise os dados do convite:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {getFormErrorMessages(invitationForm.formState.errors).map(
              (message) => (
                <li key={message}>{message}</li>
              ),
            )}
          </ul>
        </div>
      ) : null}

      {inviteSent ? (
        <div className="mt-4 app-radius-md border app-border-success app-bg-success-soft p-3 text-sm app-text-success">
          <div className="flex items-start gap-2">
            <CheckCircle2
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                Convite criado para {inviteSent.email}.
              </p>
              {inviteSent.deliveryStatus === "PENDING" || inviteSent.deliveryStatus === "REJECTED" ? (
                <p className="mt-1">
                  {inviteSent.deliveryStatus === "REJECTED" ? "O envio por e-mail foi recusado." : "O envio por e-mail ainda não foi confirmado."}
                  {" "}O convite continua válido. Copie o link ou envie o mesmo formulário novamente para repetir o envio com segurança.
                </p>
              ) : null}
              {inviteSent.deliveryStatus === "MANUAL_REVIEW" ? (
                <p className="mt-1">O envio não pode ser repetido automaticamente. Confira a entrega anterior{inviteSent.inviteUrl ? " ou copie o link abaixo" : ""}.</p>
              ) : null}
              {inviteSent.inviteUrl ? (
                <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <input
                    aria-label="Link do convite"
                    readOnly
                    value={inviteSent.inviteUrl}
                    onFocus={(event) => event.currentTarget.select()}
                    className="min-w-0 app-radius-md border app-border-success app-bg-card px-3 py-2 text-xs app-text app-shadow"
                  />
                  <button
                    type="button"
                    onClick={copyInviteLink}
                    className="inline-flex min-h-11 items-center justify-center gap-1 app-radius-md app-action-fill px-3 py-2 text-sm font-semibold"
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    {copiedInvite ? "Copiado" : "Copiar link"}
                  </button>
                  {copyInviteError ? (
                    <p className="app-radius-md border border-[color:var(--app-warning-border)] bg-[color:var(--app-warning-soft)] px-3 py-2 text-xs text-[color:var(--app-warning-text)] sm:col-span-2">
                      {copyInviteError}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {inviteMutation.isError ? (
        <p role="alert" className="mt-3 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
          {inviteMutation.error.message}
        </p>
      ) : null}
    </section>
  );
}

export function UserInvitationHistory({
  model,
}: {
  model: Pick<UsersManagerState, "invitations">;
}) {
  const { invitations } = model;
  return (
    <section className={`${styles.panel} p-5`}>
      <div className="flex items-center gap-2">
        <MailPlus className="size-4 app-text-muted" aria-hidden="true" />
        <h2 className="text-base font-semibold app-text">Convites recentes</h2>
      </div>
      <div className="mt-4 overflow-hidden app-radius-md border app-border">
        <table className="w-full text-left text-sm">
          <thead className="app-bg-surface app-text-muted">
            <tr>
              <th className="px-3 py-2">E-mail</th>
              <th className="px-3 py-2">Empresa</th>
              <th className="px-3 py-2">Criado</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {invitations.map((invitation) => (
              <tr key={invitation.id} className="border-t app-border">
                <td className="px-3 py-2">
                  <div className="font-medium app-text">{invitation.name}</div>
                  <div className="text-xs app-text-muted">
                    {invitation.email}
                  </div>
                </td>
                <td className="px-3 py-2">{invitation.tenant.name}</td>
                <td className="px-3 py-2">
                  {formatDate(invitation.createdAt)}
                </td>
                <td className="px-3 py-2">
                  {invitation.acceptedAt ? "Aceito" : new Date(invitation.expiresAt).getTime() <= Date.now() ? "Vencido" : "Pendente"}
                </td>
              </tr>
            ))}
            {invitations.length === 0 ? (
              <tr>
                <td className="px-3 py-6 app-text-muted" colSpan={4}>
                  Nenhum convite enviado ainda.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
