import type { UnimedEmailFeedbackError } from "@/lib/unimed/email-feedback";
import styles from "./unimed.module.css";

type UnimedEmailFeedbackProps = {
  sent: boolean;
  error: UnimedEmailFeedbackError | null;
};

export function UnimedEmailFeedback({
  sent,
  error,
}: UnimedEmailFeedbackProps) {
  if (error) {
    return (
      <div className="space-y-2">
        <p className={sent ? styles.warning : styles.error} role={sent ? "status" : "alert"}>
          {error.message}
        </p>
        {error.diagnostic ? (
          <details className="rounded-xl border app-border p-3 text-sm app-text">
            <summary className="cursor-pointer font-semibold">Diagnóstico administrativo</summary>
            <p className="mt-2">{error.diagnostic.stage} · <code>{error.diagnostic.code}</code></p>
            <p className="mt-1">{error.diagnostic.instruction}</p>
          </details>
        ) : null}
      </div>
    );
  }
  if (!sent) return null;

  return (
    <p
      className="mt-3 rounded-xl border border-[color:var(--app-success-border)] bg-[color:var(--app-success-soft)] px-3 py-2.5 text-center text-sm font-bold text-[color:var(--app-fg)]"
      role="status"
      aria-live="polite"
    >
      E-mail enviado com sucesso. A solicitação de coparticipação foi registrada.
    </p>
  );
}
