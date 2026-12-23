"use client";

import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { dateRange, dayOfWeek, monthBounds, operationalDates } from "@/lib/escalas/dates";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { buildVacationAdvice, type VacationAdviceDay, vacationStartRestrictions } from "@/lib/escalas/reports/vacation-advice";
import { buttonClass } from "../controls";
import styles from "./vacation-advisor.module.css";
import { displayDate, WEEKDAYS } from "../workspace/workspace-model";

const monthFormat = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" });
const statuses = {
  suggested: { label: "Início sugerido", mark: "✓" },
  avoid: { label: "Evite iniciar", mark: "×" },
  unknown: { label: "A conferir", mark: "?" },
} as const;
const arrowOffset: Record<string, number | undefined> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -7,
  ArrowDown: 7,
};
const restPresentation = {
  OFF: { label: "Folga na escala", mark: "F" },
  FIXED_REST: { label: "Folga fixa prevista", mark: "F" },
  CARRIED_OPEN_HOLIDAY_REST: { label: "Folga herdada em feriado com a filial aberta", mark: "F*" },
  CARRIED_CLOSED_HOLIDAY_REST: { label: "Feriado com fechamento e folga herdada", mark: "FE*" },
} as const;
function reasonLabel(reason: VacationAdviceDay["reasons"][number], start: string) {
  const date = displayDate(reason.date);
  switch (reason.type) {
    case "SATURDAY_START":
      return "As férias não podem começar no sábado.";
    case "SUNDAY_START":
      return "As férias não podem começar no domingo.";
    case "OFF":
      return reason.date === start ? "O início coincide com uma folga." : `Há folga em ${date}, um dos dois dias após o início.`;
    case "FIXED_REST":
      return `A configuração prevê folga fixa em ${date}. O dia ainda está sem marcação.`;
    case "CLOSURE":
      return reason.date === start ? "O início coincide com o fechamento da filial." : `A filial fecha em ${date}, um dos dois dias após o início.`;
    case "HOLIDAY":
      return reason.date === start ? "O início coincide com um feriado." : `Há feriado em ${date}, um dos dois dias após o início.`;
    case "ABSENCE":
      return "Já existe um afastamento no dia de início.";
    case "UNKNOWN":
      return reason.date === start ? "O dia de início está sem marcação na escala." : `A escala de ${date} ainda precisa ser conferida.`;
  }
}

