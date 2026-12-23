"use client";

import { UserRound, Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  userStatusClass,
  userStatusLabel,
  type UsersManagerProps,
} from "./users-manager-model";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import type { UsersManagerState } from "./use-users-manager";
import styles from "./portal-admin.module.css";
import { secondaryButtonClass } from "@/components/ui/classes";

export function ManagedUsersList({
  model,
  page,
}: {
  model: Pick<
    UsersManagerState,
    "users" | "currentUserId" | "editUser" | "deleteMutation"
  >;
  page: UsersManagerProps["userPage"];
}) {
  const { users, currentUserId, editUser, deleteMutation } = model;
  function pageUrl(key: "after" | "before", cursor: string) {
    const params = new URLSearchParams({ [key]: cursor });
    if (page.q) params.set("q", page.q);
    return `/admin/usuarios?${params}#lista-usuarios`;
  }
  return (
    <section className={styles.panel} aria-labelledby="lista-usuarios">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b app-border px-4 py-3">
        <div>
          <h2 id="lista-usuarios" tabIndex={-1} className="text-base font-semibold app-text">Contas cadastradas</h2>
          <p className="mt-1 text-sm app-text-muted">
            Edite cadastro, empresa e status. Senha fica com o usuário.
          </p>
        </div>
        <span className="rounded-full app-bg-surface px-3 py-1 text-xs font-medium app-text-muted">
          {users.length} nesta página
        </span>
      </div>
      <form action="/admin/usuarios#lista-usuarios" className="flex flex-wrap items-end gap-2 border-b app-border px-4 py-3">
        <label className="flex min-w-0 flex-1 basis-48 flex-col gap-1 text-sm app-text">
          Buscar por nome ou e-mail
          <input
            type="search"
            name="q"
            defaultValue={page.q}
            maxLength={120}
            className="min-h-11 w-full app-radius-md border app-border app-bg-surface px-3"
          />
        </label>
        <button type="submit" className={secondaryButtonClass}>
          Buscar
        </button>
        {page.q ? (
          <Link href="/admin/usuarios#lista-usuarios" className="inline-flex min-h-11 items-center px-3 text-sm app-text">
            Limpar busca
          </Link>
        ) : null}
      </form>
      {page.invalidPage ? (
        <p className="px-4 py-3 text-sm app-text-muted">
          Página indisponível. Faça uma nova busca ou <Link href="/admin/usuarios#lista-usuarios" className="underline">volte ao início da lista</Link>.
        </p>
      ) : users.length === 0 ? (
        <p className="px-4 py-3 text-sm app-text-muted">Nenhum usuário encontrado.</p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead className="app-bg-surface app-text-muted">
            <tr>
              <th className="px-4 py-3">Usuário</th>
              <th className="px-4 py-3">Empresa</th>
              <th className="px-4 py-3">Perfil</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3 text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} className="border-t app-border">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <UserRound
                      className="size-4 app-text-muted"
                      aria-hidden="true"
                    />
                    <div>
                      <div className="font-medium app-text">{user.name}</div>
                      <div className="text-xs app-text-muted">{user.email}</div>
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3">
                  {user.tenant?.name ?? "Sem empresa"}
                </td>
                <td className="px-4 py-3">
                  {user.role === "ADMIN" ? "Administrador" : "Operador"}
                </td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${userStatusClass(user.status)}`}
                  >
                    {userStatusLabel(user.status)}
                    {user.id === currentUserId ? " · atual" : ""}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => editUser(user)}
                      className="inline-flex items-center gap-1 app-radius-md border app-border px-3 py-2 text-sm font-medium app-text app-hover-surface"
                    >
                      <Pencil className="size-4" aria-hidden="true" />
                      Editar
                    </button>
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <button
                          type="button"
                          disabled={deleteMutation.isPending}
                          className="inline-flex items-center gap-1 app-radius-md border app-border-danger px-3 py-2 text-sm font-medium app-text-danger app-hover-danger disabled:opacity-60"
                        >
                          <Trash2 className="size-4" aria-hidden="true" />
                          Excluir
                        </button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Excluir usuário?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Esta ação remove definitivamente {user.email} e seus
                            acessos ao sistema.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel className="app-radius-md border app-border px-4 py-2 text-sm font-medium app-text app-hover-surface">
                            Cancelar
                          </AlertDialogCancel>
                          <AlertDialogAction
                            onClick={() => deleteMutation.mutate(user)}
                            className="app-radius-md app-bg-danger px-4 py-2 text-sm font-medium"
                          >
                            Excluir
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {page.previousCursor || page.nextCursor ? (
        <nav aria-label="Páginas de usuários" className="flex flex-wrap gap-2 border-t app-border px-4 py-3">
          {page.previousCursor ? (
            <Link href={pageUrl("before", page.previousCursor)} className="inline-flex min-h-11 items-center app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
              Página anterior
            </Link>
          ) : null}
          {page.nextCursor ? (
            <Link href={pageUrl("after", page.nextCursor)} className="inline-flex min-h-11 items-center app-radius-md border app-border px-3 text-sm app-text app-hover-surface">
              Próxima página
            </Link>
          ) : null}
        </nav>
      ) : null}
      {deleteMutation.isError ? (
        <p role="alert" className="border-t app-border-danger app-bg-danger-soft px-4 py-3 text-sm app-text-danger">
          {clientErrorMessage(deleteMutation.error)}
        </p>
      ) : null}
    </section>
  );
}
