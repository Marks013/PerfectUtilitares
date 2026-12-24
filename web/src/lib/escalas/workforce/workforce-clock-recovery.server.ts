import type { DatabaseExecutor } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import { EscalaError } from "../errors";
import { canRetainPreparedWorkforceClock } from "./global-workforce-projection";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { preparedShiftSignature } from "../generation/preparation";
import { escalaInputSchema } from "../schema";
import type { EscalaEmployee, EscalaInput } from "../types";

type Scope = { tenantId: string; workspaceId: string; revision: number };

function clockReferences(person: EscalaEmployee) {
  return [person.shiftIds, person.originalShiftIds, person.fixedImportedShiftId, person.manualShiftOverrides, person.manualShiftBaseIds];
}

function samePeriod(input: EscalaInput, version: EscalaInput) {
  return input.branchCode === version.branchCode && input.startDate === version.startDate && input.endDate === version.endDate;
}

function restoreSyncLoss(input: EscalaInput, before: EscalaInput, after: EscalaInput, official: ReadonlySet<string>) {
  if (!samePeriod(input, before) || !samePeriod(input, after)) return input;
  const previousPeople = new Map(before.employees.map(person => [person.id, person]));
  const syncedPeople = new Map(after.employees.map(person => [person.id, person]));
  const priorShifts = new Map(before.shifts.map(shift => [shift.id, shift]));
  const syncedShifts = new Map(after.shifts.map(shift => [shift.id, shift]));
  const currentShifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const worked = new Set(input.assignments.filter(day => day.kind === "WORK").map(day => day.employeeId));
  let changed = false;

  const employees = input.employees.map(person => {
    if (!official.has(person.id) || worked.has(person.id) || person.manualShiftOverrides?.length) return person;
    const previous = previousPeople.get(person.id);
    const synced = syncedPeople.get(person.id);
    if (
      !previous ||
      !synced ||
      previous.registration !== person.registration ||
      synced.registration !== person.registration ||
      stableEscalaJson(clockReferences(person)) !== stableEscalaJson(clockReferences(synced)) ||
      stableEscalaJson(clockReferences(previous)) === stableEscalaJson(clockReferences(synced)) ||
      stableEscalaJson(person.sourceSchedule) !== stableEscalaJson(synced.sourceSchedule) ||
      person.shiftIds.some(id => stableEscalaJson(currentShifts.get(id)?.segments) !== stableEscalaJson(syncedShifts.get(id)?.segments)) ||
      !canRetainPreparedWorkforceClock(input, previous, person, priorShifts, currentShifts)
    )
      return person;

    const priorIds = new Set([
      ...previous.shiftIds,
      ...(previous.originalShiftIds ?? []),
      ...(previous.fixedImportedShiftId ? [previous.fixedImportedShiftId] : []),
    ]);
    const restored = [...priorIds].flatMap(id => {
      const shift = priorShifts.get(id);
      const existing = currentShifts.get(id);
      return shift && (!existing || preparedShiftSignature(existing) === preparedShiftSignature(shift)) ? [shift] : [];
    });
    if (restored.length !== priorIds.size) return person;
    for (const shift of restored) currentShifts.set(shift.id, currentShifts.get(shift.id) ?? shift);
    changed = true;
    return { ...person, shiftIds: previous.shiftIds, originalShiftIds: previous.originalShiftIds, fixedImportedShiftId: previous.fixedImportedShiftId };
  });
  return changed ? { ...input, employees, shifts: [...currentShifts.values()] } : input;
}

/** Retry a rest preview with references lost in an audited sync of this same draft. */
export async function prepareWithWorkforceClockRecovery<T>(
  executor: DatabaseExecutor,
  scope: Scope,
  input: EscalaInput,
  officialFpre136EmployeeIds: readonly string[] | undefined,
  prepare: (input: EscalaInput) => T,
): Promise<T> {
  try {
    return prepare(input);
  } catch (error) {
    if (
      input.generationMode !== "REST_ONLY" ||
      !officialFpre136EmployeeIds?.length ||
      scope.revision < 2 ||
      !(error instanceof EscalaError) ||
      error.code !== "ESCALA_REST_ONLY_CLOCK_REQUIRED"
    )
      throw error;
    const events = await executor.orm.public.AuditLog.where({ entity: "EscalaWorkspace", entityId: scope.workspaceId, action: "SYNC_WORKFORCE" })
      .where((log, { fns }) => jsonPathEquals(fns, log.metadata, ["tenantId"], scope.tenantId))
      .orderBy(log => log.createdAt.desc())
      .limit(5)
      .select("metadata")
      .all();
    const syncs = events
      .flatMap(({ metadata }) => {
        const { revision, previousRevision } = (metadata ?? {}) as { revision?: unknown; previousRevision?: unknown };
        return typeof revision === "number" &&
          Number.isSafeInteger(revision) &&
          revision >= 2 &&
          revision <= scope.revision &&
          previousRevision === revision - 1
          ? [revision]
          : [];
      })
      .sort((a, b) => b - a);
    if (!syncs.length) throw error;
    const revisions = [...new Set(syncs.flatMap(revision => [revision - 1, revision]))];
    const rows = await executor.orm.public.EscalaRevision.where({ tenantId: scope.tenantId, workspaceId: scope.workspaceId, status: "DRAFT" })
      .where(row => row.revision.in(revisions))
      .select("revision", "input")
      .all();
    const versions = new Map(rows.map(row => [row.revision, escalaInputSchema.safeParse(row.input)]));
    const official = new Set(officialFpre136EmployeeIds);
    let recovered = input;
    for (const revision of syncs) {
      const before = versions.get(revision - 1);
      const after = versions.get(revision);
      if (before?.success && after?.success) recovered = restoreSyncLoss(recovered, before.data, after.data, official);
    }
    if (recovered === input) throw error;
    return prepare(recovered);
  }
}
