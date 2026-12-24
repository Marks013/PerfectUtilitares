import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { checkWorkforceReady } from "../workforce/global-workforce-binding";
import { getEscala } from "../workspace/service";
import type { TurnoClockMarks } from "./contracts";
import { createTurnoCatalogEntry } from "./catalog";
import { manualCatalogShift, manualShiftIssues, resolveCatalogShiftWindow } from "./manual-override";
import { canAssignCatalogShift } from "./reference-choices";

export type TurnoClockCreation = { workspaceId: string; expectedRevision: number; employeeId: string; effectiveFrom: string; markings: TurnoClockMarks };

/**
 * A person who may change clocks in this branch can register the one clock a person is missing, but only when the
 * clock already passes the planning rules for that person (journey length, meal, closing time, protected days). The
 * catalog itself still applies its own meal and work-block limits when the entry is written.
 */
export async function createTurnoCatalogEntryForClock(actor: EscalaActor, request: TurnoClockCreation) {
  return createTurnoCatalogEntry(actor, request.markings, async tx => {
    const workspace = await getEscala(actor, request.workspaceId);
    await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode, tx);
    await requireEscalaCapability(actor, "workspace.save", workspace.input.branchCode, tx);
    if (workspace.revision !== request.expectedRevision)
      throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize a prévia antes de confirmar.");
    if (workspace.status !== "DRAFT") throw new EscalaError(409, "TURNO_PUBLISHED_IMMUTABLE", "Abra uma proposta em rascunho para atribuir turnos.");
    checkWorkforceReady(workspace);
    const employee = workspace.input.employees.find(person => person.id === request.employeeId);
    if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
    if (!canAssignCatalogShift(employee))
      throw new EscalaError(422, "MANUAL_SHIFT_SCHEDULE_MODE", "A troca exige uma referência de horário controlado incluída no planejamento.");
    if (!actor.admin && workspace.approvedPolicyVersionId) await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, undefined, workspace.input);
    const window = resolveCatalogShiftWindow(workspace.input, employee, request.effectiveFrom);
    const choice = { catalogCode: null, shiftId: `catalog-${request.markings.join("-")}`, markings: request.markings, ...window };
    const shift = manualCatalogShift(choice);
    const own = workspace.input.assignments.filter(day => day.employeeId === employee.id);
    const issue = manualShiftIssues({
      ...workspace.input,
      generationMode: "HOURS_ONLY",
      assignments: own,
      shifts: [...workspace.input.shifts.filter(item => item.id !== shift.id), shift],
      employees: [{ ...employee, manualShiftOverrides: [choice] }],
    }).find(item => item.code !== "MANUAL_SHIFT_LOCK_CONFLICT");
    if (issue) throw new EscalaError(422, "TURNO_CLOCK_OUTSIDE_RULES", `Este horário não pode ser cadastrado para esta pessoa: ${issue.message}`);
  });
}
