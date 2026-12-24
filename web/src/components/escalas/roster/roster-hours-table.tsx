import type { ReactNode } from "react";
import { holidayWorkKey } from "@/lib/escalas/holidays/holiday-work-hours";
import type { buildEscalaSchedule, EscalaExportMode } from "@/lib/escalas/presentation";
import type { EscalaAssignment, EscalaEmployee } from "@/lib/escalas/types";
import { buttonClass } from "../controls";
import hoursStyles from "./hours-table.module.css";
import tableStyles from "./roster-table.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { displayDate } from "../workspace/workspace-model";
import type { RosterDay } from "./roster-model";
import type { RosterProps, TrainingDays } from "./roster-types";
import type { RosterHolidayWork } from "./use-roster-holiday-work";

export function RosterHoursTable({
  mode,
  view,
  hoursDateField,
  displayedHours,
  currentDate,
  assignments,
  trainingDays,
  scheduleByEmployee,
  dateIndexes,
  holidayWork: { holidayEligible, holidayEntry, canOpenHoliday, canInspectHolidayRest, holidayCellAction },
  canEditDay,
  openEditor,
  scheduleStart,
  scheduleAction,
  hoursOnly,
  disabled,
  onReviewEmployee,
}: Pick<RosterProps, "mode" | "onReviewEmployee"> & {
  view: EscalaExportMode;
  hoursDateField: ReactNode;
  displayedHours: EscalaEmployee[];
  currentDate: string;
  assignments: ReadonlyMap<string, EscalaAssignment>;
  trainingDays: TrainingDays;
  scheduleByEmployee: ReadonlyMap<string, ReturnType<typeof buildEscalaSchedule>["people"][number]>;
  dateIndexes: ReadonlyMap<string, number>;
  holidayWork: RosterHolidayWork;
  canEditDay: (day: EscalaAssignment | undefined, date?: string) => boolean;
  openEditor: (day: RosterDay, origin: HTMLButtonElement) => void;
  scheduleStart: (employee: EscalaEmployee, preferred?: string) => string | undefined;
  scheduleAction: (employee: EscalaEmployee, preferred?: string) => ReactNode;
  hoursOnly: boolean;
  disabled: boolean;
}) {
  let lastHoursSector = "";
  return (
    <details aria-labelledby="escala-hours-title" className={disclosureStyles.disclosure} open={view === "hours" || undefined}>
      <summary id="escala-hours-title" className={disclosureStyles.disclosureTrigger}>
        Escala de horários
      </summary>
      <div className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
        {mode !== "hours" && hoursDateField}
        <p className={textStyles.muted}>
          Horários deste planejamento na data escolhida. Pausas, folgas, afastamentos, treinamentos e pessoas sem horário fixo não entram na contagem por hora.
        </p>
        {displayedHours.length > 0 && (
          <section
            className={hoursStyles.tableScroll}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the hours table independently.
            tabIndex={0}
            aria-label="Horários da equipe, com rolagem horizontal"
          >
            <table className={hoursStyles.hoursTable}>
              <caption className="sr-only">
                Horários da escala em {displayDate(currentDate)}. Usa os mesmos filtros de busca e setor da escala de folgas.
              </caption>
              <thead>
                <tr>
                  <th scope="col" style={{ background: "var(--app-input)", fontWeight: 700, zIndex: 2 }}>
                    Colaborador / função
                  </th>
                  <th scope="col" className="p-2">
                    Horário no dia
                  </th>
                  <th scope="col" className="p-2">
                    Intervalo
                  </th>
                  <th scope="col" className="p-2">
                    Total / situação
                  </th>
                </tr>
              </thead>
              <tbody>
                {displayedHours.flatMap(employee => {
                  const heading = employee.sector !== lastHoursSector;
                  lastHoursSector = employee.sector;
                  const cell = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(currentDate) ?? -1];
                  const training = trainingDays.get(`${employee.id}:${currentDate}`);
                  const workingAway = training && (training.day.kind === "WORK" || training.day.kind === "DUTY");
                  const unavailable = cell?.outside || cell?.code === "FE" || cell?.code === "FE*";
                  const holiday = canOpenHoliday(employee.id, currentDate);
                  const holidayRest = canInspectHolidayRest(assignments.get(`${employee.id}:${currentDate}`));
                  const record = holidayEntry(employee.id, currentDate);
                  const action = canEditDay(assignments.get(`${employee.id}:${currentDate}`), currentDate) ? "Editar dia" : "Consultar dia";
                  return [
                    ...(heading
                      ? [
                          <tr key={`hours-sector-${employee.sector}`}>
                            <th scope="rowgroup" colSpan={4} className={tableStyles.sectorHeading}>
                              {employee.sector || "Sem setor informado"}
                            </th>
                          </tr>,
                        ]
                      : []),
                    <tr key={employee.id} className="border-t border-app-border">
                      <th scope="row">
                        <span className={tableStyles.personIdentity} title={employee.name}>
                          {employee.registration} - {employee.name}
                        </span>
                        <span className="block text-xs">{employee.role}</span>
                        {!training && (
                          <div className={layoutStyles.mainActions}>
                            {scheduleAction(employee, currentDate)}
                            {(!unavailable || holiday || holidayRest) && (
                              <button
                                type="button"
                                className={buttonClass}
                                onClick={event => openEditor({ employeeId: employee.id, date: currentDate }, event.currentTarget)}
                              >
                                {holidayRest
                                  ? "Conferir feriado e exceção de folga"
                                  : holiday
                                    ? holidayCellAction(holidayEligible.get(holidayWorkKey(employee.id, currentDate)), currentDate, record)
                                    : action}
                                <span className="sr-only">
                                  {" "}
                                  · {employee.name}, {displayDate(currentDate)}
                                </span>
                              </button>
                            )}
                            {hoursOnly && !disabled && onReviewEmployee && !scheduleStart(employee, currentDate) && (
                              <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>
                                Conferir horários do colaborador
                              </button>
                            )}
                          </div>
                        )}
                      </th>
                      {workingAway ? (
                        <td className="p-2" colSpan={3}>
                          Em treinamento na filial {training.branchCode}
                        </td>
                      ) : (
                        <>
                          <td className="p-2">{cell?.shiftId ? cell.schedule : (cell?.description ?? "Dia ainda sem definição")}</td>
                          <td className="p-2">{cell?.interval}</td>
                          <td className="p-2">
                            <span className="block">
                              {cell?.daily} · {cell?.code}
                            </span>
                          </td>
                        </>
                      )}
                    </tr>,
                  ];
                })}
              </tbody>
            </table>
          </section>
        )}
      </div>
    </details>
  );
}
