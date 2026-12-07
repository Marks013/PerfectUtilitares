"use client";

import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { controlClass, Field, panelClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { responseMessage } from "./workspace-model";

type VacationReportContext = {
  workspace: EscalaWorkspace;
  blockedReason?: string;
  isCurrent: (workspace: EscalaWorkspace) => boolean;
};

export function VacationReportDownload(report: VacationReportContext) {
  const heading = useId();
  const durationInput = useRef<HTMLInputElement>(null);
  const [duration, setDuration] = useState("");
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const activeReport = useRef<AbortController | null>(null);
  const latestReport = useRef(report);
  latestReport.current = report;

  useEffect(() => () => { activeReport.current?.abort(); activeReport.current = null; }, []);

  async function download(days: number) {
    if (activeReport.current) return;
    const { workspace } = report;
    const stillCurrent = () => {
      const latest = latestReport.current;
      return latest && !latest.blockedReason && latest.workspace.id === workspace.id
        && latest.workspace.revision === workspace.revision && latest.isCurrent(workspace);
    };
    const changedMessage = "A revisão mudou. Confira a escala salva antes de baixar o PDF da equipe.";
    if (!stillCurrent()) { setFeedback({ text: changedMessage, error: true }); return; }
    const controller = new AbortController();
    activeReport.current = controller;
    setExporting(true);
    setFeedback(null);
    try {
      const params = new URLSearchParams({ id: workspace.id, revision: String(workspace.revision), days: String(days) });
      const response = await fetch(`/api/escalas/vacation-report?${params}`, {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      if (activeReport.current !== controller) return;
      if (!stillCurrent()) throw new Error(changedMessage);
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
        const body = await response.json().catch(() => null);
        throw new Error(response.status === 401 ? "Sua sessão terminou. Entre novamente para baixar o PDF da equipe."
          : response.status >= 500 ? "Não foi possível preparar o PDF da equipe agora. Tente novamente."
            : responseMessage(body));
      }
      if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("application/pdf")) throw new Error("O servidor não retornou um PDF válido.");
      const blob = await response.blob();
      if (activeReport.current !== controller) return;
      if (!stillCurrent()) throw new Error(changedMessage);
      if (!blob.size) throw new Error("O PDF retornou vazio. Tente novamente.");
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `ferias-equipe-filial-${workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-")}-r${workspace.revision}-${days}d.pdf`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setFeedback({ text: "PDF da equipe preparado para download." });
    } catch (cause) {
      if (activeReport.current === controller) setFeedback({
        text: cause instanceof Error && cause.name !== "TimeoutError" && cause.name !== "TypeError"
          ? cause.message : "Não foi possível baixar o PDF da equipe. Tente novamente.",
        error: true,
      });
    } finally {
      if (activeReport.current === controller) { activeReport.current = null; setExporting(false); }
    }
  }

  const disabled = Boolean(report.blockedReason) || exporting;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const days = Number(duration);
    if (!/^\d+$/.test(duration) || !Number.isInteger(days) || days < 1 || days > 365) {
      setError("Informe de 1 a 365 dias corridos.");
      durationInput.current?.focus();
      return;
    }
    void download(days);
  }

  return <section className={`${panelClass} ${styles.stackSmall}`} aria-labelledby={heading}>
    <h3 id={heading} className={styles.sectionTitle}>Possíveis datas para iniciar férias</h3>
    <p className={styles.muted}>O PDF reúne as datas sugeridas por colaborador e setor para o período da revisão salva {report.workspace.revision}.</p>
    <form className={`${styles.stackSmall} w-full sm:max-w-xs`} onSubmit={submit} noValidate>
      <Field label="Dias corridos de férias" hint="De 1 a 365 dias." error={error || undefined}>{(id, a11y) =>
        <input ref={durationInput} id={id} {...a11y} className={controlClass} type="text" inputMode="numeric" required
          value={duration} disabled={disabled} onChange={event => { setDuration(event.target.value); setError(""); setFeedback(null); }} />
      }</Field>
      <div className={styles.inlineActions}>
        <button type="submit" className={primaryClass} disabled={disabled}>{exporting ? "Preparando PDF da equipe…" : "Baixar PDF da equipe"}</button>
      </div>
    </form>
    {report.blockedReason && <p role="status" className={styles.muted}>{report.blockedReason}</p>}
    {feedback && <p role={feedback.error ? "alert" : "status"} className={feedback.error ? styles.errorText : styles.muted}>{feedback.text}</p>}
  </section>;
}
