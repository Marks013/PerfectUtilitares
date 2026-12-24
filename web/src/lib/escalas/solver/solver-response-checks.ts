import { EscalaSolverError } from "./solver-errors";
import { escalaInputSchema } from "../schema";
import { dateRange } from "../dates";
import { preservesWorkbookHistory } from "../generation/generation-references";
import { hasPreparedReducedClock } from "../hours/reduced-clock";
import type { logSolverRejection } from "./solver-diagnostics";
import { stableEscalaJson } from "../policy/operational-input-policy";

import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { assignmentKey } from "./solver-assignments";
import type { SolverContext } from "./solver-context";
import type { ProcessorResult } from "./solver-result-schema";

export type SolverTrace = { stage: string; reason: string; details: Parameters<typeof logSolverRejection>[2] };

export function restoreProcessorAssignments(context: SolverContext, result: ProcessorResult, trace: SolverTrace): void {
  const { parsed, implicit, restore } = context;
  if (result.status === "FEASIBLE" || result.status === "OPTIMAL") {
    const previous = new Map(parsed.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
    const excluded = new Set(parsed.employees.filter(person => person.planningEnabled === false).map(person => person.id));
    result.assignments = result.assignments.map(workerDay => {
      if (implicit.has(assignmentKey(workerDay))) {
        trace.stage = "preservation";
        trace.reason = "LOCK_CHANGED";
        return restore(workerDay);
      }
      const day = workerDay;
      const old = previous.get(`${day.employeeId}\0${day.date}`);
      if (day.locked === true && !old?.locked) {
        trace.stage = "preservation";
        trace.reason = "LOCK_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      if (excluded.has(day.employeeId) || ["ABSENCE", "HOLIDAY"].includes(day.kind) || old?.locked) {
        const same = old?.kind === day.kind && old.shiftId === day.shiftId && (day.locked === old.locked || (day.locked === undefined && old.locked === false));
        return same ? (old as NonNullable<typeof old>) : day;
      }
      if (old && old.locked === undefined) {
        if (old.kind === day.kind && old.shiftId === day.shiftId) return old;
        const { locked: _locked, ...unmarked } = day;
        return unmarked;
      }
      return day.locked === undefined ? { ...day, locked: false } : day;
    });
  }
}

export function verifyProcessorResult(context: SolverContext, result: ProcessorResult, trace: SolverTrace): void {
  const { parsed, implicit, workbookHistory, optionalWorkbookHistory, boundaryChanges, preservesReducedClocks, monthlyClocks, retained, preserveExcluded } =
    context;
  if (["OPTIMAL", "FEASIBLE"].includes(result.status)) {
    // Revalidate references and dates, independently of the processor's contract.
    trace.stage = "assignment-schema";
    escalaInputSchema.parse({ ...parsed, assignments: result.assignments });
    if (!preservesWorkbookHistory(parsed, result.assignments)) {
      trace.stage = "preservation";
      trace.reason = "LOCK_CHANGED";
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    if (!monthlyClocks.accepts(result.assignments)) {
      trace.stage = "preservation";
      trace.reason = "LOCK_CHANGED";
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    if (!preservesReducedClocks(result.assignments)) {
      trace.stage = "preservation";
      trace.reason = "REST_ONLY_CHANGED";
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    if (manualAssignmentIssues({ ...parsed, assignments: result.assignments }, parsed.assignments).length) {
      trace.stage = "independent-validation";
      trace.reason = "RULES_INVALID";
      throw new EscalaSolverError("SOLVER_RULES_INVALID");
    }
    const assignments = new Map(result.assignments.map(item => [`${item.employeeId}\0${item.date}`, item]));
    trace.stage = "preservation";
    trace.details = undefined;
    for (const previous of parsed.assignments) {
      const proposed = assignments.get(`${previous.employeeId}\0${previous.date}`);
      trace.reason = "ABSENCE_CHANGED";
      if (previous.kind === "ABSENCE" && (proposed?.kind !== "ABSENCE" || proposed.locked !== previous.locked)) throw new Error("Changed absence");
      if (previous.kind === "HOLIDAY" && (proposed?.kind !== "HOLIDAY" || proposed.locked !== previous.locked)) throw new Error("Changed closed holiday");
      trace.reason = "PROTECTED_ASSIGNMENT_CHANGED";
      if (preserveExcluded(previous) && (proposed?.kind !== previous.kind || proposed.shiftId !== previous.shiftId || proposed.locked !== previous.locked))
        throw new Error("Changed excluded record");
      trace.reason = "LOCK_CHANGED";
      const key = assignmentKey(previous);
      if ((previous.locked || implicit.has(key)) && stableEscalaJson(boundaryChanges.get(key) ?? previous) !== stableEscalaJson(proposed)) {
        throw new Error("Changed locked day");
      }
    }
    // Afastamento só existe quando já estava na grade: o processador não pode criar um para dispensar trabalho.
    trace.reason = "ABSENCE_CHANGED";
    const absences = new Set(parsed.assignments.filter(day => day.kind === "ABSENCE").map(assignmentKey));
    if (result.assignments.some(day => day.kind === "ABSENCE" && !absences.has(assignmentKey(day)))) throw new Error("Invented absence");
    let expected = parsed.assignments.filter(
      item => retained.has(item.employeeId) && (preserveExcluded(item) || item.locked || item.kind === "ABSENCE"),
    ).length;
    const savedDays = new Set(parsed.assignments.map(assignmentKey));
    for (const person of parsed.employees) {
      trace.stage = "completeness";
      trace.reason = "MISSING_ACTIVE_DATE";
      trace.details = { actual: result.assignments.length };
      if (person.planningEnabled === false) continue;
      for (const day of dateRange(parsed.startDate, parsed.endDate)) {
        if (day < person.activeFrom || (person.activeUntil && day > person.activeUntil)) continue;
        const optional =
          optionalWorkbookHistory.has(day) || (hasPreparedReducedClock(person) && (workbookHistory.has(day) || parsed.generationMode === "HOURS_ONLY"));
        if (optional && !savedDays.has(assignmentKey({ employeeId: person.id, date: day }))) continue;
        expected++;
        if (!assignments.has(`${person.id}\0${day}`)) throw new Error("Incomplete processor result");
      }
    }
    trace.reason = "ASSIGNMENT_COUNT";
    trace.details = { expected, actual: result.assignments.length };
    if (expected !== result.assignments.length) throw new Error("Unexpected processor assignments");
  } else if (result.assignments.length) {
    trace.stage = "completeness";
    trace.reason = "UNEXPECTED_ASSIGNMENTS";
    trace.details = { actual: result.assignments.length, expected: 0 };
    throw new Error("Unexpected assignments on unsuccessful solve");
  }
}