export function VacationAdvisor({
  input,
  employee,
  initialDate,
  onClose,
}: {
  input: EscalaInput;
  employee: EscalaEmployee;
  initialDate?: string;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const calendarTitle = useRef<HTMLHeadingElement>(null);
  const dates = useMemo(() => operationalDates(input), [input]);
  const months = useMemo(() => [...new Set(dates.map(date => date.slice(0, 7)))].sort(), [dates]);
  const [month, setMonth] = useState(initialDate?.slice(0, 7) ?? "");
  const [selectedDate, setSelectedDate] = useState("");
  const advice = useMemo(() => buildVacationAdvice(input, employee), [input, employee]);
  const byDate = useMemo(() => new Map(advice.map(day => [day.date, day])), [advice]);
  const monthIndex = Math.max(months.indexOf(month), 0);
  const shownMonth = months[monthIndex];
  const bounds = shownMonth ? monthBounds(shownMonth) : undefined;
  const monthDays = bounds ? dateRange(bounds.startDate, bounds.endDate) : [];
  const selected =
    monthDays.includes(selectedDate) && byDate.has(selectedDate)
      ? selectedDate
      : (monthDays.find(date => byDate.get(date)?.status === "suggested") ?? monthDays.find(date => byDate.has(date)));
  const selectedAdvice = selected ? byDate.get(selected) : undefined;
  const count = { suggested: 0, avoid: 0, unknown: 0 };
  for (const date of monthDays) {
    const day = byDate.get(date);
    if (day) count[day.status]++;
  }

  useEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      calendarTitle.current?.focus({ preventScroll: true });
    }
  }, []);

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

  return (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} onClose={onClose}>
      <header className={styles.header}>
        <div>
          <h2 id={`${id}-title`}>Consultar início de férias</h2>
          <p className={styles.person}>
            {employee.registration} - {employee.name}
          </p>
        </div>
        <button type="button" className={buttonClass} onClick={() => dialog.current?.close()}>
          Fechar
        </button>
      </header>
      <p id={`${id}-description`} className={styles.help}>
        {vacationStartRestrictions} Selecione uma data para ver os motivos. A consulta não avalia a cobertura da equipe nem aprova férias.
      </p>

      <section className={styles.results} aria-labelledby={`${id}-calendar`}>
        <div className={styles.monthNav}>
          <button type="button" className={buttonClass} disabled={monthIndex <= 0} aria-label="Mês anterior" onClick={() => setMonth(months[monthIndex - 1])}>
            ‹
          </button>
          <h3 id={`${id}-calendar`} ref={calendarTitle} tabIndex={-1}>
            {bounds ? monthFormat.format(new Date(`${bounds.startDate}T00:00:00Z`)) : "Calendário da escala"}
          </h3>
          <button
            type="button"
            className={buttonClass}
            disabled={monthIndex + 1 >= months.length}
            aria-label="Próximo mês"
            onClick={() => setMonth(months[monthIndex + 1])}
          >
            ›
          </button>
        </div>
        {advice.length === 0 ? (
          <p className={styles.help} role="status">
            Abra um período com folgas e dias de trabalho para consultar as datas.
          </p>
        ) : (
          <>
            <dl className={styles.monthSummary} aria-label="Resumo de datas no mês">
              {Object.entries(statuses).map(([status, item]) => (
                <div key={status}>
                  <dt>{item.label}</dt>
                  <dd>{count[status as keyof typeof statuses]}</dd>
                </div>
              ))}
            </dl>
            <ul className={styles.legend} aria-label="Legenda do calendário">
              {Object.entries(statuses).map(([status, item]) => (
                <li key={status} data-advice={status}>
                  <span aria-hidden="true">{item.mark}</span> {item.label}
                </li>
              ))}
              <li>
                <span aria-hidden="true">F</span> Folga na data ou folga fixa prevista
              </li>
              <li>
                <span aria-hidden="true">F* / FE*</span> Folga herdada que coincide com feriado
              </li>
            </ul>
            <div className={styles.weekdays} aria-hidden="true">
              {WEEKDAYS.map(day => (
                <span key={day}>{day}</span>
              ))}
            </div>
            <p id={`${id}-keyboard`} className="sr-only">
              Use as setas para percorrer as datas e Enter para selecionar.
            </p>
            <ul className={styles.days} aria-labelledby={`${id}-calendar`} aria-describedby={`${id}-keyboard`}>
              {bounds && WEEKDAYS.slice(0, dayOfWeek(bounds.startDate)).map(day => <li aria-hidden="true" key={day} />)}
              {monthDays.map((date, index) => {
                const day = byDate.get(date);
                if (!day)
                  return (
                    <li key={date} aria-hidden="true" className={styles.unavailable}>
                      {Number(date.slice(8))}
                    </li>
                  );
                const status = statuses[day.status];
                const rest = day.rest ? restPresentation[day.rest] : undefined;
                return (
                  <li key={date}>
                    <button
                      type="button"
                      className={styles.day}
                      data-advice={day.status}
                      data-date={date}
                      data-rest={day.rest}
                      aria-pressed={selected === date}
                      tabIndex={selected === date ? 0 : -1}
                      aria-label={`${displayDate(date)}, ${weekdayFormat.format(new Date(`${date}T00:00:00Z`))}, ${status.label}${rest ? `, ${rest.label}` : ""}`}
                      onClick={() => setSelectedDate(date)}
                      onKeyDown={event => moveDay(event, index)}
                    >
                      <span>{Number(date.slice(8))}</span>
                      <span aria-hidden="true" className={styles.mark}>
                        {rest?.mark ?? status.mark}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {count.suggested === 0 && <p className={styles.help}>Nenhum início sugerido neste mês com os dados da escala atual.</p>}
            {selectedAdvice && (
              <div className={styles.detail} role="status" aria-live="polite" aria-atomic="true">
                <p>
                  <strong>
                    {displayDate(selectedAdvice.date)} · {statuses[selectedAdvice.status].label}
                  </strong>
                </p>
                {selectedAdvice.reasons.length > 0 && (
                  <ul>
                    {selectedAdvice.reasons.map(reason => (
                      <li key={`${reason.type}-${reason.date}`}>{reasonLabel(reason, selectedAdvice.date)}</li>
                    ))}
                  </ul>
                )}
                {selectedAdvice.status === "suggested" && <p>Nenhum impedimento identificado na data e nos dois dias seguintes da escala.</p>}
              </div>
            )}
          </>
        )}
      </section>
    </dialog>
  );
}
