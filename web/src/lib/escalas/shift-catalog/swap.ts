import { createHash } from "node:crypto";
import type { EscalaInput } from "../types";
import { getEscala, parseEscalaInput, saveEscala } from "../service";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access";
import { canAssignCatalogShift } from "./reference-choices";
import { validateEscala } from "../validation";
import { findTurnoCatalogCode, getActiveTurnoCatalogEntry } from "./catalog";
import type { TurnoSwapPreviewDto, TurnoSwapRequest, TurnoSwapPreviewRequest, TurnoSwapApplyRequest, TurnoSwapAffectedDayDto, TurnoSwapPreservedDayDto } from "./contracts";
import { fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue } from "./domain";

import { manualAssignmentIssues, manualCatalogShift, manualShiftIssues, materializeManualShiftOverrides, resolveManualShiftWindow, withManualShiftOverride } from "./manual-override";
import { generationScenarioBasis } from "../hours-reference";
import { workbookHistoryDates } from "../dates";
import { type AssignedLocalCatalogIntent, catalogApproval, contextualCatalogReferences, localCatalogOptions } from "./local-options";

type SwapComputation = {
  preview: TurnoSwapPreviewDto;
  nextInput: EscalaInput;
  localIntent?: AssignedLocalCatalogIntent;
};

function sameMarkings(left: ReturnType<typeof markingsFromShift>, right: TurnoSwapPreviewDto["target"]["markings"]): boolean {
  return left.ok && markingKey(left.markings) === markingKey(right);
}

