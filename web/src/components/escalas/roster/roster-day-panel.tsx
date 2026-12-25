import type { RefObject } from "react";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { panelClass } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { RosterCellAbsence } from "../absences/roster-cell-absence";
import { HolidayWorkHours } from "../holidays/holiday-work-hours";
import { holidayWorkKey } from "@/lib/escalas/holidays/holiday-work-hours";
import { FIXED_WEEKEND_HOLIDAY_REST_MESSAGE, ignoresHolidayRestApproval } from "@/lib/escalas/holidays/holiday-rest-approval";
import { displayDate } from "../workspace/workspace-model";
import { CellEditor, SwapEditor } from "./roster-editor";
import type { RosterDay } from "./roster-model";
import type { RosterProps } from "./roster-types";
import type { RosterHolidayWork } from "./use-roster-holiday-work";
import { Button } from "@/components/ui/button";

/** Painel aberto abaixo da grade para o dia escolhido: feriado fechado ou edição da marcação. */
export function RosterDayPanel({
  input,
  dates,
  selected,
  selectedEmployee,
  selectedAssignment,
  selectedHolidayRest,
  selectedScheduleStart,
  holidayWork: { holidayScope, setHolidayData, holidayEntry, selectedHolidayWork },
  holidayEditorKey,
  holidayHeading,
  workspaceId,
  revision,
  disabled,
  published,
  workforceSyncRequired,
  holidayHoursEditDisabled,
  changeClosedHolidayRest,
  canUnlock,
  canSetFixedRest,
  managedTeam,
  canEditRosterDays,
  dayEditReason,
  swapDisabled,
  dedicatedAbsences,
  editAbsence,
  administrative,
  legacyAbsenceDays,
  changeAbsence,
  globalAbsenceChanged,
  canSwapSelected,
  openSchedule,
  closeEditor,
  apply,
}: Pick<
  RosterProps,
  | "workspaceId"
  | "revision"
  | "disabled"
  | "holidayHoursEditDisabled"
  | "changeClosedHolidayRest"
  | "canUnlock"
  | "canSetFixedRest"
  | "swapDisabled"
  | "legacyAbsenceDays"
  | "changeAbsence"
> & {
  input: EscalaInput;
  dates: string[];
  selected: RosterDay | null;
  selectedEmployee: EscalaEmployee | undefined;
  selectedAssignment: EscalaAssignment | undefined;
  selectedHolidayRest: boolean | null;
  selectedScheduleStart: string | undefined;
  holidayWork: RosterHolidayWork;
  holidayEditorKey: string;
  holidayHeading: RefObject<HTMLHeadingElement | null>;
  published: boolean;
  workforceSyncRequired: boolean;
  managedTeam: boolean;
  canEditRosterDays: boolean;
  dayEditReason: string | undefined;
  dedicatedAbsences: boolean;
  editAbsence: boolean;
  administrative: boolean;
  globalAbsenceChanged: ((message: string) => void) | undefined;
  canSwapSelected: boolean;
  openSchedule: (employee: EscalaEmployee, date: string) => void;
  closeEditor: () => void;
  apply: (next: EscalaInput) => void;
}) {
  return selected && selectedEmployee && workspaceId && revision && holidayEditorKey ? (
    <div className={`${panelClass} ${layoutStyles.stackSmall}`}>
      <h3 className={textStyles.sectionTitle} ref={holidayHeading} tabIndex={-1}>
        Feriado fechado · {selectedEmployee.name} · {displayDate(selected.date)}
      </h3>
      {selectedHolidayRest && (
        <div className={layoutStyles.stackSmall}>
          <p className={textStyles.muted}>
            {ignoresHolidayRestApproval(input, selected.date)
              ? FIXED_WEEKEND_HOLIDAY_REST_MESSAGE
              : selectedAssignment?.holidayRestApproved
                ? "Folga aceita neste feriado para esta pessoa."
                : "Você pode aceitar a folga neste feriado apenas para esta pessoa. A loja continua fechada e nenhuma hora trabalhada será lançada."}
          </p>
          {holidayEntry(selected.employeeId, selected.date) ? (
            <p role="status" className={textStyles.muted}>
              Remova o lançamento de trabalho deste feriado antes de aceitar a folga.
            </p>
          ) : (
            (holidayHoursEditDisabled || workforceSyncRequired) && (
              <p role="status" className={textStyles.muted}>
                Confira a revisão salva e conclua as alterações pendentes antes de mudar a exceção de folga.
              </p>
            )
          )}
          {(selectedAssignment?.holidayRestApproved || !ignoresHolidayRestApproval(input, selected.date)) && (
            <Button
              type="button"
              disabled={disabled || holidayHoursEditDisabled || workforceSyncRequired || Boolean(holidayEntry(selected.employeeId, selected.date))}
              onClick={() =>
                changeClosedHolidayRest?.({
                  employeeId: selected.employeeId,
                  date: selected.date,
                  approved: !selectedAssignment?.holidayRestApproved,
                })
              }
            >
              {selectedAssignment?.holidayRestApproved ? "Retirar exceção de folga" : "Aceitar folga neste feriado"}
            </Button>
          )}
        </div>
      )}
      {selectedHolidayWork &&
        (!published && holidayHoursEditDisabled ? (
          <p role="status" className={textStyles.muted}>
            Salve as alterações da grade antes de lançar as horas do feriado.
          </p>
        ) : (
          <HolidayWorkHours
            key={`${holidayScope}:${selected.employeeId}:${selected.date}`}
            workspaceId={workspaceId}
            revision={revision}
            employeeId={selected.employeeId}
            date={selected.date}
            onSaved={entry => {
              const key = holidayWorkKey(selected.employeeId, selected.date);
              setHolidayData(previous => {
                const current = previous?.scope === holidayScope ? previous : undefined;
                const values = new Map(current?.values);
                const saved = new Map(current?.saved);
                saved.set(key, entry);
                if (entry === null) values.delete(key);
                else values.set(key, entry);
                return {
                  scope: holidayScope,
                  values,
                  saved,
                  denied: current?.denied ?? new Set(),
                };
              });
            }}
          />
        ))}
      <Button type="button" onClick={closeEditor}>
        Voltar à grade
      </Button>
    </div>
  ) : (
    selected && selectedEmployee && (
      <div className={layoutStyles.stackSmall}>
        <CellEditor
          key={`${selected.employeeId}:${selected.date}:${selectedAssignment?.locked}`}
          employee={selectedEmployee}
          date={selected.date}
          assignment={selectedAssignment}
          input={input}
          canUnlock={canUnlock}
          canSetFixedRest={canSetFixedRest}
          managedTeam={managedTeam}
          readOnly={!canEditRosterDays}
          dayEditReason={dayEditReason}
          editScheduleDisabled={swapDisabled}
          dedicatedAbsences={dedicatedAbsences}
          onEditSchedule={selectedScheduleStart === selected.date ? () => openSchedule(selectedEmployee, selected.date) : undefined}
          onCancel={closeEditor}
          onApply={apply}
        />
        {editAbsence && (
          <RosterCellAbsence
            key={`${input.branchCode}:${selected.employeeId}:${selected.date}`}
            input={input}
            person={selectedEmployee}
            date={selected.date}
            assignment={selectedAssignment}
            administrator={administrative}
            managed={managedTeam}
            legacyDays={legacyAbsenceDays}
            onLocalChange={changeAbsence}
            onGlobalChange={globalAbsenceChanged}
          />
        )}
        {canSwapSelected && <SwapEditor key={`${selected.employeeId}:${selected.date}`} input={input} first={selected} dates={dates} onApply={apply} />}
      </div>
    )
  );
}
