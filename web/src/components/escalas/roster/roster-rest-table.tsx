import type { ReactNode } from "react";
import { hasFpre136FortyHourWeek } from "@/lib/escalas/imports/fpre136-schedule";
import { dayOfWeek, escalaDuration } from "@/lib/escalas/dates";
import { holidayWorkKey } from "@/lib/escalas/holidays/holiday-work-hours";
import { holidayLabel } from "@/lib/escalas/calendar/calendar";
import { payrollJourneyLabel } from "@/lib/escalas/hours/journey";
import { rosterCellColors } from "@/lib/escalas/presentation/roster-colors";
import type { manualCalendarProtection } from "@/lib/escalas/roster/manual-roster-edit";
import { assignmentPresentation, type buildEscalaSchedule, type escalaShiftCodes } from "@/lib/escalas/presentation/presentation";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaValidation } from "@/lib/escalas/types";
import tableStyles from "./roster-table.module.css";
import textStyles from "../styles/text.module.css";
import { clock, displayDate, WEEKDAYS } from "../workspace/workspace-model";
import { canSelectRosterBulkDay } from "./roster-bulk-model";
import { RosterClockSummary } from "./roster-clock-summary";
import type { useRosterKeyboard } from "./roster-keyboard";
import type { RosterDay } from "./roster-model";
import type { BulkSelection, TrainingDays } from "./roster-types";
import type { RosterHolidayWork } from "./use-roster-holiday-work";
import { Button } from "@/components/ui/button";

