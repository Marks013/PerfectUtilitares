"use client";

import { Copy } from "lucide-react";
import { useState } from "react";
import type { ScheduleWorkbookConflict, ScheduleWorkbookDiagnostics } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { buttonClass } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { clock } from "../workspace/workspace-model";

export const periodLabel = {
  BEFORE: "Antes do intervalo",
  AFTER: "Depois do intervalo",
  CONTINUOUS: "Período contínuo sem intervalo",
};

export function markingLabel([firstIn, firstOut, secondIn, secondOut]: TurnoClockMarks) {
  return secondOut === "00:00" ? `${firstIn}–${firstOut}` : `${firstIn}–${firstOut} / ${secondIn}–${secondOut}`;
}

function checkText({ title, message, action, column, dates }: ScheduleWorkbookConflict) {
  const where = [column && `Coluna: ${column}`, dates?.map(date => date.split("-").reverse().join("/")).join(", ")].filter(Boolean).join(" · ");
  return [`- ${title}${where ? ` (${where})` : ""}`, `  ${message}`, action && `  Como corrigir: ${action}`].filter(Boolean).join("\n");
}

function issueText(issue: ScheduleWorkbookDiagnostics["issues"][number]) {
  if (issue.checks?.length) return issue.checks.map(checkText).join("\n");
  return [
    `- ${issue.message}`,
    issue.clock && `  Horário proposto: ${markingLabel(issue.clock)}${issue.workMinutes === undefined ? "" : ` (trabalho ${clock(issue.workMinutes)})`}`,
    ...(issue.periods ?? []).map(
      period => `  ${periodLabel[period.period]} (${period.start}–${period.end}): ${clock(period.minutes)} de trabalho, limite de ${clock(period.maxMinutes)}.`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Texto para colar em mensagem ou e-mail: uma linha da planilha por bloco, na ordem do Excel. */
export function workbookDiagnosticsText(heading: string, { general, issues }: ScheduleWorkbookDiagnostics) {
  const lines = new Map<number, { person: string; texts: Set<string> }>();
  for (const issue of [...issues].sort((a, b) => a.line - b.line)) {
    const entry = lines.get(issue.line) ?? { person: "", texts: new Set<string>() };
    entry.person ||= [issue.registration, issue.name].filter(Boolean).join(" · ");
    entry.texts.add(issueText(issue));
    lines.set(issue.line, entry);
  }
  return [
    heading,
    general?.map(checkText).join("\n"),
    ...[...lines].map(([line, { person, texts }]) => [`Linha ${line}${person && ` · ${person}`}`, ...texts].join("\n")),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function CopyWorkbookErrors({ heading, diagnostics }: { heading: string; diagnostics: ScheduleWorkbookDiagnostics }) {
  const [result, setResult] = useState<"copied" | "failed">();
  async function copy() {
    try {
      await navigator.clipboard.writeText(workbookDiagnosticsText(heading, diagnostics));
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }
  return (
    <div className={layoutStyles.actions}>
      <button type="button" className={buttonClass} onClick={() => void copy()}>
        <Copy size={18} aria-hidden="true" />
        Copiar erros
      </button>
      <span role="status" className={textStyles.muted}>
        {result === "copied" ? "Erros copiados." : result === "failed" ? "Não foi possível copiar. Selecione o texto abaixo e copie." : ""}
      </span>
    </div>
  );
}
