"use client";

import { ChevronDown, FileSpreadsheet } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { scheduleWorkbookDiagnosticsSchema, type ScheduleWorkbookCommand, type ScheduleWorkbookConflict, type ScheduleWorkbookDiagnostics, type ScheduleWorkbookPreview } from "@/lib/escalas/schedule-workbook-contracts";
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

type WorkbookIssue = ScheduleWorkbookDiagnostics["issues"][number];
type ImportError = { message: string; diagnostics?: ScheduleWorkbookDiagnostics };
const optionalDiagnostics = scheduleWorkbookDiagnosticsSchema.optional();
const sourceLabel = {
  FILE: "Planilha",
  RULE: "Regra da escala",
  HISTORY: "Histórico do rascunho",
  DRAFT: "Rascunho",
};
const periodLabel = {
  BEFORE: "Antes do intervalo",
  AFTER: "Depois do intervalo",
  CONTINUOUS: "Período contínuo sem intervalo",
};

function markingLabel([firstIn, firstOut, secondIn, secondOut]: TurnoClockMarks) {
  return secondOut === "00:00" ? `${firstIn}–${firstOut}` : `${firstIn}–${firstOut} / ${secondIn}–${secondOut}`;
}

function WorkbookChecks({ checks, actionLabel = "Como corrigir." }: { checks: ScheduleWorkbookConflict[]; actionLabel?: string }) {
  return <ul className={styles.workbookChecks} aria-label="Motivos e orientações">
    {checks.map(check => <li key={JSON.stringify(check)}>
      <strong>{check.title}</strong>
      <p className={styles.muted}>{sourceLabel[check.source]}{check.dates?.length
        ? ` · ${check.dates.map(date => date.split("-").reverse().join("/")).join(", ")}` : ""}</p>
      <p>{check.message}</p>
      {check.action && <p><strong>{actionLabel}</strong> {check.action}</p>}
    </li>)}
  </ul>;
}

function WorkbookIssueDetails({ issue, actionLabel }: { issue: WorkbookIssue; actionLabel?: string }) {
  if (issue.checks?.length) return <WorkbookChecks checks={issue.checks} actionLabel={actionLabel} />;
  return <div className={styles.workbookIssueDetails}>
    <p className={styles.muted}>{sourceLabel[issue.source ?? "FILE"]}</p>
    {issue.clock && <p>
      Horário informado <strong>{markingLabel(issue.clock)}</strong>
      {issue.workMinutes !== undefined && <> · Total de trabalho <strong>{clock(issue.workMinutes)}</strong></>}
    </p>}
    <p>{issue.message}</p>
    {issue.periods?.length ? <ul className={styles.workbookList}>
      {issue.periods.map(period => <li key={period.period}>
        <strong>{periodLabel[period.period]}</strong> ({period.start}–{period.end}).
        {" "}Duração <strong>{clock(period.minutes)}</strong>, com limite de <strong>{clock(period.maxMinutes)}</strong>.
        {" "}Mantendo o início, o trecho deve terminar até <strong>{clock(parseClock(period.start) + period.maxMinutes)}</strong>.
      </li>)}
    </ul> : null}
  </div>;
}

function WorkbookDiagnosticsDetails({ diagnostics, actionLabel }: { diagnostics: ScheduleWorkbookDiagnostics; actionLabel?: string }) {
  const issuesByLine = new Map<number, WorkbookIssue[]>();
  for (const issue of diagnostics.issues) {
    const lineIssues = issuesByLine.get(issue.line) ?? [];
    lineIssues.push(issue);
    issuesByLine.set(issue.line, lineIssues);
  }
  return <>
    {diagnostics.general?.length ? <WorkbookChecks checks={diagnostics.general} actionLabel={actionLabel} /> : null}
    {issuesByLine.size > 0 && <ul className={styles.workbookIssues} aria-label="Linhas para conferir">
      {[...issuesByLine].sort(([left], [right]) => left - right).map(([line, issues]) => <li key={line}>
        <strong>Linha {line}</strong>
        {issues.map(issue => <WorkbookIssueDetails key={JSON.stringify(issue)} issue={issue} actionLabel={actionLabel} />)}
      </li>)}
    </ul>}
  </>;
}

