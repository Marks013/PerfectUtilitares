import { type EscalaPeriodMode, planningPeriodForMonth } from "@/lib/escalas/planning-calendar";
import { controlClass, Field } from "./controls";
import { displayDate } from "./workspace-model";
import styles from "./escalas.module.css";

export function selectedPlanningPeriod(month: string, mode: EscalaPeriodMode) {
  if (!month) return;
  try { return planningPeriodForMonth(month, mode); }
  catch { /* Invalid or unsupported date selections stay outside requests. */ }
}

export function PlanningPeriodFields({ mode, month, monthLabel, onMode, onMonth }: {
  mode: EscalaPeriodMode; month: string; monthLabel: string;
  onMode: (mode: EscalaPeriodMode) => void; onMonth: (month: string) => void;
}) {
  const payroll = mode === "PAYROLL_21_20";
  const period = selectedPlanningPeriod(month, mode);
  return <>
    <Field label="Tipo de período">{id => <select id={id} className={controlClass} value={mode}
      onChange={event => onMode(event.target.value === "PAYROLL_21_20" ? "PAYROLL_21_20" : "CALENDAR_MONTH")}>
      <option value="CALENDAR_MONTH">Mês civil</option>
      <option value="PAYROLL_21_20">Fechamento de folha (21 a 20)</option>
    </select>}</Field>
    <Field label={payroll ? "Mês de fechamento" : monthLabel} hint={payroll ? "O período começa no dia 21 do mês anterior." : undefined}>
      {id => <input id={id} type="month" required min={payroll ? "2000-02" : "2000-01"} max="2099-12" className={controlClass}
        value={month} onChange={event => onMonth(event.target.value)} />}
    </Field>
    <p className={styles.muted} aria-live="polite">{period && <strong>{displayDate(period.startDate)} a {displayDate(period.endDate)}</strong>}</p>
  </>;
}
