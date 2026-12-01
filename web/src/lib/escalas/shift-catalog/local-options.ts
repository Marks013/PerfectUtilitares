import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { EscalaActor } from "../access";
import { type EscalaApprovedPolicySnapshot, approvedShiftIdsForEmployee } from "../approved-policy";
import { loadEscalaApproval } from "../approved-policy-service";
import { operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { readWorkforceForDraft } from "../global-workforce-draft";
import { stableEscalaJson } from "../operational-input-policy";
import type { EscalaEmployee, EscalaManualShiftOverride, EscalaShift, EscalaWorkspace } from "../types";
import type { TurnoClockMarks, TurnoLocalCatalogOptionDto } from "./contracts";
import { fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, turnoClockMealIssue } from "./domain";
import { manualCatalogShift, manualShiftIssues, resolveManualShiftWindow } from "./manual-override";
import { canAssignCatalogShift } from "./reference-choices";

type CatalogWorkspace = Pick<EscalaWorkspace, "input"> & { approvedPolicyVersionId?: string | null };
type ShiftWindow = Pick<EscalaManualShiftOverride, "effectiveFrom" | "effectiveUntil">;
export type AssignedLocalCatalogIntent = {
  id: string; employeeId: string; markings: TurnoClockMarks; shiftId: string; from: string; until: string;
};

export async function catalogApproval(actor: EscalaActor, workspace: CatalogWorkspace, db: Prisma.TransactionClient = prisma) {
  return !actor.admin && workspace.approvedPolicyVersionId
    ? (await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, db, workspace.input)).snapshot : undefined;
}

export function contextualCatalogReferences(workspace: CatalogWorkspace, employee: EscalaEmployee, approval?: EscalaApprovedPolicySnapshot) {
  const ids = approval ? approvedShiftIdsForEmployee(approval, employee) : new Set(employee.manualShiftBaseIds ?? employee.shiftIds);
  return (approval?.seed.shifts ?? workspace.input.shifts).filter(shift => ids.has(shift.id));
}

const geometry = (shift: EscalaShift) => stableEscalaJson(shift.segments);

export async function localCatalogOptions(actor: EscalaActor, workspace: CatalogWorkspace, employee: EscalaEmployee,
  window: ShiftWindow, approval: EscalaApprovedPolicySnapshot | undefined, db: Prisma.TransactionClient = prisma, id?: string) {
  const { input } = workspace;
  const result: { entry: TurnoLocalCatalogOptionDto; shift: EscalaShift }[] = [];
  if (!canAssignCatalogShift(employee)) return result;
  const base = !id || id.startsWith("branch:") ? await readWorkforceForDraft(db, actor.tenantId, input.branchCode) : null;
  const branchShifts = base?.snapshot.catalogs.find(catalog => catalog.branchCode === input.branchCode)?.shifts ?? [];
  const fallback = new Map<string, EscalaShift>();
  if (!id || id.startsWith("workspace:")) {
    const days = new Set(operationalDates(input));
    const worked = new Set(input.assignments.flatMap(day => day.kind === "WORK" && day.shiftId && days.has(day.date) ? [day.shiftId] : []));
    for (const shift of contextualCatalogReferences(workspace, employee, approval)) fallback.set(shift.id, shift);
    for (const shift of input.shifts) if (worked.has(shift.id)) fallback.set(shift.id, shift);
  }
  const candidates = [...branchShifts.map(shift => ({ shift, id: `branch:${shift.id}` })),
    ...[...fallback.values()].map(shift => ({ shift, id: `workspace:${shift.id}` }))];
  const ownAssignments = input.assignments.filter(day => day.employeeId === employee.id);
  const storedByGeometry = new Map(input.shifts.map(shift => [geometry(shift), shift]));
  const storedById = new Map(input.shifts.map(shift => [shift.id, shift]));
  for (const candidate of candidates) {
    if (id && id !== candidate.id) continue;
    const marked = markingsFromShift(candidate.shift);
    if (!marked.ok || !fitsTurnoWorkBlockLimit(marked.markings) || turnoClockMealIssue(marked.markings)) continue;
    let canonical: EscalaShift;
    try { canonical = manualCatalogShift({ catalogCode: null, shiftId: candidate.shift.id, markings: marked.markings, ...window }); }
    catch (error) {
      if (error instanceof EscalaError && error.code === "MANUAL_SHIFT_MARKINGS") continue;
      throw error;
    }
    if (geometry(canonical) !== geometry(candidate.shift)) continue;
    const shift = storedByGeometry.get(geometry(canonical)) ?? canonical;
    if (storedById.has(shift.id) && geometry(storedById.get(shift.id) as EscalaShift) !== geometry(shift)) continue;
    const choice = { catalogCode: null, shiftId: shift.id, markings: marked.markings, ...window };
    const unavailable = manualShiftIssues({ ...input, generationMode: "HOURS_ONLY", assignments: ownAssignments,
      shifts: [shift], employees: [{ ...employee, manualShiftOverrides: [choice] }] })
      .find(issue => issue.code !== "MANUAL_SHIFT_LOCK_CONFLICT");
    if (unavailable && !candidate.id.startsWith("branch:")) continue;
    result.push({ entry: { code: null, branchShiftId: candidate.id, markings: marked.markings, name: marked.markings.join(" "),
      ...(unavailable ? { unavailableReason: unavailable.message } : {}) }, shift });
  }
  return result;
}

export async function assertLocalCatalogChoice(actor: EscalaActor, workspace: CatalogWorkspace, intent: AssignedLocalCatalogIntent, tx: Prisma.TransactionClient) {
  const employee = workspace.input.employees.find(person => person.id === intent.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  const window = resolveManualShiftWindow(workspace.input, employee, intent.from, intent.until);
  const approval = await catalogApproval(actor, workspace, tx);
  const [target] = await localCatalogOptions(actor, workspace, employee, window, approval, tx, intent.id);
  if (!target || target.entry.unavailableReason || target.shift.id !== intent.shiftId || markingKey(target.entry.markings) !== markingKey(intent.markings)) {
    throw new EscalaError(409, "TURNO_OPTIONS_CHANGED", "O horário deixou de estar disponível nesta filial. Confira as opções e gere uma nova prévia.");
  }
}
