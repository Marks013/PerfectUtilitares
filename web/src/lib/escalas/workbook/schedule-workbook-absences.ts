import { workbookBinding } from "./schedule-workbook-registration";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { applyBranchRestCalendar } from "../rest/rest-configuration";
import { workbookIssuesError, type readScheduleWorkbook } from "./schedule-workbook";
import type { ScheduleWorkbookAbsenceConfirmation, ScheduleWorkbookAbsenceRequest, ScheduleWorkbookDiagnostics } from "./schedule-workbook-contracts";
import type { EscalaEmployee, EscalaInput } from "../types";
import type { WorkbookRegisteredAbsence } from "./workbook-workforce-absences";
import type { EscalaWorkforceSnapshot } from "../workforce/global-workforce-domain";

type Rows = Awaited<ReturnType<typeof readScheduleWorkbook>>;
type PendingAbsence = ScheduleWorkbookAbsenceRequest & { person: EscalaEmployee; row: Rows[number] };
const absKey = (personId: string, date: string) => JSON.stringify([personId, date]);
const requestKey = (line: number, date: string) => JSON.stringify([line, date]);
const labelDate = (date: string) => date.split("-").reverse().join("/");
const active = (person: EscalaEmployee, date: string) => person.activeFrom <= date && (!person.activeUntil || date <= person.activeUntil);
const closedDates = (input: EscalaInput) => new Set(applyBranchRestCalendar(applyLocalHolidayCalendar(input)).policy.closedDates);

export function reviewWorkbookAbsences(
  input: EscalaInput,
  rows: Rows,
  officialDates?: ReadonlyMap<string, ReadonlySet<string>>,
  officialAbsences: EscalaWorkforceSnapshot["absences"] = [],
) {
  const participants = input.employees.filter(isEscalaPlanningParticipant);
  const people = new Map(participants.map(person => [person.registration, person]));
  const saved = new Map(input.assignments.map(day => [absKey(day.employeeId, day.date), day.kind]));
  const closed = closedDates(input);
  const pending: PendingAbsence[] = [];
  const registeredDays: WorkbookRegisteredAbsence[] = [];
  const absenceIssues: ScheduleWorkbookDiagnostics["issues"] = [];
  for (const row of rows) {
    const person = workbookBinding(participants, row.registration, row.dates);
    if (!person || row.training?.only) continue; // Team membership is validated by the workbook planner.
    const official = officialDates?.get(person.registration);
    const mismatches: string[] = [];
    let last: PendingAbsence | undefined, previous: string | undefined;
    for (const date of row.dates) {
      if (previous && date !== addDays(previous, 1)) last = undefined;
      previous = date;
      if (!active(person, date) || row.training?.days.has(date)) {
        last = undefined;
        continue;
      }
      const marked = row.absenceMarks?.has(date) === true;
      const savedKind = saved.get(absKey(person.id, date));
      const protectedClosure = closed.has(date) || savedKind === "HOLIDAY";
      const registered = savedKind === "ABSENCE" || (!protectedClosure && official?.has(date));
      if (savedKind === "ABSENCE" && !marked) mismatches.push(date);
      if (registered && marked && savedKind !== "ABSENCE") registeredDays.push({ employeeId: person.id, date });
      if (!marked || registered || protectedClosure) {
        if (registered || !protectedClosure || !row.held.has(date)) last = undefined;
        continue;
      }
      if (last) {
        last.lastMarkedDate = date;
        continue;
      }
      last = { line: row.line, person, row, startDate: date, lastMarkedDate: date, registration: person.registration, name: person.name };
      pending.push(last);
    }
    if (mismatches.length)
      absenceIssues.push({
        line: row.line,
        message: "O afastamento já cadastrado será mantido.",
        checks: [
          {
            source: "DRAFT",
            title: "Afastamento do rascunho sem AF na planilha",
            message: "A escala já tem afastamento nestes dias. O arquivo deixou a célula em branco ou usou outra marcação. O cadastro será preservado.",
            dates: mismatches,
          },
        ],
      });
  }
  const inFile = new Set(rows.map(row => row.registration));
  const dates = rows[0]?.dates ?? [];
  const outbound = new Map<string, Set<string>>();
  for (const link of input.trainingTransfers ?? []) {
    if (link.direction !== "OUTBOUND") continue;
    const days = outbound.get(link.registration) ?? new Set<string>();
    for (const day of link.days) days.add(day.date);
    outbound.set(link.registration, days);
  }
  const missing = [...people.values()].filter(
    person => !inFile.has(person.registration) && dates.some(date => active(person, date) && !outbound.get(person.registration)?.has(date)),
  );
  // Afastados sem data de retorno vão identificados e no fim, para não se misturarem a quem precisa de conferência.
  const openSince = new Map<string, string>();
  const lastDate = dates.at(-1) ?? "";
  for (const { registration, startDate, endDate } of officialAbsences) {
    const since = openSince.get(registration);
    if (endDate === null && startDate <= lastDate && (!since || startDate < since)) openSince.set(registration, startDate);
  }
  missing.sort((a, b) => Number(openSince.has(a.registration)) - Number(openSince.has(b.registration)));
  const missingPeopleWarnings: ScheduleWorkbookDiagnostics | undefined = missing.length
    ? {
        issues: [],
        general: missing.map(person => {
          const since = openSince.get(person.registration);
          const title = `${person.registration} - ${person.name}`;
          return since
            ? {
                source: "DRAFT",
                title: `${title} (Afastado, sem data de retorno informada)`,
                message: `Afastado desde ${labelDate(since)}. As marcações salvas serão preservadas.`,
              }
            : {
                source: "DRAFT",
                title,
                message:
                  "Este colaborador faz parte do rascunho e não veio no arquivo. As marcações salvas serão preservadas; as folgas e os horários dele não vêm da planilha e, se foram sugeridos pelo sistema, continuam sugeridos.",
              };
        }),
      }
    : undefined;
  return {
    pending,
    registeredDays,
    absenceRequests: pending.map(({ person: _person, row: _row, ...request }) => request),
    ...(absenceIssues.length ? { absenceWarnings: { issues: absenceIssues } } : {}),
    ...(missingPeopleWarnings ? { missingPeopleWarnings } : {}),
  };
}

