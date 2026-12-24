import type { ScheduleWorkbookDiagnostics, ScheduleWorkbookPreview } from "./schedule-workbook-contracts";
import { ScheduleWorkbookContentError } from "./schedule-workbook-errors";

/** Quem está em cada linha do arquivo, para a tela. Só vai na resposta a quem importa, nunca em log ou auditoria. */
export type WorkbookLinePeople = Map<number, { registration?: string; name?: string }>;

type Notices = Partial<
  Pick<ScheduleWorkbookPreview, "publicationIssues" | "markingWarnings" | "holidayRestWarnings" | "absenceWarnings" | "missingPeopleWarnings" | "ignoredRows">
>;
const notices = ["publicationIssues", "markingWarnings", "holidayRestWarnings", "absenceWarnings", "missingPeopleWarnings", "ignoredRows"] as const;

const withPeople = (diagnostics: ScheduleWorkbookDiagnostics, people: WorkbookLinePeople): ScheduleWorkbookDiagnostics => ({
  ...diagnostics,
  issues: diagnostics.issues.map(issue => ({ ...issue, ...people.get(issue.line) })),
});

export function nameWorkbookNotices<T extends object>(result: T & Notices, people: WorkbookLinePeople): T {
  const named = { ...result };
  for (const key of notices) {
    const diagnostics = named[key];
    if (diagnostics) Object.assign(named, { [key]: withPeople(diagnostics, people) });
  }
  return named;
}

export function nameWorkbookError(error: unknown, people: WorkbookLinePeople): unknown {
  if (!(error instanceof ScheduleWorkbookContentError)) return error;
  return new ScheduleWorkbookContentError(error.message, withPeople(error.details, people), error.code, error.status);
}
