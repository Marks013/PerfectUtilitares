import { EscalaSolverError } from "./solver-errors";
import { requestSolver } from "./solver-transport";
import type { EscalaInput } from "../types";
import { operationalClosedHolidayDates } from "../calendar/calendar";
import { workerAssignments, type Assignment } from "./solver-assignments";
import type { SolverContext } from "./solver-context";

/** Envia ao processador só o necessário; o prazo esgotado vira busca não concluída quando há grade a preservar. */
export async function requestSolverProposal(context: SolverContext, refined: EscalaInput) {
  const {
    parsed,
    transportOptions,
    workbookHistory,
    pin,
    searchInput,
    reducedClocks,
    monthlyClocks,
    canReuseRoster,
    holidayRepairRequired,
    coverageComparison,
    coverageServiceProtection,
    policy,
  } = context;
  let transportTimedOut = false;
  const closedHolidays = operationalClosedHolidayDates(searchInput);
  const publishedDates = (entries: Assignment[]) =>
    new Set(entries.filter(day => day.date < searchInput.startDate || day.date > searchInput.endDate).map(day => day.date));
  const payload = await requestSolver(
    {
      ...searchInput,
      assignments: workerAssignments(searchInput.assignments, closedHolidays),
      employees: searchInput.employees.map(person => ({
        ...monthlyClocks.forWorker(person),
        history: workerAssignments(person.history),
        ...(reducedClocks.has(person.id) || person.manualShiftByDate
          ? {
              manualShiftByDate: {
                ...reducedClocks.get(person.id),
                ...Object.fromEntries(Object.entries(person.manualShiftByDate ?? {}).filter(([date]) => !workbookHistory.has(date))),
              },
            }
          : {}),
        ...(person.planningHistory ? { planningHistory: workerAssignments(person.planningHistory, publishedDates(person.planningHistory)) } : {}),
        ...(person.planningFuture ? { planningFuture: workerAssignments(person.planningFuture, publishedDates(person.planningFuture)) } : {}),
      })),
    },
    {
      ...transportOptions,
      ...(policy.protectCoverage && coverageComparison ? { coverageComparison } : {}),
      ...(policy.protectCoverage && coverageServiceProtection && (coverageServiceProtection.days.length || coverageServiceProtection.bands.length)
        ? { coverageServiceProtection }
        : {}),
      ...(policy.restSpacing ? { repairDecemberPresence: true } : {}),
      initialAssignments: refined === parsed || !canReuseRoster(refined) ? undefined : workerAssignments(pin(refined.assignments)),
    },
  ).catch(error => {
    if ((!policy.restSpacing && !holidayRepairRequired) || !(error instanceof EscalaSolverError) || error.code !== "SOLVER_TIMED_OUT") throw error;
    transportTimedOut = true;
    return {
      status: "UNKNOWN",
      assignments: [],
      message: "O cálculo de presença atingiu o prazo disponível. A grade salva foi mantida; o resultado não demonstra inviabilidade.",
      wallTimeSeconds: 0,
    };
  });
  return { payload, transportTimedOut };
}
