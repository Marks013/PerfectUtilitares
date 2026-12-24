import type { ReactNode } from "react";
import { ROSTER_COLOR_LEGEND } from "@/lib/escalas/presentation/roster-colors";
import type { buildEscalaSchedule } from "@/lib/escalas/presentation/presentation";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { VacationAdvisor } from "../absences/vacation-advisor";
import { buttonClass } from "../controls";
import styles from "../escalas.module.css";
import type { RosterProps } from "./roster-types";

/** Conteúdo abaixo da grade: legenda, consulta de férias, turnos utilizados e não incluídos. */
export function RosterAppendix({
  input,
  presentation,
  hasHolidayWork,
  vacationEmployee,
  vacationOrigin,
  setVacationEmployeeId,
  restDates,
  setShiftSummaryOpen,
  shiftSummary,
  onReviewEmployee,
}: Pick<RosterProps, "onReviewEmployee"> & {
  input: EscalaInput;
  presentation: ReturnType<typeof buildEscalaSchedule>;
  hasHolidayWork: boolean;
  vacationEmployee: EscalaEmployee | undefined;
  vacationOrigin: { readonly current: HTMLButtonElement | null };
  setVacationEmployeeId: (employeeId: string | null) => void;
  restDates: string[];
  setShiftSummaryOpen: (open: boolean) => void;
  shiftSummary: ReactNode;
}) {
  return (
    <>
      <details>
        <summary className={styles.disclosureTrigger}>Legenda e calendário</summary>
        <div className={styles.stackSmall}>
          <p className="text-sm">{presentation.legend}</p>
          <p className={styles.muted}>{ROSTER_COLOR_LEGEND}</p>
          {hasHolidayWork && (
            <p className={styles.muted}>
              FE indica feriado fechado. ENC mostra trabalho com horas registradas; T indica trabalho confirmado, sem lançar horário.
            </p>
          )}
          <p className={styles.muted}>{presentation.calendarLabel}</p>
          {presentation.holidayNotes.length > 0 && <p className={styles.muted}>Feriados: {presentation.holidayNotes.join("; ")}</p>}
        </div>
      </details>
      {vacationEmployee && (
        <VacationAdvisor
          key={vacationEmployee.id}
          input={input}
          employee={vacationEmployee}
          initialDate={restDates[0]}
          onClose={() => {
            setVacationEmployeeId(null);
            vacationOrigin.current?.focus();
          }}
        />
      )}
      <details className={styles.disclosure} onToggle={event => setShiftSummaryOpen(event.currentTarget.open)}>
        <summary className={styles.disclosureTrigger}>Turnos utilizados na escala</summary>
        {shiftSummary}
      </details>
      {presentation.excluded.length > 0 && (
        <details className="border-t border-app-border pt-3">
          <summary className={styles.disclosureTrigger}>{presentation.excluded.length} colaborador(es) não incluído(s) — relação separada</summary>
          <ul className="space-y-3 text-sm">
            {presentation.excluded.map(({ employee, code, reason, guidance }) => (
              <li key={employee.id}>
                <p>
                  <strong>
                    {code} · {employee.registration} · {employee.name}
                  </strong>{" "}
                  · {employee.role} · {employee.sector}
                </p>
                <p>Motivo: {reason}</p>
                <p>{guidance}</p>
                {onReviewEmployee && (
                  <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>
                    Conferir colaborador
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-xs text-app-muted">
        As sugestões em massa consideram todos os colaboradores incluídos da filial, inclusive os ocultos pelos filtros. Os dias técnicos adjacentes continuam
        sendo conferidos, sem entrar nos totais mensais.
      </p>
    </>
  );
}
