import { restoreSaturdayClocks } from "../rest/saturday-clock";
import { generationScenarioBasis } from "../hours/hours-reference";
import { isLegacyWorkbookDate } from "../validation/labor-rules";
import { isDecember2026Cutover, isPayrollPeriod } from "../calendar/planning-calendar";
import { clearImportedLegacyPrefix, type WorkbookClockOptions } from "./schedule-workbook-planning-rules";
import { collectRowError, workbookIssuesError, type WorkbookIssue } from "./schedule-workbook-errors";
import { markingKey } from "../shift-catalog/domain";
import { materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaInput } from "../types";
import { assignmentKey, type WorkbookRow } from "./schedule-workbook-row";
import { createWorkbookPlanContext, type CatalogClock } from "./schedule-workbook-plan-context";
import { planWorkbookRow } from "./schedule-workbook-plan-row";
export { ScheduleWorkbookContentError, workbookIssuesError } from "./schedule-workbook-errors";
export { readScheduleWorkbook } from "./schedule-workbook-reading";

export function planScheduleWorkbook(
  draft: EscalaInput,
  fileRows: WorkbookRow[],
  catalog: ReadonlyMap<string, CatalogClock>,
  preserveImplicitLocks = false,
  collected?: WorkbookIssue[],
  _replaceManualClockLines: ReadonlySet<number> = new Set(),
  clockOptions: WorkbookClockOptions = {},
) {
  const context = createWorkbookPlanContext(draft, fileRows, catalog, preserveImplicitLocks, collected, clockOptions);
  const {
    input,
    rows,
    saved,
    employees,
    bindingOf,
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
  } = context;
  for (const row of rows) {
    try {
      planWorkbookRow(context, row);
    } catch (error) {
      collectRowError(error, issues, row.line);
    }
  }
  if (!collected && issues.length) throw workbookIssuesError({ issues });
  const onlyTraining = acceptedRows.length > 0 && acceptedRows.every(row => row.training?.only);
  if (onlyTraining)
    return {
      input: draft,
      stats,
      missing: [...missing.values()],
      usedClocks,
      acceptedRows,
      markingWarnings,
      manualClockChoices,
      holidayRestRemovals,
      onlyTraining,
    };
  const importedDates = rows[0]?.dates;
  const transition = isDecember2026Cutover(input);
  const includesLegacyDecember = !isPayrollPeriod(input) && importedDates?.some(isLegacyWorkbookDate);
  const onlyNewPeriod = transition && importedDates !== undefined && importedDates.length > 0 && !includesLegacyDecember;
  const retainsTrainingScope = importedDates && (input.trainingTransfers ?? []).some(link => link.days.some(day => !importedDates.includes(day.date)));
  const clearsLegacyPrefix =
    !retainsTrainingScope && !issues.length && onlyNewPeriod && importedDates.length === 19 && rows.every(row => row.omitsLegacyPrefix === true);
  if (clearsLegacyPrefix) {
    const importedPeople = new Set(
      acceptedRows.flatMap(row => {
        const person = bindingOf(row);
        return person && !row.training?.only ? [person.id] : [];
      }),
    );
    stats.legacyPrefix = clearImportedLegacyPrefix(saved, importedPeople, protectedAssignment);
  }
  const next = materializeManualShiftOverrides({
    ...input,
    // A full-month import is still an imported grid. Keep the same precedence
    // over personal defaults as a partial import, including when it is published.
    scheduleWorkbookDates: retainsTrainingScope ? input.scheduleWorkbookDates : importedDates && [...importedDates],
    scheduleWorkbookLegacyPrefixOmitted: retainsTrainingScope
      ? input.scheduleWorkbookLegacyPrefixOmitted
      : clearsLegacyPrefix || (onlyNewPeriod && input.scheduleWorkbookLegacyPrefixOmitted)
        ? true
        : undefined,
    shifts: [...input.shifts, ...additionalShifts.values()],
    employees: input.employees.map(person => employees.get(person.id) ?? person),
    assignments: [...saved.values()],
    needsRegeneration: false,
    coverageBasis: undefined,
  });
  const imported = new Set(
    acceptedRows.flatMap(row => {
      const person = bindingOf(row);
      return person ? row.dates.map(date => `${person.id}\0${date}`) : [];
    }),
  );
  const output = restoreSaturdayClocks(draft, next, day => !imported.has(assignmentKey(day)));
  return {
    input: { ...output, generationBasis: generationScenarioBasis(output) },
    stats,
    missing: [...missing.values()],
    usedClocks,
    acceptedRows,
    markingWarnings,
    manualClockChoices,
    holidayRestRemovals,
    onlyTraining,
  };
}

export function workbookClockKeys(rows: WorkbookRow[]) {
  const unique = new Map<string, TurnoClockMarks>();
  for (const row of rows) for (const marks of row.clocks.values()) unique.set(markingKey(marks), marks);
  return unique;
}

export { bindWorkbookCatalog } from "./schedule-workbook-planning-rules";
