import { assignmentKey } from "../roster/assignment-key";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { dateRange, operationalDates } from "../dates";
import { openingWeekWithOneOpenDay } from "../monthly/monthly-boundary-rest";
import { isDecember2026Cutover, isMonthlyPlanningPeriod, planningWeekEnd, planningWeekStart } from "../calendar/planning-calendar";
import { applyBranchRestCalendar } from "../rest/rest-configuration";
import type { EscalaGenerationConflict, EscalaInput, EscalaIssue } from "../types";

export const WEEKLY_CONTINUITY_CONFLICT = "WEEKLY_CONTINUITY";
const weeklyRules = new Set(["FIVE_BY_TWO", "WEEKLY_LIMIT", "WEEKLY_MINUTES", "MIXED_42_WEEK"]);
const display = (date: string) => date.split("-").reverse().join("/");

/** Explain concrete failures in the saved grid, not possible causes guessed from the worker. */
export function weeklyContinuityConflicts(input: EscalaInput, issues: readonly EscalaIssue[]): EscalaGenerationConflict[] {
  if (!issues.some(issue => issue.severity === "ERROR" && weeklyRules.has(issue.code))) return [];
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day]));
  const visible = new Set(operationalDates(input)),
    closed = new Set(input.policy.closedDates);
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const opening = openingWeekWithOneOpenDay(applyBranchRestCalendar(applyLocalHolidayCalendar(input)));
  const weeks = new Map<string, { person: EscalaInput["employees"][number]; start: string; end: string; items: EscalaIssue[] }>();
  for (const issue of issues) {
    const { employeeId } = issue;
    if (issue.severity !== "ERROR" || !weeklyRules.has(issue.code) || !employeeId) continue;
    const person = employees.get(employeeId);
    if (!person) continue;
    let { periodStart: start, periodEnd: end } = issue;
    if (!start && issue.code === "WEEKLY_LIMIT" && issue.date && isMonthlyPlanningPeriod(input) && !isDecember2026Cutover(input)) {
      const first = planningWeekStart(issue.date, convention),
        last = planningWeekEnd(issue.date, convention);
      const days = new Map([...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])].map(day => [day.date, day]));
      // The validator can prove excess hours before every day is filled. Only
      // label it a cross-month conflict when known adjacent work was counted.
      if (
        [...days.values()].some(
          day => day.date >= first && day.date <= last && (day.date < input.startDate || day.date > input.endDate) && day.kind === "WORK" && day.shiftId,
        )
      ) {
        start = first;
        end = last;
      }
    }
    if (!start || !end || (start >= input.startDate && end <= input.endDate)) continue;
    const key = JSON.stringify([start, end, employeeId]);
    const group = weeks.get(key) ?? { person, start, end, items: [] };
    group.items.push(issue);
    weeks.set(key, group);
  }
  const ordered = [...weeks.values()].sort(
    (a, b) => a.start.localeCompare(b.start) || a.person.name.localeCompare(b.person.name, "pt-BR") || a.person.id.localeCompare(b.person.id),
  );
  return ordered.slice(0, 60).flatMap(({ person, start, end, items }) => {
    const current = dateRange(start, end).filter(day => visible.has(day));
    if (!current.length) return [];
    const editable = current.filter(day => {
      const mark = saved.get(`${person.id}\0${day}`);
      return !closed.has(day) && (mark?.locked === false || !mark) && mark?.kind !== "ABSENCE" && mark?.kind !== "HOLIDAY";
    });
    const date = editable[0] ?? current[0];
    const confirmed =
      opening &&
      opening.first === start &&
      opening.last === end &&
      items.some(item => item.code === "FIVE_BY_TWO") &&
      current.every(day => day === opening.date || saved.get(`${person.id}\0${day}`)?.kind === "HOLIDAY")
        ? opening.confirmed(person)
        : undefined;
    const note =
      confirmed && confirmed.workNeeded < 0 && opening
        ? `O período anterior já tem ${confirmed.work} dias de trabalho nesta semana. Alterar ${display(opening.date)} não resolve o conflito. Confira o planejamento do período anterior.`
        : editable.length === 1
          ? `Confira ${display(editable[0])} na Grade: é o único dia sem bloqueio explícito neste planejamento para esta semana.`
          : editable.length
            ? "Confira as folgas e os horários nos dias editáveis da Grade."
            : "Não há dia editável neste planejamento para essa semana. Peça à administração para conferir as marcações protegidas.";
    const week = `Semana de ${display(start)} a ${display(end)}`;
    const details = [...new Set(items.map(issue => issue.message.replace(`A ${week.toLowerCase()}`, "A semana")))].join(" ");
    return [
      {
        code: WEEKLY_CONTINUITY_CONFLICT,
        target: "roster",
        employeeId: person.id,
        date,
        message: `${person.name} (matrícula ${person.registration}) · ${week}. ${details} ${note} As marcações do outro mês não foram alteradas.`,
      },
    ];
  });
}
