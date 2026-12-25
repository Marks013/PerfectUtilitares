"use client";

import { useMutation } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import { failureMessages, lockReajuste } from "./reajuste-requests";
import styles from "./reajuste-salarial.module.css";
import { Button } from "@/components/ui/button";

export function ReajusteSalarialAccessLogoutButton() {
  const router = useRouter();
  const lock = useMutation({
    mutationFn: lockReajuste,
    onSuccess: () => {
      router.replace("/reajuste-salarial/acesso");
      router.refresh();
    },
  });
  const busy = lock.isPending;
  const error = lock.isError ? failureMessages(lock.error, "Não foi possível bloquear o módulo. Tente novamente.")[0] : null;

  return (
    <div className="grid gap-2">
      <Button
        variant="plain"
        aria-label="Bloquear módulo de reajuste salarial"
        className={styles.sessionButton}
        disabled={busy}
        onClick={() => {
          if (!busy) lock.mutate();
        }}
        type="button"
      >
        <LockKeyhole className="size-4" aria-hidden="true" />
        {busy ? "Bloqueando..." : "Bloquear módulo"}
      </Button>
      {error ? (
        <p role="alert" className="max-w-xs rounded-xl border app-border-danger app-bg-danger-soft p-2 text-sm app-text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
