"use client";

import { useEffect, useId, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { downloadBlob } from "@/components/shared/download-blob";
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
  const activeReport = useRef<AbortController | null>(null);
  const latestReport = useRef(report);
  latestReport.current = report;

  // O pedido só é cancelado se o painel sair da tela; o sinal é o que impede entregar o arquivo depois disso.
  useEffect(() => () => activeReport.current?.abort(), []);

  async function deliver({ workspace, signal }: { workspace: EscalaWorkspace; signal: AbortSignal }) {
    const assertCurrent = () => {
      signal.throwIfAborted();
      const latest = latestReport.current;
      if (latest.blockedReason || latest.workspace.id !== workspace.id || latest.workspace.revision !== workspace.revision || !latest.isCurrent(workspace))
        throw new Error("A revisão mudou. Confira a escala salva antes de baixar o PDF da equipe.");
    };
    assertCurrent();
    const params = new URLSearchParams({ id: workspace.id, revision: String(workspace.revision) });
    const response = await fetch(`/api/escalas/vacation-report?${params}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    assertCurrent();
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
    assertCurrent();
    if (!blob.size) throw new Error("O PDF retornou vazio. Tente novamente.");
    downloadBlob(blob, `ferias-equipe-filial-${workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-")}-r${workspace.revision}.pdf`, 60_000);
  }

  const download = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async (variables: Parameters<typeof deliver>[0]) => {
      try {
        await deliver(variables);
      } finally {
        activeReport.current = null;
      }
    },
  });
  const exporting = download.isPending;
  const failure = download.error;
  const feedback = failure
    ? {
        text: failure.name !== "TimeoutError" && failure.name !== "TypeError" ? failure.message : "Não foi possível baixar o PDF da equipe. Tente novamente.",
        error: true,
      }
    : download.isSuccess
      ? { text: "PDF da equipe preparado para download.", error: false }
      : null;

  function start() {
    if (activeReport.current) return;
    const controller = new AbortController();
    activeReport.current = controller;
    download.mutate({ workspace: report.workspace, signal: controller.signal });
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
            if (!disabled) start();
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
