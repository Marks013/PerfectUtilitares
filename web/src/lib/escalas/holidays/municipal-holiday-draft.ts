import { applyLocalHolidayCalendar, operationalClosedHolidayDates, holidayCalendarFor } from "../calendar/calendar";
import { missingClosedHolidayAssignments } from "../calendar/closed-holiday-assignments";
import { addDays, dateRange, operationalDates } from "../dates";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "../hours/hours-reference";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaAssignment, EscalaInput, EscalaIssue } from "../types";
import { validateSavedEscala } from "../validation/validation";

type State = "NONE" | "OPEN" | "CLOSED";
const state = (holidays: ReadonlySet<string>, closed: ReadonlySet<string>, date: string): State =>
  closed.has(date) ? "CLOSED" : holidays.has(date) ? "OPEN" : "NONE";
const key = ({ employeeId, date }: { employeeId: string; date: string }) => JSON.stringify([employeeId, date]);
const issueKey = ({ code, employeeId, date, periodStart, periodEnd, message }: EscalaIssue) =>
  JSON.stringify([code, employeeId, date, periodStart, periodEnd, message]);

/** Compare effective dates before loading employees and adjacent planning periods. */
export function compareMunicipalHolidayDraft(saved: EscalaInput, projected: EscalaInput) {
  const before = applyLocalHolidayCalendar(saved).policy;
  const after = projected.policy;
  const oldDates = new Set(before.holidayDates),
    newDates = new Set(after.holidayDates);
  const oldClosed = new Set(before.closedDates),
    newClosed = new Set(after.closedDates);
  const oldMarks = operationalClosedHolidayDates({ ...saved, policy: before }),
    newMarks = operationalClosedHolidayDates(projected);
  const authorizedBefore = new Set(before.authorizedHolidayDates),
    authorizedAfter = new Set(after.authorizedHolidayDates);
  const dates = dateRange(saved.startDate, saved.endDate).flatMap(date => {
    const initial = state(oldDates, oldClosed, date),
      target = state(newDates, newClosed, date);
    return initial !== target || oldMarks.has(date) !== newMarks.has(date) || authorizedBefore.has(date) !== authorizedAfter.has(date)
      ? [{ date, before: initial, after: target }]
      : [];
  });
  const operational = new Set(operationalDates(saved));
  const { holidays, municipality } = holidayCalendarFor(projected);
  const names = new Map<string, string>();
  for (const { date, name } of holidays) if (!names.has(date)) names.set(date, name);
  const calendar = [...newDates]
    .sort()
    .filter(date => operational.has(date))
    .map(date => ({
      date,
      name: names.get(date) ?? "Feriado cadastrado",
      state: newClosed.has(date) ? ("CLOSED" as const) : ("OPEN" as const),
    }));
  return { after, calendar, dates, municipality, newClosed, newMarks, oldMarks, operational };
}

/** No payload-supplied assignments, hours, absences, or closures can enter this operation. */
export function planMunicipalHolidayDraft(saved: EscalaInput, impact: ReturnType<typeof compareMunicipalHolidayDraft>, context: EscalaInput = saved) {
  const { after, calendar, dates, newClosed, newMarks, oldMarks, operational } = impact;
  const conflicts: { date: string; reason: string }[] = [];
  if (!dates.length) return { calendar, dates, conflicts, changedAssignments: 0, input: saved, changed: false };

  const identity = new Set<string>();
  function conflict(date: string, reason: string) {
    const id = JSON.stringify([date, reason]);
    if (!identity.has(id)) {
      identity.add(id);
      conflicts.push({ date, reason });
    }
  }
  const affected = new Set(dates.map(change => change.date));
  const shifts = new Map(context.shifts.map(shift => [shift.id, shift]));
  const marks = new Map(
    [
      ...context.employees.flatMap(person => [...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])]),
      ...context.assignments,
    ].map(day => [key(day), day]),
  );
  const marksByDate = new Map<string, EscalaAssignment[]>();
  for (const mark of marks.values()) {
    const days = marksByDate.get(mark.date);
    if (days) days.push(mark);
    else marksByDate.set(mark.date, [mark]);
  }
  for (const { date, before: initial, after: target } of dates) {
    if (!operational.has(date)) conflict(date, "Dia fora do recorte editável da escala. O histórico foi preservado.");
    if (target === "CLOSED" && saved.demands.some(demand => demand.date === date && !demand.estimated && demand.minimum > 0)) {
      conflict(date, "Há cobertura obrigatória cadastrada neste dia. Confira a configuração antes de fechar.");
    }
    for (const mark of marksByDate.get(date) ?? []) {
      if (target === "CLOSED" && (mark.kind === "WORK" || mark.kind === "DUTY")) {
        conflict(
          date,
          mark.locked !== false || mark.monthlyCarry
            ? "Há trabalho protegido neste dia. Revise a marcação sem remover a proteção automaticamente."
            : "Há trabalho salvo neste dia. Confira a marcação antes de fechar a loja.",
        );
      }
      if (target === "CLOSED" && mark.kind === "OFF" && newMarks.has(date) && !oldMarks.has(date)) {
        conflict(date, "Há folga salva neste dia. Confira a coincidência; a folga não foi substituída.");
      }
      if (((initial === "CLOSED" && target !== "CLOSED") || (oldMarks.has(date) && !newMarks.has(date))) && mark.kind === "HOLIDAY") {
        conflict(date, "Há feriado fechado marcado na grade. Revise o dia antes de reabrir; nenhum horário será presumido.");
      }
    }
    if (
      target === "CLOSED" &&
      marksByDate.get(addDays(date, -1))?.some(mark => mark.kind === "WORK" && shifts.get(mark.shiftId ?? "")?.segments.some(segment => segment.end > 1440))
    ) {
      conflict(date, "Uma jornada do dia anterior entra neste fechamento. Confira a virada de dia.");
    }
  }
  // Closed holidays fill empty cells only; these marks never create hours or pay.
  const additions = dates.some(({ date }) => operational.has(date) && newMarks.has(date))
    ? missingClosedHolidayAssignments({ ...context, policy: after }).filter(day => affected.has(day.date) && !marks.has(key(day)))
    : [];
  const demands = saved.demands.filter(demand => !(demand.estimated && affected.has(demand.date) && newClosed.has(demand.date)));
  const input: EscalaInput = { ...saved, policy: after, demands, assignments: additions.length ? [...saved.assignments, ...additions] : saved.assignments };
  if (!conflicts.length) {
    const oldIssues = new Set(
      validateSavedEscala(context)
        .issues.filter(issue => issue.severity !== "WARNING")
        .map(issueKey),
    );
    const checked = { ...context, policy: after, demands, assignments: [...context.assignments, ...additions] };
    for (const issue of validateSavedEscala(checked).issues) {
      if (issue.severity === "WARNING" || oldIssues.has(issueKey(issue))) continue;
      conflict(issue.date ?? dates[0].date, issue.message);
    }
    // A previously validated scenario stays usable only after verifying the entire
    // affected input above. Never clear an older need to regenerate.
    if (!saved.needsRegeneration && matchesGenerationScenarioBasis(saved)) input.generationBasis = generationScenarioBasis(input);
  }
  const changed = stableEscalaJson(saved.policy) !== stableEscalaJson(after);
  return { calendar, dates, conflicts, changedAssignments: additions.length, input, changed };
}