async function computeSwap(actor: EscalaActor, request: TurnoSwapRequest): Promise<SwapComputation> {
  if ((request.catalogCode === undefined) === (request.branchShiftId === undefined)) {
    throw new EscalaError(422, "TURNO_INVALID_COMMAND", "Escolha um único horário para a troca.");
  }
  const workspace = await getEscala(actor, request.workspaceId);
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  if (workspace.revision !== request.expectedRevision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize a prévia antes de confirmar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "TURNO_PUBLISHED_IMMUTABLE", "A publicação não pode ser alterada por esta ação. Crie uma proposta em rascunho pelo fluxo autorizado.");
  const employee = workspace.input.employees.find(person => person.id === request.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  if (!canAssignCatalogShift(employee)) {
    throw new EscalaError(422, "MANUAL_SHIFT_SCHEDULE_MODE", "A troca exige uma referência de horário controlado incluída no planejamento. Não foi criado horário para ENC ou pessoa excluída.");
  }

  const window = resolveManualShiftWindow(workspace.input, employee, request.effectiveFrom, request.effectiveUntil);
  const approval = await catalogApproval(actor, workspace);
  const [local] = request.branchShiftId === undefined ? [] : await localCatalogOptions(actor, workspace, employee, window, approval, undefined, request.branchShiftId);
  const target = request.catalogCode === undefined ? local?.entry : await getActiveTurnoCatalogEntry(actor, request.catalogCode);
  if (!target || (!actor.admin && target.code !== null && !contextualCatalogReferences(workspace, employee, approval)
    .some(shift => sameMarkings(markingsFromShift(shift), target.markings)))) {
    throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "O turno não está disponível para este colaborador e período.");
  }

  const existingShifts = workspace.input.shifts;
  let targetShift = local?.shift ?? existingShifts.find(shift => sameMarkings(markingsFromShift(shift), target.markings));
  const candidate = manualCatalogShift({ catalogCode: target.code, shiftId: `catalog-${target.code}`, markings: target.markings, ...window });
  if (!targetShift) {
    const idCollision = existingShifts.find(shift => shift.id === candidate.id);
    if (idCollision && !sameMarkings(markingsFromShift(idCollision), target.markings)) {
      throw new EscalaError(409, "TURNO_LOCAL_ID_CONFLICT", "Não foi possível materializar o código sem colidir com um identificador local.");
    }
    targetShift = idCollision ?? candidate;
  }

  const affected: TurnoSwapAffectedDayDto[] = [];
  const preserved: TurnoSwapPreservedDayDto[] = [];
  const currentShiftMap = new Map(existingShifts.map(shift => [shift.id, shift]));
  const previousCodesByShiftId = new Map<string, number | null>();
  const history = workbookHistoryDates(workspace.input);
  for (const assignment of workspace.input.assignments) {
    if (assignment.employeeId !== employee.id || assignment.date < window.effectiveFrom || assignment.date > window.effectiveUntil
      || history.has(assignment.date) || !assignment.shiftId || previousCodesByShiftId.has(assignment.shiftId)) continue;
    const previousShift = currentShiftMap.get(assignment.shiftId);
    const previousMarkings = previousShift && markingsFromShift(previousShift);
    previousCodesByShiftId.set(assignment.shiftId, previousMarkings?.ok
      ? await findTurnoCatalogCode(actor, previousMarkings.markings)
      : null);
  }
  const assignments = workspace.input.assignments.map(assignment => {
    if (assignment.employeeId !== employee.id || assignment.date < window.effectiveFrom || assignment.date > window.effectiveUntil || history.has(assignment.date)) return assignment;
    if (assignment.kind === "ABSENCE") {
      preserved.push({ date: assignment.date, reason: "ABSENCE" });
      return assignment;
    }
    if (assignment.kind === "OFF") {
      preserved.push({ date: assignment.date, reason: "OFF" });
      return assignment;
    }
    if (assignment.kind === "HOLIDAY") {
      preserved.push({ date: assignment.date, reason: "HOLIDAY" });
      return assignment;
    }
    if (assignment.kind !== "WORK" || !assignment.shiftId) {
      preserved.push({ date: assignment.date, reason: "NO_SHIFT" });
      return assignment;
    }
    if (assignment.locked === true) {
      preserved.push({ date: assignment.date, reason: "LOCKED" });
      return assignment;
    }
    if (assignment.locked !== false) {
      preserved.push({ date: assignment.date, reason: "MANUAL" });
      return assignment;
    }
    const oldShift = currentShiftMap.get(assignment.shiftId);
    const oldMarkings = oldShift && markingsFromShift(oldShift);
    const previousCatalogCode = oldMarkings?.ok ? previousCodesByShiftId.get(assignment.shiftId) ?? null : null;
    const next = { ...assignment, shiftId: (targetShift as NonNullable<typeof targetShift>).id };
    affected.push({
      date: assignment.date,
      previousShiftId: assignment.shiftId,
      previousCatalogCode,
      nextShiftId: (targetShift as NonNullable<typeof targetShift>).id,
      nextCatalogCode: target.code,
    });
    return next;
  });

  const nextEmployee = withManualShiftOverride(employee, {
    catalogCode: target.code, shiftId: targetShift.id, markings: target.markings,
    ...window,
  });
  // A branch may choose an approved shift but must not create or alter imported provenance.
  if (!actor.admin) {
    if (employee.originalShiftIds === undefined) delete nextEmployee.originalShiftIds;
    if (employee.scheduleMode === undefined) delete nextEmployee.scheduleMode;
  }
  const nextInput = materializeManualShiftOverrides({
    ...workspace.input,
    employees: workspace.input.employees.map(person => person.id === employee.id ? nextEmployee : person),
    shifts: existingShifts.some(shift => shift.id === (targetShift as NonNullable<typeof targetShift>).id) ? existingShifts : [...existingShifts, targetShift],
    assignments,
  });
  const validationLevel = assignments.some(day => ["WORK", "OFF", "DUTY"].includes(day.kind)) ? "FULL_SCHEDULE" as const : "NO_SCHEDULE" as const;
  const referenceIssues = manualShiftIssues({ ...nextInput, employees: [nextEmployee], generationMode: "HOURS_ONLY" });
  const clockIssues = [];
  if (target.code === null && target.unavailableReason) {
    clockIssues.push({ code: "TURNO_OPTION_INCOMPATIBLE", message: target.unavailableReason });
  }
  if (!fitsTurnoWorkBlockLimit(target.markings)) clockIssues.push({ code: "TURNO_WORK_BLOCK_LIMIT", message: `O novo horário deve ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK} em cada período de trabalho.` });
  const mealIssue = turnoClockMealIssue(target.markings);
  if (mealIssue) clockIssues.push({ code: "MEAL_INTERVAL", message: mealIssue });
  const assignmentIssues = manualAssignmentIssues(nextInput);
  const validation = validationLevel === "FULL_SCHEDULE" ? validateEscala(nextInput) : null;
  const validationIssues = [...(validation?.issues ?? []), ...referenceIssues, ...assignmentIssues].map(issue => ({
    code: issue.code,
    message: issue.message,
    ...(issue.date ? { date: issue.date } : {}),
  }));
  validationIssues.push(...clockIssues);
  const previewCore = {
    workspaceId: workspace.id,
    expectedRevision: workspace.revision,
    employeeId: employee.id,
    registration: employee.registration,
    target,
    effectiveFrom: window.effectiveFrom,
    effectiveUntil: window.effectiveUntil,
    continues: window.continues === true,
    affected,
    preserved,
    validationIssues,
    validationLevel,
    canApply: workspace.canEdit && (validation?.valid ?? true) && !referenceIssues.length && !assignmentIssues.length && !clockIssues.length,
  };
  const intent = [request.workspaceId, request.expectedRevision, request.employeeId, request.catalogCode, request.branchShiftId, request.effectiveFrom, request.effectiveUntil];
  const previewId = createHash("sha256").update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, intent, previewCore, generationScenarioBasis(nextInput)])).digest("hex");
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  return { preview: { previewId, ...previewCore }, nextInput,
    ...(target.code === null ? { localIntent: { id: target.branchShiftId, employeeId: employee.id,
      markings: target.markings, shiftId: targetShift.id, from: window.effectiveFrom, until: window.effectiveUntil } } : {}) };
}

export async function previewTurnoSwap(actor: EscalaActor, request: Omit<TurnoSwapPreviewRequest, "action">): Promise<TurnoSwapPreviewDto> {
  return (await computeSwap(actor, request)).preview;
}

export async function applyTurnoSwap(actor: EscalaActor, request: Omit<TurnoSwapApplyRequest, "action">) {
  const { preview, nextInput, localIntent } = await computeSwap(actor, request);
  if (preview.previewId !== request.previewId) throw new EscalaError(409, "TURNO_PREVIEW_STALE", "A prévia mudou. Revise novamente antes de confirmar.");
  if (!preview.canApply) throw new EscalaError(422, "TURNO_VALIDATION_FAILED", "A troca não passou pela validação integral da grade.");
  return saveEscala(actor, request.workspaceId, request.expectedRevision, parseEscalaInput(nextInput), false, {
    catalogIntent: true, ...(localIntent ? { assignedLocalCatalog: localIntent } : { assignedCatalogCode: request.catalogCode }),
  });
}
