"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ScheduleReportKind } from "@/lib/escalas/shift-catalog/schedule-report-pdf";
import { downloadBlob } from "@/components/shared/download-blob";
import { controlClass, Field, panelClass } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { planPeriod } from "../plan/plan-selector";
import type { WorkspaceSummary } from "../workspace/workspace-summary";
import { responseMessage } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";

const reports: { kind: ScheduleReportKind; label: string; file: string }[] = [
  { kind: "changes", label: "Alterações de horário (PDF)", file: "alteracoes-de-horario" },
  { kind: "new-shifts", label: "Novas jornadas e turnos (PDF)", file: "novas-jornadas" },
];

/** One planning per branch: the published one when there is one, unless the person chose another. */
function selectedReportPlans(plans: readonly WorkspaceSummary[], month: string, choices: Readonly<Record<string, string>>) {
  const branches = new Map<string, WorkspaceSummary[]>();
  for (const plan of plans) {
    const period = planPeriod(plan);
    if (period.key !== month) continue;
    branches.set(period.branch, [...(branches.get(period.branch) ?? []), plan]);
  }
  return [...branches]
    .sort(([a], [b]) => a.localeCompare(b, "pt-BR", { numeric: true }))
    .map(([branch, options]) => {
      const choice = choices[branch];
      const selected =
        choice === "" ? undefined : (options.find(plan => plan.id === choice) ?? options.find(plan => plan.status === "PUBLISHED") ?? options[0]);
      return { branch, options, selected };
    });
}

function scheduleReportQuery(kind: ScheduleReportKind, month: string, plans: readonly WorkspaceSummary[]) {
  const query = new URLSearchParams({ kind, month });
  for (const plan of plans) query.append("plan", `${plan.id}:${plan.revision}`);
  return query;
}

export function ScheduleReports({ plans }: { plans: WorkspaceSummary[] }) {
  const months = [...new Set(plans.map(plan => planPeriod(plan).key))].sort().reverse();
  const [chosenMonth, setMonth] = useState("");
  const month = months.includes(chosenMonth) ? chosenMonth : (months[0] ?? "");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const report = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async ({ url, filename, signal }: { kind: ScheduleReportKind; url: string; filename: string; signal: AbortSignal }) => {
      try {
        const response = await fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
        if (!response.ok) {
          if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
          throw new Error(responseMessage(await response.json().catch(() => null)));
        }
        if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("application/pdf"))
          throw new Error("O servidor não retornou um PDF válido.");
        const blob = await response.blob();
        signal.throwIfAborted();
        downloadBlob(blob, filename, 60_000);
      } finally {
        active.current = null;
      }
    },
  });
  const busy = report.isPending ? report.variables.kind : null;
  const failure = report.error;
  const feedback = failure
    ? {
        text: failure.name !== "TimeoutError" && failure.name !== "TypeError" ? failure.message : "Não foi possível baixar o PDF. Tente novamente.",
        error: true,
      }
    : report.isSuccess
      ? { text: "PDF preparado para download.", error: false }
      : null;
  /** Outra escolha apaga o resultado anterior, sem interromper um arquivo que ainda está chegando. */
  const clearFeedback = () => {
    if (!active.current) report.reset();
  };

  const branches = selectedReportPlans(plans, month, choices);
  const selected = branches.flatMap(branch => (branch.selected ? [branch.selected] : []));

  function download(kind: ScheduleReportKind, file: string) {
    if (active.current || !selected.length) return;
    const controller = new AbortController();
    active.current = controller;
    report.mutate({
      kind,
      url: `/api/escalas/turnos/report?${scheduleReportQuery(kind, month, selected)}`,
      filename: `${file}-${month}.pdf`,
      signal: controller.signal,
    });
  }

  return (
    <section className={`${panelClass} ${layoutStyles.stackSmall}`} aria-labelledby="escala-schedule-reports">
      <h1 id="escala-schedule-reports" className={textStyles.title}>
        Relatórios de horários
      </h1>
      <p className={textStyles.muted}>Compara a grade salva com o horário que a folha informou (FPRE136) e mostra o que mudou e a partir de qual dia.</p>
      {!months.length ? (
        <p>Nenhum planejamento disponível.</p>
      ) : (
        <>
          <div className={layoutStyles.formGrid}>
            <Field label="Mês dos planejamentos">
              {id => (
                <select
                  id={id}
                  className={controlClass}
                  value={month}
                  onChange={event => {
                    setMonth(event.target.value);
                    setChoices({});
                    clearFeedback();
                  }}
                >
                  {months.map(value => (
                    <option key={value} value={value}>
                      {value.slice(5)}/{value.slice(0, 4)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {branches.map(({ branch, options, selected: current }) => (
              <Field key={branch} label={`Planejamento da filial ${branch}`}>
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={current?.id ?? ""}
                    onChange={event => {
                      setChoices(previous => ({ ...previous, [branch]: event.target.value }));
                      clearFeedback();
                    }}
                  >
                    <option value="">Não incluir esta filial</option>
                    {options.map(plan => (
                      <option key={plan.id} value={plan.id}>
                        {plan.input.branchName} · revisão {plan.revision} · {plan.status === "PUBLISHED" ? "publicado" : "rascunho"}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ))}
          </div>
          <div className={layoutStyles.inlineActions}>
            {reports.map((report, index) => (
              <Button
                key={report.kind}
                type="button"
                variant={index ? "default" : "primary"}
                disabled={Boolean(busy) || !selected.length}
                onClick={() => download(report.kind, report.file)}
              >
                {busy === report.kind ? "Preparando PDF…" : report.label}
              </Button>
            ))}
          </div>
        </>
      )}
      {feedback && (
        <p role={feedback.error ? "alert" : "status"} className={feedback.error ? textStyles.errorText : textStyles.muted}>
          {feedback.text}
        </p>
      )}
    </section>
  );
}
