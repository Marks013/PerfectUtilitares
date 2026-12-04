"use client";

import { LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import styles from "./reajuste-salarial.module.css";

export function ReajusteSalarialAccessLogoutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function lockModule() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/reajuste-salarial/access/session", {
        method: "DELETE",
      });
      if (!response.ok) {
        setError("Não foi possível bloquear o módulo. Tente novamente.");
        return;
      }
      router.replace("/reajuste-salarial/acesso");
      router.refresh();
    } catch {
      setError("Falha de conexão. Verifique sua internet antes de tentar bloquear o módulo novamente.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2">
      <button
        aria-label="Bloquear módulo de reajuste salarial"
        className={styles.sessionButton}
        disabled={busy}
        onClick={lockModule}
        type="button"
      >
        <LockKeyhole className="size-4" aria-hidden="true" />
        {busy ? "Bloqueando..." : "Bloquear módulo"}
      </button>
      {error ? <p role="alert" className="max-w-xs rounded-xl border app-border-danger app-bg-danger-soft p-2 text-sm app-text-danger">{error}</p> : null}
    </div>
  );
}
