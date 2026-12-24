import { useRef, useState } from "react";
import { holidayCalendarFor } from "@/lib/escalas/calendar";
import { isDate } from "@/lib/escalas/dates";
import type { EscalaInput } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { displayDate } from "../workspace/workspace-model";

function dateChangeError(input: EscalaInput, date: string) {
  if (!isDate(date)) return "Informe uma data válida.";
  if (date < input.startDate || date > input.endDate) return "A data precisa estar dentro deste planejamento.";
  return "";
}

function protectedClosures(input: EscalaInput, calendar: ReturnType<typeof holidayCalendarFor>) {
  return new Set([
    ...input.policy.holidayDates,
    ...(input.policy.paidHolidayDates ?? []),
    ...(input.policy.calendarProvenance?.closedDates ?? []),
    ...calendar.holidays.map(day => day.date),
  ]);
}

// Branch-only closures are operational exceptions; holiday entries belong to the municipal registry.
export function changeManualBranchClosure(
  input: EscalaInput,
  date: string,
  adding: boolean,
  calendar = holidayCalendarFor(input),
): { input: EscalaInput } | { error: string } {
  if (adding) {
    const error = dateChangeError(input, date);
    if (error) return { error };
  }
  if (protectedClosures(input, calendar).has(date)) return { error: "Ajuste o fechamento em feriado no cadastro global do município." };
  const dates = input.policy.closedDates;
  if (adding && dates.includes(date)) return { error: "Esta data já está cadastrada." };
  if (adding && dates.length >= 100) return { error: "O limite é de 100 datas nesta lista." };
  if (!adding && !dates.includes(date)) return { input };
  return {
    input: {
      ...input,
      policy: {
        ...input.policy,
        reviewed: false,
        closedDates: adding ? [...dates, date].sort() : dates.filter(value => value !== date),
      },
    },
  };
}

function BranchClosures({
  input,
  calendar,
  disabled,
  onChange,
}: {
  input: EscalaInput;
  calendar: ReturnType<typeof holidayCalendarFor>;
  disabled: boolean;
  onChange: (input: EscalaInput) => void;
}) {
  const [date, setDate] = useState(""),
    [error, setError] = useState("");
  const dateInput = useRef<HTMLInputElement>(null);
  const protectedSet = protectedClosures(input, calendar);
  const dates = [...new Set(input.policy.closedDates)].filter(value => !protectedSet.has(value)).sort();
  function change(value: string, adding: boolean) {
    if (disabled) return;
    const result = changeManualBranchClosure(input, value, adding, calendar);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setError("");
    if (adding) setDate("");
    else dateInput.current?.focus();
    if (result.input !== input) onChange(result.input);
  }
  return (
    <fieldset disabled={disabled} className={layoutStyles.stackSmall}>
      <legend>Fechamentos específicos da filial fora de feriados</legend>
      <div className={layoutStyles.actions}>
        <Field label="Data de fechamento" error={error}>
          {id => (
            <input
              id={id}
              ref={dateInput}
              type="date"
              className={controlClass}
              value={date}
              min={input.startDate}
              max={input.endDate}
              onChange={event => {
                setDate(event.target.value);
                setError("");
              }}
              onBlur={() => {
                if (date) setError(dateChangeError(input, date));
              }}
            />
          )}
        </Field>
        <button type="button" className={buttonClass} disabled={!date} onClick={() => change(date, true)}>
          Adicionar fechamento da filial
        </button>
      </div>
      {!dates.length ? (
        <p className={textStyles.muted}>Nenhum fechamento específico cadastrado.</p>
      ) : (
        <ul className={layoutStyles.stackSmall}>
          {dates.map(value => (
            <li key={value} className={layoutStyles.actions}>
              <time dateTime={value}>{displayDate(value)}</time>
              {!disabled && (
                <button
                  type="button"
                  className={buttonClass}
                  aria-label={`Remover fechamento da filial de ${displayDate(value)}`}
                  onClick={() => change(value, false)}
                >
                  Remover
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

export function HolidayCalendarFields({
  input,
  disabled,
  fixedWeekend,
  onChange,
  holidaysHref,
}: {
  input: EscalaInput;
  disabled: boolean;
  fixedWeekend: boolean;
  onChange: (input: EscalaInput) => void;
  holidaysHref?: string;
}) {
  const calendar = holidayCalendarFor(input);
  const local = input.policy.calendarMode === "LOCAL";
  const labels = new Map(calendar.holidays.map(day => [day.date, day.name]));
  const dates = [...new Set(input.policy.holidayDates)].sort();
  const closures = new Set(input.policy.closedDates);
  const recordedByCalendar = new Set(input.policy.calendarProvenance?.dates ?? []);
  const legacy = new Set(dates.filter(day => !labels.has(day) && !recordedByCalendar.has(day)));
  return (
    <section className={layoutStyles.stackSmall} aria-label="Feriados e fechamentos">
      <h3 className={textStyles.sectionTitle}>Feriados e fechamentos</h3>
      <p className={textStyles.muted}>
        {`Referência municipal: ${calendar.label}.`}{" "}
        {local ? "Fechamento padrão em 01/01, 01/05 e 25/12." : "Esta revisão conserva as datas do calendário anterior."}{" "}
        {fixedWeekend ? "Os sábados e domingos são folgas fixas da filial." : "As folgas de domingo continuam no rodízio."}
      </p>
      <div className={layoutStyles.stackSmall}>
        <h4>Feriados registrados neste planejamento</h4>
        {!dates.length ? (
          <p>Nenhum feriado registrado neste período.</p>
        ) : (
          <ul>
            {dates.map(day => (
              <li key={day}>
                <time dateTime={day}>{displayDate(day)}</time>
                {" · "}
                {labels.get(day) ?? (legacy.has(day) ? "Feriado manual desta revisão" : "Feriado do cadastro municipal")}
                {closures.has(day) ? " · Loja fechada" : ""}
              </li>
            ))}
          </ul>
        )}
      </div>
      {legacy.size > 0 && (
        <p className={textStyles.muted}>As datas manuais desta revisão foram preservadas e não foram copiadas automaticamente para o cadastro global.</p>
      )}
      <p className={textStyles.muted}>
        Ajuste feriados e fechamentos em feriados no cadastro global do município. O trabalho em feriado continua sujeito às regras e autorizações do
        planejamento.
      </p>
      {holidaysHref && (
        <a className={buttonClass} href={holidaysHref}>
          Abrir feriados globais por município
        </a>
      )}
      <BranchClosures key={`closures-${input.startDate}-${input.endDate}`} input={input} calendar={calendar} disabled={disabled} onChange={onChange} />
    </section>
  );
}
