"use client";

import { useMutation } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import styles from "./unimed.module.css";
import { Button } from "@/components/ui/button";

export function UnimedAccessLogoutButton() {
  const router = useRouter();
  const lock = useMutation({
    mutationFn: async () => {
      const response = await fetch("/api/unimed/access/session", { method: "DELETE" });
      if (!response.ok) throw new Error();
    },
    onSuccess: () => {
      router.replace("/unimed/acesso");
      router.refresh();
    },
  });
  const busy = lock.isPending;
  const error = lock.isError;

  return (
    <>
      <Button
        variant="plain"
        aria-label="Bloquear módulo Unimed"
        className={styles.logout}
        disabled={busy}
        onClick={() => {
          if (!busy) lock.mutate();
        }}
        type="button"
      >
        <LockKeyhole className="size-4" aria-hidden="true" />
        <span>{busy ? "Bloqueando…" : "Bloquear módulo"}</span>
      </Button>
      {error ? (
        <p role="alert" className={styles.sessionError}>
          Não foi possível bloquear o módulo Unimed. Tente novamente.
        </p>
      ) : null}
    </>
  );
}