export function resolveWorkbookAbsences(pending: PendingAbsence[], confirmations: readonly ScheduleWorkbookAbsenceConfirmation[], input: EscalaInput) {
  const requests = new Map(pending.map(request => [requestKey(request.line, request.startDate), request]));
  const confirmed = new Map<string, ScheduleWorkbookAbsenceConfirmation>();
  const issues: ScheduleWorkbookDiagnostics["issues"] = [];
  for (const confirmation of confirmations) {
    const key = requestKey(confirmation.line, confirmation.markedStartDate);
    if (!requests.has(key) || confirmed.has(key)) {
      issues.push({
        line: confirmation.line,
        source: "FILE",
        message: "O afastamento informado não corresponde às marcações AF que precisam de cadastro. Confira a planilha novamente.",
      });
    } else confirmed.set(key, confirmation);
  }
  const closed = closedDates(input);
  const events = pending.flatMap(request => {
    const confirmation = confirmed.get(requestKey(request.line, request.startDate));
    if (!confirmation) return [];
    const { startDate, returnDate, reason } = confirmation;
    if (!active(request.person, startDate) || startDate > request.startDate || (returnDate && returnDate <= request.lastMarkedDate)) {
      issues.push({
        line: request.line,
        source: "FILE",
        message: `O período precisa cobrir as marcações AF de ${labelDate(request.startDate)} a ${labelDate(request.lastMarkedDate)}. Se houver retorno, informe o primeiro dia disponível após esse período.`,
      });
      return [];
    }
    const endDate = returnDate === null ? null : addDays(returnDate, -1);
    const contradictory = request.row.dates.filter(
      date => date >= startDate && (!endDate || date <= endDate) && !closed.has(date) && !request.row.absenceMarks?.has(date) && !request.row.held.has(date),
    );
    if (contradictory.length) {
      issues.push({
        line: request.line,
        source: "FILE",
        message: `O afastamento informado coincide com trabalho ou folga em ${contradictory.map(labelDate).join(", ")}. Confira a data de retorno ou corrija as marcações.`,
      });
      return [];
    }
    return [{ employeeId: request.person.id, startDate, endDate, reason }];
  });
  if (issues.length) throw workbookIssuesError({ issues });
  return { events, complete: events.length === pending.length };
}
