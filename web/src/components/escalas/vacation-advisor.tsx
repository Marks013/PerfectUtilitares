"use client";

import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { dateRange, dayOfWeek, monthBounds, operationalDates } from "@/lib/escalas/dates";
import type { EscalaEmployee, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { buildVacationAdvice, type VacationAdviceDay } from "@/lib/escalas/vacation-advice";
import { buttonClass, controlClass, Field, primaryClass } from "./controls";
import { displayDate, responseMessage, WEEKDAYS } from "./workspace-model";
import styles from "./vacation-advisor.module.css";

const monthFormat = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" });
const statuses = {
  suggested: { label: "Início sugerido", mark: "✓" },
  avoid: { label: "Evite iniciar", mark: "×" },
  unknown: { label: "A conferir", mark: "?" },
} as const;
const arrowOffset: Record<string, number | undefined> = {
  ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7,
};
const restPresentation = {
  OFF: { label: "Folga na escala", mark: "F" },
  FIXED_REST: { label: "Folga fixa prevista", mark: "F" },
  CARRIED_OPEN_HOLIDAY_REST: { label: "Folga herdada em feriado com a filial aberta", mark: "F*" },
  CARRIED_CLOSED_HOLIDAY_REST: { label: "Feriado com fechamento e folga herdada", mark: "FE*" },
} as const;
type ReportContext = {
  workspace: EscalaWorkspace;
  blockedReason?: string;
  isCurrent: (workspace: EscalaWorkspace) => boolean;
};

function reasonLabel(reason: VacationAdviceDay["reasons"][number], start: string) {
  const date = displayDate(reason.date);
  switch (reason.type) {
    case "OFF": return reason.date === start ? "O início coincide com uma folga." : `Há folga em ${date}, um dos dois dias após o início.`;
    case "FIXED_REST": return `A configuração prevê folga fixa em ${date}. O dia ainda está sem marcação.`;
    case "CLOSURE": return reason.date === start ? "O início coincide com o fechamento da filial." : `A filial fecha em ${date}, um dos dois dias após o início.`;
    case "HOLIDAY": return reason.date === start ? "O início coincide com um feriado." : `Há feriado em ${date}, um dos dois dias após o início.`;
    case "ABSENCE": return "Já existe um afastamento no dia de início.";
    case "EMPLOYMENT_END": return `A simulação termina depois de ${date}, a data registrada para o fim do vínculo.`;
    case "CALENDAR_LIMIT": return "O término ultrapassa as datas disponíveis no calendário.";
    case "UNKNOWN": return reason.date === start ? "O dia de início ainda precisa ser conferido na escala." : `A escala de ${date} ainda precisa ser conferida.`;
  }
}

export function VacationAdvisor({ input, employee, initialDate, onClose, report }: {
  input: EscalaInput; employee: EscalaEmployee; initialDate?: string; onClose: () => void; report?: ReportContext;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const durationInput = useRef<HTMLInputElement>(null);
  const calendarTitle = useRef<HTMLHeadingElement>(null);
  const dates = useMemo(() => operationalDates(input), [input]);
  const months = useMemo(() => [...new Set(dates.map(date => date.slice(0, 7)))].sort(), [dates]);
  const [month, setMonth] = useState(initialDate?.slice(0, 7) ?? "");
  const [duration, setDuration] = useState("");
  const [consultedDuration, setConsultedDuration] = useState(0);
  const [selectedDate, setSelectedDate] = useState("");
  const [error, setError] = useState("");
  const [focusCalendar, setFocusCalendar] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const activeReport = useRef<AbortController | null>(null);
  const latestReport = useRef(report);
  latestReport.current = report;
  const advice = useMemo(() => consultedDuration ? buildVacationAdvice(input, employee, consultedDuration) : [], [input, employee, consultedDuration]);
  const byDate = useMemo(() => new Map(advice.map(day => [day.date, day])), [advice]);
  const monthIndex = Math.max(months.indexOf(month), 0);
  const shownMonth = months[monthIndex];
  const bounds = shownMonth ? monthBounds(shownMonth) : undefined;
  const monthDays = bounds ? dateRange(bounds.startDate, bounds.endDate) : [];
  const selected = monthDays.includes(selectedDate) && byDate.has(selectedDate) ? selectedDate
    : monthDays.find(date => byDate.get(date)?.status === "suggested") ?? monthDays.find(date => byDate.has(date));
  const selectedAdvice = selected ? byDate.get(selected) : undefined;
  const suggestions = monthDays.filter(date => byDate.get(date)?.status === "suggested").length;
  const reportBlocked = report?.blockedReason || (consultedDuration > 365 ? "O PDF da equipe aceita de 1 a 365 dias." : undefined);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      durationInput.current?.focus({ preventScroll: true });
    }
  }, []);
  useEffect(() => {
    if (focusCalendar) calendarTitle.current?.focus();
  }, [focusCalendar]);
  useEffect(() => () => { activeReport.current?.abort(); activeReport.current = null; }, []);

  function resetReport() {
    activeReport.current?.abort();
    activeReport.current = null;
    setExporting(false);
    setReportFeedback(null);
  }

  function consult(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const days = Number(duration);
    if (!/^\d+$/.test(duration) || !Number.isSafeInteger(days) || days < 1) {
      setError("Informe uma quantidade inteira de dias, a partir de 1.");
      durationInput.current?.focus();
      return;
    }
    setConsultedDuration(days);
    resetReport();
    setSelectedDate("");
    setError("");
    setFocusCalendar(true);
  }

  async function downloadReport() {
    if (!report || reportBlocked || activeReport.current || consultedDuration < 1) return;
    const { workspace } = report;
    const stillCurrent = () => {
      const latest = latestReport.current;
      return latest && !latest.blockedReason && latest.workspace.id === workspace.id
        && latest.workspace.revision === workspace.revision && latest.isCurrent(workspace);
    };
    const changedMessage = "A revisão mudou. Confira a escala salva antes de baixar o PDF da equipe.";
    if (!stillCurrent()) { setReportFeedback({ text: changedMessage, error: true }); return; }
    const controller = new AbortController();
    activeReport.current = controller;
    setExporting(true);
    setReportFeedback(null);
    try {
      const params = new URLSearchParams({ id: workspace.id, revision: String(workspace.revision), days: String(consultedDuration) });
      const response = await fetch("/api/escalas/vacation-report?" + params.toString(), {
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
      anchor.download = `ferias-equipe-filial-${workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-")}-r${workspace.revision}-${consultedDuration}d.pdf`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setReportFeedback({ text: "PDF da equipe preparado para download." });
    } catch (cause) {
      if (activeReport.current === controller) setReportFeedback({
        text: cause instanceof Error && cause.name !== "TimeoutError" && cause.name !== "TypeError"
          ? cause.message : "Não foi possível baixar o PDF da equipe. Tente novamente.",
        error: true,
      });
    } finally {
      if (activeReport.current === controller) { activeReport.current = null; setExporting(false); }
    }
  }

  function moveDay(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const offset = arrowOffset[event.key];
    if (offset === undefined) return;
    let nextIndex = index + offset;
    while (monthDays[nextIndex] && !byDate.has(monthDays[nextIndex])) nextIndex += offset;
    const next = monthDays[nextIndex];
    if (!next) return;
    event.preventDefault();
    setSelectedDate(next);
    dialog.current?.querySelector<HTMLButtonElement>(`button[data-date="${next}"]`)?.focus();
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} onClose={onClose}>
    <header className={styles.header}>
      <div>
        <h2 id={`${id}-title`}>Consultar início de férias</h2>
        <p className={styles.person}>{employee.registration} - {employee.name}</p>
      </div>
      <button type="button" className={buttonClass} onClick={() => dialog.current?.close()}>Fechar</button>
    </header>
    <p id={`${id}-description`} className={styles.help}>Simule as datas com base nas folgas e nos feriados desta escala. A consulta é apenas orientativa.</p>
    <form className={styles.form} onSubmit={consult} noValidate>
      <Field label="Dias corridos de férias" error={error || undefined}>{(fieldId, a11y) =>
        <input ref={durationInput} id={fieldId} {...a11y} className={controlClass} type="text" inputMode="numeric"
          value={duration} onChange={event => { setDuration(event.target.value); setConsultedDuration(0); setFocusCalendar(false); setError(""); resetReport(); }} />
      }</Field>
      <button type="submit" className={primaryClass}>Ver datas</button>
    </form>

    {consultedDuration > 0 && <section className={styles.results} aria-labelledby={`${id}-calendar`}>
      {report && <div className={styles.report}>
        <button type="button" className={buttonClass} aria-describedby={`${id}-report-info`} disabled={exporting || Boolean(reportBlocked)}
          onClick={() => void downloadReport()}>{exporting ? "Preparando PDF da equipe…" : "Baixar PDF da equipe"}</button>
        <p id={`${id}-report-info`} className={styles.help}>{reportBlocked
          ?? `${consultedDuration} dia${consultedDuration === 1 ? "" : "s"} de férias · período completo da revisão salva ${report.workspace.revision}.`}</p>
        {reportFeedback && <p role={reportFeedback.error ? "alert" : "status"} className={styles.help}>{reportFeedback.text}</p>}
      </div>}
      <div className={styles.monthNav}>
        <button type="button" className={buttonClass} disabled={monthIndex <= 0} aria-label="Mês anterior" onClick={() => setMonth(months[monthIndex - 1])}>‹</button>
        <h3 id={`${id}-calendar`} ref={calendarTitle} tabIndex={-1}>
          {bounds ? monthFormat.format(new Date(bounds.startDate + "T00:00:00Z")) : "Calendário da escala"}
        </h3>
        <button type="button" className={buttonClass} disabled={monthIndex + 1 >= months.length} aria-label="Próximo mês" onClick={() => setMonth(months[monthIndex + 1])}>›</button>
      </div>
      {advice.length === 0 ? <p className={styles.help} role="status">{dates.length
        ? "A duração informada ultrapassa as datas que o calendário consegue calcular."
        : "Abra um período com folgas e dias de trabalho para consultar as datas."}</p> : <>
        <ul className={styles.legend} aria-label="Legenda do calendário">
          {Object.entries(statuses).map(([status, item]) => <li key={status} data-advice={status}>
            <span aria-hidden="true">{item.mark}</span> {item.label}
          </li>)}
          <li><span aria-hidden="true">F</span> Folga na data ou folga fixa prevista</li>
          <li><span aria-hidden="true">F* / FE*</span> Folga herdada que coincide com feriado</li>
        </ul>
        <div className={styles.weekdays} aria-hidden="true">{WEEKDAYS.map(day => <span key={day}>{day}</span>)}</div>
        <p id={`${id}-keyboard`} className="sr-only">Use as setas para percorrer as datas e Enter para selecionar.</p>
        <ul className={styles.days} aria-labelledby={`${id}-calendar`} aria-describedby={`${id}-keyboard`}>
          {bounds && WEEKDAYS.slice(0, dayOfWeek(bounds.startDate)).map(day => <li aria-hidden="true" key={day} />)}
          {monthDays.map((date, index) => {
            const day = byDate.get(date);
            if (!day) return <li key={date} aria-hidden="true" className={styles.unavailable}>{Number(date.slice(8))}</li>;
            const status = statuses[day.status];
            const rest = day.rest ? restPresentation[day.rest] : undefined;
            return <li key={date}><button type="button" className={styles.day} data-advice={day.status} data-date={date} data-rest={day.rest}
              aria-pressed={selected === date} tabIndex={selected === date ? 0 : -1}
              aria-label={`${displayDate(date)}, ${weekdayFormat.format(new Date(date + "T00:00:00Z"))}, ${status.label}${rest ? ", " + rest.label : ""}`}
              onClick={() => setSelectedDate(date)}
              onKeyDown={event => moveDay(event, index)}>
              <span>{Number(date.slice(8))}</span><span aria-hidden="true" className={styles.mark}>{rest?.mark ?? status.mark}</span>
            </button></li>;
          })}
        </ul>
        {suggestions === 0 && <p className={styles.help}>Nenhum início sugerido neste mês com os dados da escala atual.</p>}
        {selectedAdvice && <div className={styles.detail} role="status" aria-live="polite" aria-atomic="true">
          <p><strong>{displayDate(selectedAdvice.date)} · {statuses[selectedAdvice.status].label}</strong></p>
          {selectedAdvice.endDate && <p>Último dia da simulação em <strong>{displayDate(selectedAdvice.endDate)}</strong>.</p>}
          {selectedAdvice.visibleUntil && <p className={styles.periodNote}>A simulação continua após {displayDate(selectedAdvice.visibleUntil)}, última data exibida neste planejamento.</p>}
          {selectedAdvice.reasons.length > 0 && <ul>
            {selectedAdvice.reasons.map(reason => <li key={`${reason.type}-${reason.date}`}>{reasonLabel(reason, selectedAdvice.date)}</li>)}
          </ul>}
        </div>}
      </>}
    </section>}
  </dialog>;
}