export function WorkbookError({ message, diagnostics }: ImportError) {
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { alert.current?.focus(); }, []);
  return <div className={`${styles.feedback} ${styles.feedbackError}`}>
    <p ref={alert} className={styles.workbookErrorSummary} role="alert" tabIndex={-1}>{message}</p>
    {diagnostics && <WorkbookDiagnosticsDetails diagnostics={diagnostics} />}
  </div>;
}

export function WorkbookPublicationNotice({ diagnostics }: { diagnostics: ScheduleWorkbookDiagnostics }) {
  return <div className={styles.stackSmall}>
    <p role="status"><strong>Pendências antes da aprovação interna.</strong>{" "}
      Você pode aplicar a planilha ao rascunho. Confira os itens abaixo antes de aprovar e publicar a escala.</p>
    <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Ver dias, setores e ajustes pendentes</summary>
      <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
    </details>
  </div>;
}

export function WorkbookCoverageNotice({ diagnostics }: { diagnostics: ScheduleWorkbookDiagnostics }) {
  return <div className={styles.stackSmall}>
    <p role="status"><strong>Cobertura para conferência.</strong>{" "}
      Você pode aplicar a planilha. A presença prevista vem da grade. As estimativas são calculadas automaticamente quando há dados suficientes.
      A aprovação interna segue disponível quando as regras da escala e os mínimos confirmados estiverem atendidos.</p>
    <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Ver avisos de cobertura</summary>
      <WorkbookDiagnosticsDetails diagnostics={diagnostics} actionLabel="Como conferir." />
    </details>
  </div>;
}

export function WorkbookMarkingNotice({ diagnostics, heading = "Linhas sem marcações." }: { diagnostics: ScheduleWorkbookDiagnostics; heading?: string }) {
  return <div className={styles.stackSmall}>
    <p role="status"><strong>{heading}</strong>{" "}Você pode aplicar a planilha ao rascunho.</p>
    <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
  </div>;
}

