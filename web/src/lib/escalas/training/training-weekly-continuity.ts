import { publishedPlanningContext } from "../calendar/continuity";
import { dateRange, escalaDuration } from "../dates";
import { effectiveWeeklyMinutes } from "../validation/labor-rules";
import { planningWeekEnd, planningWeekStart } from "../calendar/planning-calendar";
import type { EscalaInput, EscalaIssue } from "../types";

/** The normal December model does not debit shared technical days at competence edges. */
export function trainingWeeklyIssues(input: EscalaInput, peers: readonly EscalaInput[]): EscalaIssue[] {
  const links = [...(input.trainingTransfers ?? []), ...peers.flatMap(peer => peer.trainingTransfers ?? [])].filter(link => link.direction === "OUTBOUND");
  if (!links.length) return [];
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const starts = [...new Set([input.startDate, input.endDate].map(date => planningWeekStart(date, convention)))];
  const relevant = starts.flatMap(start => {
    const end = planningWeekEnd(start, convention);
    if (start >= input.startDate && end <= input.endDate) return [];
    const registrations = new Set(links.filter(link => link.startDate <= end && link.endDate >= start).map(link => link.registration));
    return registrations.size ? [{ start, end, registrations }] : [];
  });
  if (!relevant.length) return [];
  const contextual = publishedPlanningContext(input, [...peers]);
  const shifts = new Map(contextual.shifts.map(shift => [shift.id, shift]));
  const issues: EscalaIssue[] = [];
  for (const { start, end, registrations } of relevant)
    for (const person of contextual.employees) {
      if (!registrations.has(person.registration) || person.planningEnabled === false) continue;
      const days = new Map(
        [
          ...(person.planningHistory ?? []),
          ...person.history,
          ...(person.planningFuture ?? []),
          ...contextual.assignments.filter(day => day.employeeId === person.id),
        ].map(day => [day.date, day]),
      );
      const scoped = dateRange(start, end).filter(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil));
      const work = scoped.flatMap(date => {
        const day = days.get(date);
        return day?.kind === "WORK" || day?.kind === "DUTY" ? [day] : [];
      });
      const minutes = work.reduce(
        (sum, day) =>
          sum +
          (shifts.get(day.shiftId ?? "")?.segments.reduce((time, segment) => time + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) ?? 0),
        0,
      );
      const limit = Math.min(effectiveWeeklyMinutes(person, start, convention), input.policy.weeklyLimit * 60);
      const message =
        minutes > limit
          ? `A semana da realocação soma ${escalaDuration(minutes)} nas duas competências. O limite é ${escalaDuration(limit)}.`
          : work.length > 5
            ? "A semana na virada da competência soma mais de cinco dias trabalhados."
            : undefined;
      if (message)
        issues.push({
          code: "TRAINING_WEEKLY_CONTINUITY",
          severity: "ERROR",
          date: start,
          periodEnd: end,
          employeeId: person.id,
          actualMinutes: minutes,
          referenceMinutes: limit,
          message,
        });
    }
  return issues;
}
