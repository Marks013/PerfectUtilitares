import { revertSaturdayClocks, withWeekdayClockOnSaturdays } from "../rest/saturday-clock";
import { operationalClosedHolidayDates } from "../calendar/calendar";
import { visibleDates } from "../dates";
import { planningWeeks } from "../calendar/planning-calendar";
import { applyBranchRestCalendar } from "../rest/rest-configuration";
import type { WorkbookClockOptions } from "./schedule-workbook-planning-rules";
import type { WorkbookHolidayRestRemoval } from "./schedule-workbook-holiday-rest";
import type { WorkbookIssue } from "./schedule-workbook-errors";
import { markingKey, markingsFromShift } from "../shift-catalog/domain";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaAssignment, EscalaInput } from "../types";
import { workbookBinding } from "./schedule-workbook-registration";
import { assignmentKey, type WorkbookRow } from "./schedule-workbook-row";

export type CatalogClock = { code: number | null; archived: boolean };
type ScheduleWorkbookStats = {
  people: number;
  restChanges: number;
  clockChanges: number;
  preserved: number;
  holidayRestRemovals?: number;
  fixed: { registration: string; days: string[] }[];
  legacyPrefix?: { cleared: number; protected: number; untouched?: number };
};

/** Estado compartilhado pelas linhas de um mesmo planejamento; só as linhas aceitas são gravadas nele. */
export function createWorkbookPlanContext(
  draft: EscalaInput,
  fileRows: WorkbookRow[],
  catalog: ReadonlyMap<string, CatalogClock>,
  preserveImplicitLocks: boolean,
  collected: WorkbookIssue[] | undefined,
  clockOptions: WorkbookClockOptions,
) {
  // The plan is made with one clock per person; the FPRE136 Saturday clock returns on the imported days.
  const input = revertSaturdayClocks(draft);
  const rows = withWeekdayClockOnSaturdays(input, fileRows);
  const effectiveCalendar = applyBranchRestCalendar(input);
  const dates = visibleDates(input),
    visible = new Set(dates);
  const fullWeeks = planningWeeks(input).filter(week => week.dates.length === 7 && week.dates.every(day => visible.has(day)));
  const activeWeeks = new Set(fullWeeks.flatMap(week => week.dates));
  const closed = new Set(effectiveCalendar.policy.closedDates),
    holidays = new Set(input.policy.holidayDates);
  const closedHolidays = operationalClosedHolidayDates(effectiveCalendar);
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day])),
    employees = new Map(input.employees.map(person => [person.id, person]));
  const bindingOf = (row: WorkbookRow) => employees.get(workbookBinding(input.employees, row.registration, row.dates, row.employeeId)?.id ?? "");
  const local = new Map<string, EscalaInput["shifts"]>();
  const legacyPaidClocks = new Map<string, Set<string>>();
  for (const shift of input.shifts) {
    const result = markingsFromShift(shift);
    if (!result.ok) {
      if (result.reason === "PAID_BREAK") {
        // Old exports had only clock pairs; do not reinterpret matching saved paid shifts as unpaid.
        const unpaidGeometry = markingsFromShift({
          segments: shift.segments.map(segment => (segment.kind === "PAID_BREAK" ? { ...segment, kind: "BREAK" } : segment)),
        });
        if (unpaidGeometry.ok) {
          const key = markingKey(unpaidGeometry.markings),
            ids = legacyPaidClocks.get(key) ?? new Set<string>();
          ids.add(shift.id);
          legacyPaidClocks.set(key, ids);
        }
      }
      continue;
    }
    const key = markingKey(result.markings);
    const list = local.get(key) ?? [];
    list.push(shift);
    local.set(key, list);
  }
  const missing = new Map<string, TurnoClockMarks>();
  const usedClocks = new Map<string, TurnoClockMarks>();
  const additionalShifts = new Map<string, EscalaInput["shifts"][number]>();
  const issues = collected ?? [];
  const markingWarnings: WorkbookIssue[] = [];
  // Retain the response shape for older clients; explicit workbook clocks now take priority.
  const manualClockChoices: { line: number; days: number }[] = [];
  const holidayRestRemovals: WorkbookHolidayRestRemoval[] = [];
  const acceptedRows: WorkbookRow[] = [];
  const stats: ScheduleWorkbookStats = { people: 0, fixed: [], restChanges: 0, clockChanges: 0, preserved: 0 };
  const protectedAssignment = (old: EscalaAssignment | undefined) => old && (old.locked || (preserveImplicitLocks && old.locked !== false));
  const shiftsById = new Map(input.shifts.map(shift => [shift.id, shift]));
  return {
    input,
    rows,
    dates,
    visible,
    fullWeeks,
    activeWeeks,
    closed,
    holidays,
    closedHolidays,
    saved,
    employees,
    bindingOf,
    local,
    legacyPaidClocks,
    missing,
    usedClocks,
    additionalShifts,
    issues,
    markingWarnings,
    manualClockChoices,
    holidayRestRemovals,
    acceptedRows,
    stats,
    protectedAssignment,
    shiftsById,
    catalog,
    clockOptions,
  };
}

export type WorkbookPlanContext = ReturnType<typeof createWorkbookPlanContext>;
