import type { ReactNode } from "react";
import { ROSTER_COLOR_LEGEND } from "@/lib/escalas/presentation/roster-colors";
import type { buildEscalaSchedule } from "@/lib/escalas/presentation/presentation";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { VacationAdvisor } from "../absences/vacation-advisor";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { RosterProps } from "./roster-types";
import { Button } from "@/components/ui/button";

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
        <summary className={disclosureStyles.disclosureTrigger}>Legenda e calendário</summary>
        <div className={layoutStyles.stackSmall}>
          <p className="text-sm">{presentation.legend}</p>
          <p className={textStyles.muted}>{ROSTER_COLOR_LEGEND}</p>
          {hasHolidayWork && (
            <p className={textStyles.muted}>
              FE indica feriado fechado. ENC mostra trabalho com horas registradas; T indica trabalho confirmado, sem lançar horário.
            </p>
          )}
          <p className={textStyles.muted}>{presentation.calendarLabel}</p>
          {presentation.holidayNotes.length > 0 && <p className={textStyles.muted}>Feriados: {presentation.holidayNotes.join("; ")}</p>}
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
      <details className={disclosureStyles.disclosure} onToggle={event => setShiftSummaryOpen(event.currentTarget.open)}>
        <summary className={disclosureStyles.disclosureTrigger}>Turnos utilizados na escala</summary>
        {shiftSummary}
      </details>
      {presentation.excluded.length > 0 && (
        <details className="border-t border-app-border pt-3">
          <summary className={disclosureStyles.disclosureTrigger}>{presentation.excluded.length} colaborador(es) não incluído(s) — relação separada</summary>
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
                  <Button type="button" onClick={() => onReviewEmployee(employee.id)}>
                    Conferir colaborador
                  </Button>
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
