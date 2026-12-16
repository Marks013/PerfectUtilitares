"use client";

import { LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import styles from "./unimed.module.css";

export function UnimedAccessLogoutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function lockModule() {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/unimed/access/session", { method: "DELETE" });
      if (!response.ok) {
        setError(true);
        return;
      }
      router.replace("/unimed/acesso");
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        aria-label="Bloquear módulo Unimed"
        className={styles.logout}
        disabled={busy}
        onClick={lockModule}
        type="button"
      >
        <LockKeyhole className="size-4" aria-hidden="true" />
        <span>{busy ? "Bloqueando…" : "Bloquear módulo"}</span>
      </button>
      {error ? <p role="alert" className={styles.sessionError}>Não foi possível bloquear o módulo Unimed. Tente novamente.</p> : null}
    </>
  );
}
