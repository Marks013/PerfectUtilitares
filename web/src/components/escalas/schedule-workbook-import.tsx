"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { ScheduleWorkbookCommand, ScheduleWorkbookPreview } from "@/lib/escalas/schedule-workbook-contracts";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, panelClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { displayDate } from "./workspace-model";

type Props = {
  workspace: Pick<EscalaWorkspace, "id" | "revision">;
  disabled: boolean;
  onApplied: () => void;
};

export function ScheduleWorkbookImport({ workspace, disabled, onApplied }: Props) {
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<ScheduleWorkbookPreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(false);
  useEffect(() => () => request.current?.abort(), []);

  async function run(action: "PREVIEW" | "APPLY") {
    if (disabled || busy || request.current || !file || action === "APPLY" && (!preview || preview.newShifts.length && !confirmed)) return;
    const target = { workspaceId: workspace.id, expectedRevision: workspace.revision };
    const command: ScheduleWorkbookCommand = action === "APPLY" && preview
      ? { ...target, action, previewId: preview.previewId, confirmNewShifts: confirmed }
      : { ...target, action: "PREVIEW" };
    const controller = new AbortController();
    request.current = controller;
    setError(""); setBusy(true);
    if (action === "PREVIEW") { setPreview(undefined); setConfirmed(false); }
    try {
      const data = new FormData();
      data.set("purpose", "SCHEDULE_XLSX");
      data.set("command", JSON.stringify(command));
      data.set("file", file);
      const response = await fetch("/api/escalas/import", { method: "POST", body: data, signal: controller.signal });
      if (controller.signal.aborted) return;
      const result = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
      if (!response.ok) {
        if (response.status === 409) { setPreview(undefined); setConfirmed(false); }
        throw new Error(typeof result?.error?.message === "string" ? result.error.message : "Não foi possível ler a planilha. Confira o arquivo e tente novamente.");
      }
      if (action === "PREVIEW") {
        if (!result?.preview?.previewId || !Array.isArray(result.preview.newShifts) || !Array.isArray(result.preview.fixed)
          || !Array.isArray(result.preview.dateRanges) || !result.preview.dateRanges.length) throw new Error("Não foi possível conferir as mudanças.");
        setPreview(result.preview);
      } else if (result?.workspace?.id === workspace.id && result.workspace.revision === workspace.revision + 1) {
        setCompleted(true); setPreview(undefined); onApplied();
      } else throw new Error("Não foi possível confirmar o resultado. Reabra a escala antes de tentar outra vez.");
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "A importação não foi concluída.");
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>Importar escala do Excel</summary>
    <p className={styles.muted} id={id + "-help"}>Use o XLSX de folgas baixado em Escalas. Só os dias visíveis na planilha entram na importação. Os horários vêm da coluna “Horário proposto”, não dos códigos no calendário.</p>
    <label htmlFor={id + "-file"}>1. Escolha a planilha</label>
    <input id={id + "-file"} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      aria-describedby={id + "-help"} disabled={disabled || busy} onChange={event => {
        const next = event.target.files?.[0];
        setPreview(undefined); setConfirmed(false); setCompleted(false);
        if (next && (!next.name.toLowerCase().endsWith(".xlsx") || next.size > 512 * 1024)) {
          setFile(undefined); setError("Escolha um arquivo XLSX de até 512 KB.");
        } else { setFile(next); setError(""); }
      }} />
    <div className={styles.actions}>
      <button type="button" className={buttonClass} disabled={disabled || busy || !file || completed} onClick={() => void run("PREVIEW")}>2. Conferir mudanças</button>
    </div>
    {disabled && <p className={styles.muted}>Salve ou descarte as mudanças abertas antes de importar.</p>}
    {busy && <p role="status">Conferindo a planilha…</p>}
    {error && <p role="alert">{error}</p>}
    {completed && <p role="status">Planilha aplicada ao rascunho.</p>}
    {preview && <div aria-live="polite">
      <p><strong>Dias da importação:</strong> {preview.dateRanges.map(({ from, to }) => from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`).join("; ")}. Os outros dias ficam como estão no rascunho.</p>
      <p>{preview.people} na equipe da planilha · {preview.restChanges} mudanças de folga · {preview.clockChanges} dias com horário alterado.</p>
      {preview.preserved > 0 && <p>{preview.preserved} datas protegidas foram mantidas.</p>}
      {preview.fixed.length > 0 && <details>
        <summary>Folgas fixas identificadas ({preview.fixed.length})</summary>
        <p>Você pode mudar essas folgas mais tarde no cadastro da pessoa.</p>
        <ul>{preview.fixed.map(item => <li key={item.registration}>Matrícula {item.registration}: {item.days.length ? item.days.join(" e ") : "folgas em rodízio"}</li>)}</ul>
      </details>}
      {preview.newShifts.length > 0 && <div>
        <p>Horários ainda não cadastrados:</p>
        <ul>{preview.newShifts.map(marks => <li key={marks.join(" ")}>{marks[0]}–{marks[1]}{marks[2] !== "00:00" && ` / ${marks[2]}–${marks[3]}`}</li>)}</ul>
        <label className={styles.check}><input type="checkbox" checked={confirmed} disabled={disabled || busy} onChange={event => setConfirmed(event.target.checked)} /> Criar esses horários e usar na escala</label>
      </div>}
      <button type="button" className={primaryClass} disabled={disabled || busy || preview.newShifts.length > 0 && !confirmed} onClick={() => void run("APPLY")}>3. Aplicar ao rascunho</button>
    </div>}
  </details>;
}
