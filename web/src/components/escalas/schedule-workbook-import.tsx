"use client";

import { ChevronDown, FileSpreadsheet } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { scheduleWorkbookDiagnosticsSchema, type ScheduleWorkbookCommand, type ScheduleWorkbookPreview } from "@/lib/escalas/schedule-workbook-contracts";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, Check, controlClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { clock, displayDate, parseClock } from "./workspace-model";

type Props = {
  workspace: Pick<EscalaWorkspace, "id" | "revision">;
  disabled: boolean;
  onApplied: () => void;
};

type WorkbookIssues = ReturnType<typeof scheduleWorkbookDiagnosticsSchema.parse>["issues"];
const periodLabel = {
  BEFORE: "Antes do intervalo",
  AFTER: "Depois do intervalo",
  CONTINUOUS: "Período contínuo sem intervalo",
};

function markingLabel([firstIn, firstOut, secondIn, secondOut]: TurnoClockMarks) {
  return secondOut === "00:00" ? `${firstIn}–${firstOut}` : `${firstIn}–${firstOut} / ${secondIn}–${secondOut}`;
}

function WorkbookError({ message, issues }: { message: string; issues: WorkbookIssues }) {
  return <div className={`${styles.feedback} ${styles.feedbackError}`}>
    <p role="alert">{issues.length ? "A planilha precisa de ajustes antes de ser aplicada." : message}</p>
    {issues.length > 0 && <>
      <ul className={styles.workbookIssues} aria-label="Linhas a corrigir">
        {issues.map(issue => <li key={`${issue.line}:${issue.clock?.join("|")}:${issue.message}`}>
          <strong>Linha {issue.line}</strong>
          {issue.clock && <p>
            Horário informado <strong>{markingLabel(issue.clock)}</strong>
            {issue.workMinutes !== undefined && <> · Total de trabalho <strong>{clock(issue.workMinutes)}</strong></>}
          </p>}
          {issue.periods?.length ? <ul className={styles.workbookList}>
            {issue.periods.map(period => <li key={period.period}>
              <strong>{periodLabel[period.period]}</strong> ({period.start}–{period.end}).
              {" "}Duração <strong>{clock(period.minutes)}</strong>, com limite de <strong>{clock(period.maxMinutes)}</strong>.
              {" "}Mantendo o início, o trecho deve terminar até <strong>{clock(parseClock(period.start) + period.maxMinutes)}</strong>.
            </li>)}
          </ul> : <p>{issue.message}</p>}
        </li>)}
      </ul>
      <p className={styles.muted}>Corrija o “Horário proposto” conforme a jornada do rascunho e confira a planilha novamente.</p>
    </>}
  </div>;
}

