"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { downloadBlob } from "../../download-blob";
import { panelClass } from "../controls";
import reportsStyles from "./reports.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { responseMessage } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";

type VacationReportContext = {
  workspace: EscalaWorkspace;
  blockedReason?: string;
  isCurrent: (workspace: EscalaWorkspace) => boolean;
};

export function VacationReportDownload(report: VacationReportContext) {
  const heading = useId();
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const activeReport = useRef<AbortController | null>(null);
  const latestReport = useRef(report);
  latestReport.current = report;

  useEffect(
    () => () => {
      activeReport.current?.abort();
      activeReport.current = null;
    },
    [],
  );

  async function download() {
    if (activeReport.current) return;
    const { workspace } = report;
    const stillCurrent = () => {
      const latest = latestReport.current;
      return (
        latest &&
        !latest.blockedReason &&
        latest.workspace.id === workspace.id &&
        latest.workspace.revision === workspace.revision &&
        latest.isCurrent(workspace)
      );
    };
    const changedMessage = "A revisão mudou. Confira a escala salva antes de baixar o PDF da equipe.";
    if (!stillCurrent()) {
      setFeedback({ text: changedMessage, error: true });
      return;
    }
    const controller = new AbortController();
    activeReport.current = controller;
    setExporting(true);
    setFeedback(null);
    try {
      const params = new URLSearchParams({ id: workspace.id, revision: String(workspace.revision) });
      const response = await fetch(`/api/escalas/vacation-report?${params}`, {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      if (activeReport.current !== controller) return;
      if (!stillCurrent()) throw new Error(changedMessage);
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
        const body = await response.json().catch(() => null);
        throw new Error(
          response.status === 401
            ? "Sua sessão terminou. Entre novamente para baixar o PDF da equipe."
            : response.status >= 500
              ? "Não foi possível preparar o PDF da equipe agora. Tente novamente."
              : responseMessage(body),
        );
      }
      if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("application/pdf")) throw new Error("O servidor não retornou um PDF válido.");
      const blob = await response.blob();
      if (activeReport.current !== controller) return;
      if (!stillCurrent()) throw new Error(changedMessage);
      if (!blob.size) throw new Error("O PDF retornou vazio. Tente novamente.");
      downloadBlob(blob, `ferias-equipe-filial-${workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-")}-r${workspace.revision}.pdf`, 60_000);
      setFeedback({ text: "PDF da equipe preparado para download." });
    } catch (cause) {
      if (activeReport.current === controller)
        setFeedback({
          text:
            cause instanceof Error && cause.name !== "TimeoutError" && cause.name !== "TypeError"
              ? cause.message
              : "Não foi possível baixar o PDF da equipe. Tente novamente.",
          error: true,
        });
    } finally {
      if (activeReport.current === controller) {
        activeReport.current = null;
        setExporting(false);
      }
    }
  }

  const disabled = Boolean(report.blockedReason) || exporting;

  return (
    <section className={`${panelClass} ${layoutStyles.stackSmall}`} aria-labelledby={heading}>
      <div className={reportsStyles.reportRow}>
        <div>
          <h4 id={heading} className={reportsStyles.reportTitle}>
            Possíveis datas para iniciar férias
          </h4>
          <p className={textStyles.muted}>
            Lista datas sugeridas e resume restrições e pendências por colaborador e setor, na revisão salva {report.workspace.revision}. Não avalia a cobertura
            da equipe.
          </p>
        </div>
        <Button
          type="button"
          disabled={disabled}
          onClick={() => {
            if (!disabled) void download();
          }}
        >
          {exporting ? "Preparando PDF da equipe…" : "Baixar PDF da equipe"}
        </Button>
      </div>
      {report.blockedReason && (
        <p role="status" className={textStyles.muted}>
          {report.blockedReason}
        </p>
      )}
      {feedback && (
        <p role={feedback.error ? "alert" : "status"} className={feedback.error ? textStyles.errorText : textStyles.muted}>
          {feedback.text}
        </p>
      )}
    </section>
  );
}