export function ScheduleWorkbookImport({ workspace, disabled, onApplied }: Props) {
  const id = useId();
  const request = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<ScheduleWorkbookPreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<"PREVIEW" | "APPLY">();
  const [error, setError] = useState<ImportError>();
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
    setError(undefined); setPending(action);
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
        setError({
          message: typeof result?.error?.message === "string" ? result.error.message : "Não foi possível ler a planilha. Confira o arquivo e tente novamente.",
          diagnostics: diagnostics.success ? diagnostics.data : undefined,
        });
        return;
      }
      if (action === "PREVIEW") {
        if (!result?.preview?.previewId || !Array.isArray(result.preview.newShifts) || !Array.isArray(result.preview.fixed)
          || !Array.isArray(result.preview.dateRanges) || !result.preview.dateRanges.length) throw new Error("Não foi possível conferir as mudanças.");
        const issues = optionalDiagnostics.safeParse(result.preview.publicationIssues);
        const coverage = optionalDiagnostics.safeParse(result.preview.coverageWarnings);
        const markings = optionalDiagnostics.safeParse(result.preview.markingWarnings);
        const holidayRests = optionalDiagnostics.safeParse(result.preview.holidayRestWarnings);
        if (!issues.success || !coverage.success || !markings.success || !holidayRests.success) {
          throw new Error("Não foi possível exibir os avisos da planilha. Clique em “Conferir mudanças” para atualizar a prévia.");
        }
        setPreview({ ...result.preview, publicationIssues: issues.data, coverageWarnings: coverage.data,
          markingWarnings: markings.data, holidayRestWarnings: holidayRests.data });
      } else if (result?.workspace?.id === workspace.id && result.workspace.revision === workspace.revision + 1) {
        setCompleted(true); setPreview(undefined); onApplied();
      } else throw new Error("Não foi possível confirmar o resultado. Reabra a escala antes de tentar outra vez.");
    } catch (failure) {
      if (!controller.signal.aborted) setError({ message: failure instanceof Error ? failure.message : "A importação não foi concluída." });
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
      <p className={styles.muted} id={helpId}>Use o XLSX de folgas baixado em Escalas e preencha a coluna “Horário proposto”. Confira na prévia as datas que serão importadas.</p>
      <div className={styles.workbookFileRow}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={fileId}>Planilha de folgas (.xlsx)</label>
          <input id={fileId} type="file" className={`${controlClass} ${styles.workbookFile}`}
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            aria-describedby={helpId} disabled={disabled || busy} onChange={event => {
              const next = event.target.files?.[0];
              setPreview(undefined); setConfirmed(false); setCompleted(false);
              if (next && (!next.name.toLowerCase().endsWith(".xlsx") || next.size > 512 * 1024)) {
                event.currentTarget.value = "";
                setFile(undefined); setError({ message: "Escolha um arquivo XLSX de até 512 KB." });
              } else { setFile(next); setError(undefined); }
            }} />
        </div>
        <button type="button" className={buttonClass} disabled={disabled || busy || !file || completed} onClick={() => void run("PREVIEW")}>
          Conferir mudanças
        </button>
      </div>
      {disabled && <p className={styles.muted}>Salve ou descarte as mudanças abertas antes de importar.</p>}
      {pending && <p className={styles.feedbackText} role="status">{pending === "APPLY" ? "Aplicando ao rascunho…" : "Conferindo a planilha…"}</p>}
      {error && <WorkbookError {...error} />}
      {completed && <p className={`${styles.feedback} ${styles.feedbackSuccess}`} role="status">Planilha aplicada ao rascunho.</p>}
      {preview && <section className={styles.workbookPreview} aria-labelledby={previewTitleId}>
        <div>
          <h3 id={previewTitleId} className={styles.sectionTitle}>Prévia da importação</h3>
          <WorkbookPreviewPeriod dateRanges={preview.dateRanges} legacyPrefix={preview.legacyPrefix} />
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
          <p className={styles.fieldLabel}>Horários sem código no catálogo global</p>
          <ul className={styles.workbookList}>{preview.newShifts.map(marks => <li key={marks.join(" ")}>{markingLabel(marks)}</li>)}</ul>
          {preview.registersNewShifts === false
            ? <p className={styles.muted}>Peça à administração para cadastrar os horários listados e confira a planilha novamente.</p>
            : <Check label="Cadastrar esses horários no catálogo global e usar na escala"
              checked={confirmed} disabled={disabled || busy} onChange={setConfirmed} />}
        </div>}
        {preview.markingWarnings && <WorkbookMarkingNotice diagnostics={preview.markingWarnings} />}
        {preview.holidayRestWarnings && <WorkbookMarkingNotice diagnostics={preview.holidayRestWarnings} heading="Folgas preservadas na semana do feriado." />}
        {preview.publicationIssues && <WorkbookPublicationNotice diagnostics={preview.publicationIssues} />}
        {preview.coverageWarnings && <WorkbookCoverageNotice diagnostics={preview.coverageWarnings} />}
        <div className={styles.workbookFooter}>
          <p className={styles.muted}>Aplicar salva uma nova revisão do rascunho.</p>
          <button type="button" className={primaryClass} disabled={disabled || busy || preview.newShifts.length > 0 && (preview.registersNewShifts === false || !confirmed)} onClick={() => void run("APPLY")}>Aplicar ao rascunho</button>
        </div>
      </section>}
    </div>
  </details>;
}

export function WorkbookPreviewPeriod({ dateRanges, legacyPrefix }: Pick<ScheduleWorkbookPreview, "dateRanges" | "legacyPrefix">) {
  return <div role="status">
    <p className={styles.muted}>
      <strong>Dias da importação:</strong> {dateRanges.map(({ from, to }) => from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`).join(", ")}. A grade e os arquivos mostrarão este recorte.
      {!legacyPrefix && " Os demais dias ficam no histórico."}
    </p>
    {legacyPrefix && <p className={styles.muted}>
      <strong>Transição de dezembro</strong><br />
      Ao aplicar, serão retiradas do rascunho as marcações editáveis entre 01/12/2026 e 12/12/2026.
      {" "}Marcações a retirar <strong>{legacyPrefix.cleared}</strong>. Registros protegidos a manter <strong>{legacyPrefix.protected}</strong>.
    </p>}
  </div>;
}
