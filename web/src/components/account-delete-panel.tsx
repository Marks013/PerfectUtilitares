"use client";

import { readResponseErrorMessage } from "@/lib/api/response-error-message";
import { useMutation } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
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
import styles from "./account.module.css";
import { dangerNotice } from "@/components/ui/classes";
import { Button } from "@/components/ui/button";

async function getErrorMessage(response: Response) {
  const fallback = "Não foi possível excluir sua conta agora. Tente novamente em instantes.";
  if (response.status >= 500) return fallback;
  return readResponseErrorMessage(response, fallback);
}

export function AccountDeletePanel({ email }: { email: string }) {
  const mutation = useMutation({
    mutationFn: async () => {
      const response = await fetch("/api/account", { method: "DELETE" });
      if (!response.ok) {
        throw new Error(await getErrorMessage(response));
      }
    },
    onSuccess() {
      window.location.href = "/login";
    },
  });

  return (
    <section className={styles.panel} aria-labelledby="delete-account-title">
      <div className={styles.danger}>
        <div>
          <h2 id="delete-account-title" className="text-base font-semibold app-text-danger">
            Excluir conta
          </h2>
          <p className="mt-1 text-sm app-text-muted">Esta ação remove seu usuário e encerra o acesso ao sistema.</p>
        </div>

        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant="plain"
              type="button"
              disabled={mutation.isPending}
              className="inline-flex min-h-11 items-center gap-2 app-radius-md border app-border-danger app-bg-danger-soft px-4 py-2 text-sm font-semibold app-text-danger app-hover-surface disabled:opacity-60"
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {mutation.isPending ? "Excluindo..." : "Excluir minha conta"}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Excluir sua conta?</AlertDialogTitle>
              <AlertDialogDescription>Esta ação remove definitivamente a conta {email} e encerra seu acesso.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="app-radius-md border app-border px-4 py-2 text-sm font-medium app-text app-hover-surface">
                Cancelar
              </AlertDialogCancel>
              <AlertDialogAction onClick={() => mutation.mutate()} className="app-radius-md app-bg-danger px-4 py-2 text-sm font-medium">
                Excluir conta
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {mutation.isError ? (
        <p role="alert" className={`mt-4 ${dangerNotice}`}>
          {mutation.error instanceof TypeError ? "Falha de conexão. Verifique sua internet antes de tentar excluir a conta novamente." : mutation.error.message}
        </p>
      ) : null}
    </section>
  );
}
