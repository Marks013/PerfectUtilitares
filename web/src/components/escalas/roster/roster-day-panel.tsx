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
import type { RosterAbsences, RosterHolidays, RosterPermissions } from "./roster-types";
import type { RosterHolidayWork } from "./use-roster-holiday-work";
import { Button } from "@/components/ui/button";

/** Painel aberto abaixo da grade para o dia escolhido: feriado fechado ou edição da marcação. */
export function RosterDayPanel({
  input,
  dates,
  selection: {
    day: selected,
    employee: selectedEmployee,
    assignment: selectedAssignment,
    holidayRest: selectedHolidayRest,
    scheduleStart: selectedScheduleStart,
    canSwap: canSwapSelected,
  },
  holiday: {
    work: { holidayScope, recordHolidayEntry, holidayEntry, selectedHolidayWork },
    editorKey: holidayEditorKey,
    heading: holidayHeading,
    workspaceId,
    revision,
    hoursEditDisabled: holidayHoursEditDisabled,
    changeClosedRest: changeClosedHolidayRest,
  },
  permissions: {
    disabled,
    published,
    workforceSyncRequired,
    canUnlock,
    canSetFixedRest,
    managedTeam,
    canEditRosterDays,
    dayEditReason,
    administrative,
    swapDisabled,
  },
  absences: { dedicated: dedicatedAbsences, canEdit: editAbsence, legacyDays: legacyAbsenceDays, change: changeAbsence, onGlobalChanged: globalAbsenceChanged },
  actions: { openSchedule, closeEditor, apply },
}: {
  input: EscalaInput;
  dates: string[];
  selection: {
    day: RosterDay | null;
    employee: EscalaEmployee | undefined;
    assignment: EscalaAssignment | undefined;
    holidayRest: boolean | null;
    scheduleStart: string | undefined;
    canSwap: boolean;
  };
  holiday: Pick<RosterHolidays, "workspaceId" | "revision" | "hoursEditDisabled" | "changeClosedRest"> & {
    work: RosterHolidayWork;
    editorKey: string;
    heading: RefObject<HTMLHeadingElement | null>;
  };
  permissions: Pick<RosterPermissions, "canUnlock" | "canSetFixedRest"> & {
    disabled: boolean;
    published: boolean;
    workforceSyncRequired: boolean;
    managedTeam: boolean;
    canEditRosterDays: boolean;
    dayEditReason: string | undefined;
    administrative: boolean;
    swapDisabled: boolean | undefined;
  };
  absences: Pick<RosterAbsences, "legacyDays" | "change"> & {
    dedicated: boolean;
    canEdit: boolean;
    onGlobalChanged: ((message: string) => void) | undefined;
  };
  actions: {
    openSchedule: (employee: EscalaEmployee, date: string) => void;
    closeEditor: () => void;
    apply: (next: EscalaInput) => void;
  };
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
            onSaved={entry => recordHolidayEntry(holidayWorkKey(selected.employeeId, selected.date), entry)}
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