export function ScheduleWorkbookImport({ workspace, disabled, onApplied }: Props) {
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<ScheduleWorkbookPreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<"PREVIEW" | "APPLY">();
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<WorkbookIssues>([]);
  const [completed, setCompleted] = useState(false);
  const busy = pending !== undefined;
  const helpId = `${id}-help`;
  const fileId = `${id}-file`;
  const previewTitleId = `${id}-preview-title`;
  useEffect(() => () => request.current?.abort(), []);

  async function run(action: "PREVIEW" | "APPLY") {
    if (disabled || busy || request.current || !file || action === "APPLY" && (!preview || preview.newShifts.length && !confirmed)) return;
    const target = { workspaceId: workspace.id, expectedRevision: workspace.revision };
    const command: ScheduleWorkbookCommand = action === "APPLY" && preview
      ? { ...target, action, previewId: preview.previewId, confirmNewShifts: confirmed }
      : { ...target, action: "PREVIEW" };
    const controller = new AbortController();
    request.current = controller;
    setError(""); setIssues([]); setPending(action);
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
        const diagnostics = scheduleWorkbookDiagnosticsSchema.safeParse(result?.error?.details);
        if (diagnostics.success) setIssues(diagnostics.data.issues);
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
      if (!controller.signal.aborted) setPending(undefined);
    }
  }

  return <details className={styles.workbookImport}>
    <summary className={styles.workbookToggle}>
      <FileSpreadsheet size={20} aria-hidden="true" />
      <span>Importar escala do Excel</span>
      <ChevronDown size={18} aria-hidden="true" className={styles.workbookChevron} />
    </summary>
    <div className={styles.workbookBody}>
      <p className={styles.muted} id={helpId}>Use o XLSX de folgas baixado em Escalas. A importação lê os dias visíveis e usa os horários da coluna “Horário proposto”.</p>
      <div className={styles.workbookFileRow}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={fileId}>Planilha de folgas (.xlsx)</label>
          <input id={fileId} type="file" className={`${controlClass} ${styles.workbookFile}`}
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            aria-describedby={helpId} disabled={disabled || busy} onChange={event => {
              const next = event.target.files?.[0];
              setPreview(undefined); setConfirmed(false); setCompleted(false); setIssues([]);
              if (next && (!next.name.toLowerCase().endsWith(".xlsx") || next.size > 512 * 1024)) {
                event.currentTarget.value = "";
                setFile(undefined); setError("Escolha um arquivo XLSX de até 512 KB.");
              } else { setFile(next); setError(""); }
            }} />
        </div>
        <button type="button" className={buttonClass} disabled={disabled || busy || !file || completed} onClick={() => void run("PREVIEW")}>
          Conferir mudanças
        </button>
      </div>
      {disabled && <p className={styles.muted}>Salve ou descarte as mudanças abertas antes de importar.</p>}
      {pending && <p className={styles.feedbackText} role="status">{pending === "APPLY" ? "Aplicando ao rascunho…" : "Conferindo a planilha…"}</p>}
      {error && <WorkbookError message={error} issues={issues} />}
      {completed && <p className={`${styles.feedback} ${styles.feedbackSuccess}`} role="status">Planilha aplicada ao rascunho.</p>}
      {preview && <section className={styles.workbookPreview} aria-labelledby={previewTitleId}>
        <div>
          <h3 id={previewTitleId} className={styles.sectionTitle}>Prévia da importação</h3>
          <p className={styles.muted} role="status">
            <strong>Dias da importação:</strong> {preview.dateRanges.map(({ from, to }) => from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`).join(", ")}. A grade e os arquivos mostrarão este recorte. Os demais dias ficam no histórico.
          </p>
        </div>
        <dl className={styles.workbookCounts}>
          <div><dt>Colaboradores na planilha</dt><dd>{preview.people}</dd></div>
          <div><dt>Mudanças de folga</dt><dd>{preview.restChanges}</dd></div>
          <div><dt>Dias com horário alterado</dt><dd>{preview.clockChanges}</dd></div>
        </dl>
        {preview.preserved > 0 && <p className={styles.muted}>Datas protegidas preservadas: {preview.preserved}.</p>}
        {preview.fixed.length > 0 && <details className={styles.disclosure}>
          <summary className={styles.disclosureTrigger}>Folgas fixas identificadas ({preview.fixed.length})</summary>
          <p className={styles.muted}>Confira se essas recorrências correspondem às folgas fixas da equipe.</p>
          <ul className={styles.workbookList}>{preview.fixed.map(item => <li key={item.registration}>Matrícula {item.registration}: {item.days.length ? item.days.join(" e ") : "folgas em rodízio"}</li>)}</ul>
        </details>}
        {preview.newShifts.length > 0 && <div className={styles.stackSmall}>
          <p className={styles.fieldLabel}>{preview.registersNewShifts === false ? "Novos horários do rascunho" : "Horários a cadastrar"}</p>
          <ul className={styles.workbookList}>{preview.newShifts.map(marks => <li key={marks.join(" ")}>{markingLabel(marks)}</li>)}</ul>
          {preview.registersNewShifts === false && <p className={styles.muted}>Esses horários serão usados neste rascunho. O código permanente é cadastrado pela administração.</p>}
          <Check label={preview.registersNewShifts === false ? "Usar esses horários neste rascunho" : "Criar esses horários e usar na escala"}
            checked={confirmed} disabled={disabled || busy} onChange={setConfirmed} />
        </div>}
        <div className={styles.workbookFooter}>
          <p className={styles.muted}>Aplicar salva uma nova revisão do rascunho.</p>
          <button type="button" className={primaryClass} disabled={disabled || busy || preview.newShifts.length > 0 && !confirmed} onClick={() => void run("APPLY")}>Aplicar ao rascunho</button>
        </div>
      </section>}
    </div>
  </details>;
}