export function RosterRestTable({
  input,
  validation,
  calendar,
  restDates,
  displayed,
  assignments,
  trainingDays,
  codes,
  scheduleByEmployee,
  dateIndexes,
  scheduleAction,
  canConsultVacation,
  vacationOrigin,
  setVacationEmployeeId,
  holidayWork: { holidayEligible, holidayEntry, canOpenHoliday, canInspectHolidayRest, holidayCellAction },
  bulk,
  toggleBulkDay,
  openEditor,
  canEditDay,
  selected,
  visible,
  protectedDates,
  managedTeam,
  administrative,
}: {
  input: EscalaInput;
  validation: EscalaValidation | null;
  calendar: ReturnType<typeof useRosterKeyboard>;
  restDates: string[];
  displayed: EscalaEmployee[];
  assignments: ReadonlyMap<string, EscalaAssignment>;
  trainingDays: TrainingDays;
  codes: ReturnType<typeof escalaShiftCodes>;
  scheduleByEmployee: ReadonlyMap<string, ReturnType<typeof buildEscalaSchedule>["people"][number]>;
  dateIndexes: ReadonlyMap<string, number>;
  scheduleAction: (employee: EscalaEmployee, preferred?: string) => ReactNode;
  canConsultVacation: boolean;
  vacationOrigin: { current: HTMLButtonElement | null };
  setVacationEmployeeId: (employeeId: string | null) => void;
  holidayWork: RosterHolidayWork;
  bulk: BulkSelection | null;
  toggleBulkDay: (person: EscalaEmployee, date: string, assignment?: EscalaAssignment) => void;
  openEditor: (day: RosterDay, origin: HTMLButtonElement) => void;
  canEditDay: (day: EscalaAssignment | undefined, date?: string) => boolean;
  selected: RosterDay | null;
  visible: Set<string>;
  protectedDates: ReturnType<typeof manualCalendarProtection>;
  managedTeam: boolean;
  administrative: boolean;
}) {
  let lastSector = "";
  return (
    <>
      <h3 className={textStyles.sectionTitle}>Escala de folgas</h3>
      <p className={textStyles.muted}>Na grade, use as setas para mudar de dia ou pessoa e Enter para abrir o dia.</p>
      <section
        ref={calendar.ref}
        className={tableStyles.rosterScroll}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The monthly table must remain keyboard-scrollable in read-only mode.
        tabIndex={0}
        aria-label="Grade mensal da equipe, com rolagem horizontal e vertical"
      >
        <table className={`${tableStyles.rosterTable} ui-roster-table`}>
          <caption className="sr-only">Filial {input.branchCode}. Período exibido. Legenda da grade abaixo da tabela.</caption>
          <thead className={tableStyles.tableHead}>
            <tr className={tableStyles.headerRow}>
              <th scope="col" className={tableStyles.nameHeading}>
                Colaborador
              </th>
              {restDates.map(date => (
                <th key={date} scope="col" className={tableStyles.dayHeading} data-sunday={dayOfWeek(date) === 6}>
                  <span className="block">{date.slice(8)}</span>
                  <span className="block text-xs font-normal">{WEEKDAYS[dayOfWeek(date)]}</span>
                  {holidayLabel(input, date) && (
                    <span className="block text-xs" title={holidayLabel(input, date)}>
                      <span aria-hidden="true">Feriado{input.policy.closedDates.includes(date) ? " · fechado" : ""}</span>
                      <span className="sr-only">
                        {holidayLabel(input, date)}
                        {input.policy.closedDates.includes(date) ? ", loja fechada" : ""}
                      </span>
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayed.flatMap(employee => {
              const heading = employee.sector !== lastSector;
              lastSector = employee.sector;
              const summary = validation?.summaries.find(item => item.employeeId === employee.id);
              return [
                ...(heading
                  ? [
                      <tr key={`sector-${employee.sector}`}>
                        <th scope="rowgroup" colSpan={restDates.length + 1} className={tableStyles.sectorHeading}>
                          <span className={tableStyles.sectorName}>{employee.sector || "Sem setor informado"}</span>
                        </th>
                      </tr>,
                    ]
                  : []),
                <tr key={employee.id}>
                  <th scope="row" className={tableStyles.nameCell}>
                    <span className={tableStyles.personIdentity} title={employee.name}>
                      {employee.registration} - {employee.name}
                    </span>
                    <details className={tableStyles.rosterFacts}>
                      <summary aria-label={`Horários e opções de ${employee.name}`}>Horários e opções</summary>
                      <strong className="block whitespace-normal">{employee.name}</strong>
                      <span className="block text-xs font-normal text-app-muted">{employee.role}</span>
                      <span className="block text-xs font-normal text-app-muted">
                        {employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING"
                          ? "Folgas planejadas · sem horário fixo"
                          : hasFpre136FortyHourWeek(employee)
                            ? "40h por semana · 8h por dia"
                            : employee.simulationDailyMinutes !== undefined
                              ? `${clock(employee.simulationDailyMinutes)} por dia · horário reduzido mantido${employee.journey ? "" : ` · ${payrollJourneyLabel(employee) ?? "jornada parcial"}`}`
                              : `${employee.weeklyHours}h por semana`}
                      </span>
                      <RosterClockSummary person={scheduleByEmployee.get(employee.id)} />
                      {employee.sourceSchedule && (
                        <details className="font-normal">
                          <summary className="min-h-11 cursor-pointer py-1 text-xs">Horário importado</summary>
                          <p className="max-w-64 whitespace-normal text-xs">
                            {employee.sourceSchedule.code} · {employee.sourceSchedule.description}
                            <br />
                            {employee.sourceSchedule.weekday}
                          </p>
                        </details>
                      )}
                      {summary && (
                        <span className="block text-xs font-normal">
                          {summary.workDays} dias trabalhados · {summary.offDays} folgas
                          {!!summary.holidayOffDays && (
                            <span className="block">
                              {summary.offDays - summary.holidayOffDays} comuns · {summary.holidayOffDays} em feriado
                            </span>
                          )}
                        </span>
                      )}
                      {employee.planningEnabled === false && (
                        <span className="block text-xs font-normal text-app-danger-text">
                          Não incluído · {employee.planningExclusionReason || "Conferência necessária"}
                        </span>
                      )}
                      {scheduleAction(employee)}
                      {canConsultVacation && (
                        <Button
                          variant="plain"
                          type="button"
                          className={tableStyles.vacationAction}
                          aria-haspopup="dialog"
                          aria-label={`Consultar início de férias de ${employee.name}`}
                          onClick={event => {
                            vacationOrigin.current = event.currentTarget;
                            setVacationEmployeeId(employee.id);
                          }}
                        >
                          Consultar início de férias
                        </Button>
                      )}
                    </details>
                  </th>
                  {restDates.map(date => {
                    const assignment = assignments.get(`${employee.id}:${date}`);
                    const training = trainingDays.get(`${employee.id}:${date}`);
                    if (training && (training.day.kind === "WORK" || training.day.kind === "DUTY"))
                      return (
                        <td key={date} className={tableStyles.dayCell}>
                          <span className={tableStyles.inactiveCell} title={`Treinamento na filial ${training.branchCode} · ${training.day.clockLabel ?? ""}`}>
                            <span aria-hidden="true">TR</span>
                            <span className="sr-only">
                              {employee.name}, {displayDate(date)}: treinamento na filial {training.branchCode}.
                            </span>
                          </span>
                        </td>
                      );
                    const label = assignmentPresentation(employee, date, assignment, codes);
                    const code = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(date) ?? -1]?.restCode ?? label.code;
                    const mixedHours = code === "T8h" ? 8 : code === "T9h" ? 9 : undefined;
                    const description = mixedHours ? `${label.description}, ${mixedHours} horas de trabalho` : label.description;
                    const holiday = !bulk && canOpenHoliday(employee.id, date);
                    const holidayRest = !bulk && canInspectHolidayRest(assignment);
                    const approvedHolidayRest = assignment?.holidayRestApproved === true;
                    const holidayRecord = holiday ? holidayEntry(employee.id, date) : undefined;
                    const category = holidayRecord?.category === "ENC" ? "ENC" : "T";
                    const holidayDuration = holidayRecord?.workedMinutes != null ? escalaDuration(holidayRecord.workedMinutes) : undefined;
                    const inactive = (employee.activeFrom && date < employee.activeFrom) || (employee.activeUntil && date > employee.activeUntil);
                    const pressed = Boolean(bulk && bulk.employeeId === employee.id && bulk.dates.includes(date));
                    const unavailableInBulk = Boolean(
                      bulk &&
                        (bulk.review ||
                          (bulk.employeeId && bulk.employeeId !== employee.id) ||
                          !canSelectRosterBulkDay({
                            input,
                            person: employee,
                            date,
                            assignment,
                            mode: bulk.mode,
                            visible,
                            protectedDates,
                            managed: managedTeam,
                            administrative,
                          })),
                    );
                    const action = bulk
                      ? unavailableInBulk
                        ? "Indisponível nesta seleção"
                        : "Selecionar para marcação em lote"
                      : holidayRest
                        ? "Conferir feriado e exceção de folga"
                        : holiday
                          ? holidayCellAction(holidayEligible.get(holidayWorkKey(employee.id, date)), date, holidayRecord)
                          : canEditDay(assignment, date)
                            ? "Editar dia"
                            : "Consultar dia";
                    const displayedCode = holiday && !approvedHolidayRest ? "FE" : code;
                    const displayedDescription = holiday && !approvedHolidayRest ? "feriado fechado" : description;
                    const colors = rosterCellColors(holiday && !approvedHolidayRest ? "FE" : label.code, approvedHolidayRest);
                    return (
                      <td key={date} className={tableStyles.dayCell}>
                        {employee.planningEnabled === false || inactive || training || (assignment?.kind === "HOLIDAY" && !holiday && !holidayRest) ? (
                          <span className={tableStyles.inactiveCell} style={colors} title={label.description}>
                            <span aria-hidden="true">{code}</span>
                            <span className="sr-only">
                              {employee.name}, {displayDate(date)}: {label.description}
                            </span>
                          </span>
                        ) : (
                          <Button
                            variant="plain"
                            type="button"
                            data-roster-day={date}
                            tabIndex={-1}
                            onKeyDown={calendar.move}
                            onFocus={event => calendar.select(event.currentTarget)}
                            disabled={unavailableInBulk}
                            onClick={event => {
                              if (bulk) toggleBulkDay(employee, date, assignment);
                              else openEditor({ employeeId: employee.id, date }, event.currentTarget);
                            }}
                            className={tableStyles.cellButton}
                            style={colors}
                            data-kind={assignment?.kind ?? "PENDING"}
                            data-code={holiday ? displayedCode : label.code}
                            data-locked={Boolean(assignment?.locked)}
                            title={holiday ? action : description}
                            aria-expanded={bulk ? undefined : selected?.employeeId === employee.id && selected.date === date}
                            aria-pressed={bulk ? pressed : undefined}
                            aria-label={`${employee.name}, ${displayDate(date)}: ${displayedDescription}${holidayRecord ? `, ${category} ${holidayDuration ?? "trabalho registrado"}` : ""}${assignment?.locked ? ", bloqueado" : ""}. ${action}`}
                          >
                            <span>
                              {pressed ? "✓ " : ""}
                              {displayedCode}
                            </span>
                            {holidayRecord ? (
                              <span className="block text-xs">
                                {category}
                                {holidayDuration ? ` · ${holidayDuration}` : ""}
                              </span>
                            ) : (
                              assignment?.locked && (
                                <span className="block text-xs" aria-hidden="true">
                                  fixo
                                </span>
                              )
                            )}
                          </Button>
                        )}
                      </td>
                    );
                  })}
                </tr>,
              ];
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}
