import { useState } from "react";
import type { EscalaClockOrigin } from "@/lib/escalas/access/access-contracts";
import { type EscalaPeriodMode, planningPeriodForMonth } from "@/lib/escalas/calendar/planning-calendar";
import { planningMonth } from "@/lib/escalas/calendar/planning-month";
import { controlClass, Field } from "../controls";
import { displayDate } from "../workspace/workspace-model";
import periodStyles from "./planning-period.module.css";
import textStyles from "../styles/text.module.css";
import { Button } from "@/components/ui/button";

const months = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const yearPattern = "20[0-9]{2}";
const monthNumber = (month: number) => String(month).padStart(2, "0");

export function selectedPlanningPeriod(month: string, mode: EscalaPeriodMode) {
  if (!month) return;
  try {
    return planningPeriodForMonth(month, mode);
  } catch {
    /* Invalid or unsupported date selections stay outside requests. */
  }
}

export function ClockOriginField({ value, onChange }: { value: EscalaClockOrigin; onChange: (value: EscalaClockOrigin) => void }) {
  return (
    <Field
      label="Origem dos horários"
      hint={
        value === "PREVIOUS"
          ? "Repete o horário de cada pessoa no mês anterior, com as trocas manuais. Quem não estava nele usa a Base."
          : "Usa o horário da Base. Quem não tem na Base um horário que complete a semana pode manter a troca do mês anterior."
      }
    >
      {id => (
        <select id={id} className={controlClass} value={value} onChange={event => onChange(event.target.value === "PREVIOUS" ? "PREVIOUS" : "BASE")}>
          <option value="BASE">Da Base Global</option>
          <option value="PREVIOUS">Do planejamento anterior</option>
        </select>
      )}
    </Field>
  );
}

export function PlanningPeriodFields({
  mode,
  month,
  onMode,
  onMonth,
}: {
  mode: EscalaPeriodMode;
  month: string;
  onMode: (mode: EscalaPeriodMode) => void;
  onMonth: (month: string) => void;
}) {
  const payroll = mode === "PAYROLL_21_20";
  const [year, monthOfYear] = month.split("-");
  const [yearTouched, setYearTouched] = useState(false);
  const period = selectedPlanningPeriod(month, mode);
  const current = planningMonth();
  const [currentYear, currentMonth] = current.split("-").map(Number);
  const next = currentMonth === 12 ? `${currentYear + 1}-01` : `${currentYear}-${monthNumber(currentMonth + 1)}`;
  const yearValid = /^20[0-9]{2}$/.test(year);
  const unsupportedPayrollMonth = payroll && month === "2000-01";
  const selectShortcut = (value: string) => {
    setYearTouched(false);
    onMonth(value);
  };
  return (
    <fieldset className={periodStyles.planningPeriodFields}>
      <legend className="sr-only">Período do planejamento</legend>
      <Field label="Tipo de período" hint={payroll ? "Começa no dia 21 do mês anterior e termina no dia 20 do mês escolhido." : undefined}>
        {id => (
          <select
            id={id}
            className={controlClass}
            value={mode}
            onChange={event => onMode(event.target.value === "PAYROLL_21_20" ? "PAYROLL_21_20" : "CALENDAR_MONTH")}
          >
            <option value="CALENDAR_MONTH">Mês civil</option>
            <option value="PAYROLL_21_20">Fechamento de folha (21 a 20)</option>
          </select>
        )}
      </Field>
      <div className={periodStyles.planningPeriodDates}>
        <Field
          label={payroll ? "Mês de fechamento" : "Mês"}
          error={unsupportedPayrollMonth ? "Para a folha de 2000, escolha fevereiro ou um mês posterior." : undefined}
        >
          {id => (
            <select id={id} required className={controlClass} value={monthOfYear ?? ""} onChange={event => onMonth(`${year}-${event.target.value}`)}>
              <option value="" disabled>
                Escolha o mês
              </option>
              {months.map((name, index) => (
                <option key={name} value={monthNumber(index + 1)}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Ano" error={yearTouched && !yearValid ? "Informe um ano de 2000 a 2099, com quatro dígitos." : undefined}>
          {id => (
            <input
              id={id}
              type="text"
              inputMode="numeric"
              pattern={yearPattern}
              maxLength={4}
              required
              className={controlClass}
              value={year}
              onFocus={() => setYearTouched(false)}
              onBlur={() => setYearTouched(true)}
              onChange={event => onMonth(`${event.target.value.replace(/[^0-9]/g, "").slice(0, 4)}-${monthOfYear ?? ""}`)}
            />
          )}
        </Field>
      </div>
      <div className={periodStyles.planningPeriodShortcuts}>
        <Button type="button" disabled={!selectedPlanningPeriod(current, mode)} onClick={() => selectShortcut(current)}>
          Mês atual
        </Button>
        <Button type="button" disabled={!selectedPlanningPeriod(next, mode)} onClick={() => selectShortcut(next)}>
          Próximo mês
        </Button>
      </div>
      <p className={`${textStyles.muted} ${periodStyles.planningPeriodPreview}`} aria-live="polite" aria-atomic="true">
        {period ? (
          <>
            Período:{" "}
            <strong>
              {displayDate(period.startDate)} a {displayDate(period.endDate)}
            </strong>
          </>
        ) : (
          "Escolha um mês e informe o ano para conferir as datas."
        )}
      </p>
    </fieldset>
  );
}
