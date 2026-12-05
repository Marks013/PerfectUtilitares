import { createHash } from "node:crypto";
import type { EscalaInput } from "../types";
import { getEscala, parseEscalaInput, saveEscala } from "../service";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access";
import { canAssignCatalogShift } from "./reference-choices";
import { validateEscala } from "../validation";
import { findTurnoCatalogCode, getActiveTurnoCatalogEntry } from "./catalog";
import type { TurnoSwapPreviewDto, TurnoSwapRequest, TurnoSwapPreviewRequest, TurnoSwapApplyRequest, TurnoSwapAffectedDayDto, TurnoSwapPreservedDayDto } from "./contracts";
import { fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue } from "./domain";

import { manualCatalogShift, manualShiftIssues, materializeManualShiftOverrides, newDraftManualShiftIssues, resolveCatalogShiftWindow, withManualShiftOverride } from "./manual-override";
import { generationScenarioBasis } from "../hours-reference";
import { escalaDuration, operationalDates } from "../dates";
import { loadEscalaApproval } from "../approved-policy-service";
import { stableEscalaJson } from "../operational-input-policy";
import { firstMandatoryCoverageIncrease } from "../roster-quality";
import { checkWorkforceReady } from "../global-workforce-binding";
import { draftManualRosterEdits, manualCalendarProtection } from "../manual-roster-edit";

type SwapComputation = {
  preview: TurnoSwapPreviewDto;
  nextInput: EscalaInput;
};

function sameMarkings(left: ReturnType<typeof markingsFromShift>, right: TurnoSwapPreviewDto["target"]["markings"]): boolean {
  return left.ok && markingKey(left.markings) === markingKey(right);
}

function compareScheduleErrors(before: EscalaInput, after: EscalaInput) {
  const previous = new Map<string, number>();
  for (const issue of validateEscala(before).issues) {
    if (issue.severity !== "ERROR") continue;
    const key = stableEscalaJson(issue);
    previous.set(key, (previous.get(key) ?? 0) + 1);
  }
  const errors: TurnoSwapPreviewDto["validationIssues"] = [];
  let hasRemainingPlanErrors = false;
  let hasMandatoryDeficit = false;
  for (const issue of validateEscala(after).issues) {
    if (issue.severity !== "ERROR") continue;
    if (issue.code === "COVERAGE_DEFICIT") {
      hasMandatoryDeficit = true;
      continue;
    }
    const key = stableEscalaJson(issue);
    const unchanged = previous.get(key) ?? 0;
    if (issue.code !== "INPUT_INVALID" && unchanged) {
      previous.set(key, unchanged - 1);
      hasRemainingPlanErrors = true;
      continue;
    }
    errors.push(issue.code === "INPUT_INVALID" ? {
      code: issue.code, message: "O planejamento ficou com dados inválidos. Revise o rascunho antes de confirmar a troca.",
    } : issue);
  }
  const coverage = hasMandatoryDeficit ? firstMandatoryCoverageIncrease(before, after) : undefined;
  if (coverage) errors.push({
    code: "COVERAGE_DEFICIT", date: coverage.date,
    message: `A troca aumenta a falta de cobertura em ${coverage.sector}${coverage.role ? ` / ${coverage.role}` : ""} das ${escalaDuration(coverage.start)} às ${escalaDuration(coverage.end)}.`,
  });
  return { errors, hasRemainingPlanErrors: hasRemainingPlanErrors || hasMandatoryDeficit && !coverage };
}

async function computeSwap(actor: EscalaActor, request: TurnoSwapRequest): Promise<SwapComputation> {
  const workspace = await getEscala(actor, request.workspaceId);
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  if (workspace.revision !== request.expectedRevision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize a prévia antes de confirmar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "TURNO_PUBLISHED_IMMUTABLE", "A publicação não pode ser alterada por esta ação. Crie uma proposta em rascunho pelo fluxo autorizado.");
  checkWorkforceReady(workspace);
  const employee = workspace.input.employees.find(person => person.id === request.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  if (!canAssignCatalogShift(employee)) {
    throw new EscalaError(422, "MANUAL_SHIFT_SCHEDULE_MODE", "A troca exige uma referência de horário controlado incluída no planejamento. Não foi criado horário para ENC ou pessoa excluída.");
  }

  const window = resolveCatalogShiftWindow(workspace.input, employee, request.effectiveFrom, request.effectiveUntil);
  const visible = new Set(operationalDates(workspace.input));
  const protectedDates = manualCalendarProtection(workspace.input);
  if (!actor.admin && workspace.approvedPolicyVersionId) {
    await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, undefined, workspace.input);
  }
  if (request.catalogCode === undefined || request.branchShiftId !== undefined) {
    throw new EscalaError(422, "TURNO_CATALOG_REQUIRED", "Escolha um horário com código no catálogo global. Um horário sem código precisa ser cadastrado antes de uma nova atribuição.");
  }
  const target = await getActiveTurnoCatalogEntry(actor, request.catalogCode);

  const existingShifts = workspace.input.shifts;
  let targetShift = existingShifts.find(shift => sameMarkings(markingsFromShift(shift), target.markings));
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
  for (const assignment of workspace.input.assignments) {
    if (assignment.employeeId !== employee.id || assignment.date < window.effectiveFrom || assignment.date > window.effectiveUntil
      || !visible.has(assignment.date) || protectedDates.has(assignment.date) || !assignment.shiftId || previousCodesByShiftId.has(assignment.shiftId)) continue;
    const previousShift = currentShiftMap.get(assignment.shiftId);
    const previousMarkings = previousShift && markingsFromShift(previousShift);
    previousCodesByShiftId.set(assignment.shiftId, previousMarkings?.ok
      ? await findTurnoCatalogCode(actor, previousMarkings.markings)
      : null);
  }
  const assignments = workspace.input.assignments.map(assignment => {
    if (assignment.employeeId !== employee.id || assignment.date < window.effectiveFrom || assignment.date > window.effectiveUntil || !visible.has(assignment.date)) return assignment;
    if (assignment.kind === "ABSENCE") {
      preserved.push({ date: assignment.date, reason: "ABSENCE" });
      return assignment;
    }
    if (assignment.kind === "OFF") {
      preserved.push({ date: assignment.date, reason: "OFF" });
      return assignment;
    }
    if (assignment.kind === "HOLIDAY" || protectedDates.has(assignment.date)) {
      preserved.push({ date: assignment.date, reason: "HOLIDAY" });
      return assignment;
    }
    if (assignment.kind !== "WORK" || !assignment.shiftId) {
      preserved.push({ date: assignment.date, reason: "NO_SHIFT" });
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

  const selection = {
    catalogCode: target.code, shiftId: targetShift.id, markings: target.markings,
    ...window,
  };
  const nextEmployee = withManualShiftOverride(employee, selection);
  // A global catalog selection never changes the source of the employee's imported schedule.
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
  const referenceIssues = manualShiftIssues({
    ...nextInput, generationMode: "HOURS_ONLY",
    employees: [{ ...nextEmployee, manualShiftOverrides: [selection] }],
  });
  const clockIssues: TurnoSwapPreviewDto["validationIssues"] = [];
  if (!fitsTurnoWorkBlockLimit(target.markings)) clockIssues.push({ code: "TURNO_WORK_BLOCK_LIMIT", message: `O novo horário deve ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK} em cada período de trabalho.` });
  const mealIssue = turnoClockMealIssue(target.markings);
  if (mealIssue) clockIssues.push({ code: "MEAL_INTERVAL", message: mealIssue });
  const manualEdits = draftManualRosterEdits(workspace.input, nextInput);
  const assignmentIssues = newDraftManualShiftIssues(workspace.input, nextInput, manualEdits);
  const { errors, hasRemainingPlanErrors } = validationLevel === "FULL_SCHEDULE"
    ? compareScheduleErrors(workspace.input, nextInput) : { errors: [], hasRemainingPlanErrors: false };
  const validationIssues = [...new Map([...referenceIssues, ...clockIssues, ...errors, ...assignmentIssues].map(issue => {
    const detail = { code: issue.code, message: issue.message, ...(issue.date ? { date: issue.date } : {}) };
    return [stableEscalaJson(detail), detail];
  })).values()];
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
    hasRemainingPlanErrors,
    validationLevel,
    canApply: workspace.canEdit && !validationIssues.length,
  };
  const intent = [request.workspaceId, request.expectedRevision, request.employeeId, request.catalogCode, request.branchShiftId, request.effectiveFrom, request.effectiveUntil];
  const previewId = createHash("sha256").update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, intent, previewCore, generationScenarioBasis(nextInput)])).digest("hex");
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  return { preview: { previewId, ...previewCore }, nextInput };
}

export async function previewTurnoSwap(actor: EscalaActor, request: Omit<TurnoSwapPreviewRequest, "action">): Promise<TurnoSwapPreviewDto> {
  return (await computeSwap(actor, request)).preview;
}

export async function applyTurnoSwap(actor: EscalaActor, request: Omit<TurnoSwapApplyRequest, "action">) {
  const { preview, nextInput } = await computeSwap(actor, request);
  if (preview.previewId !== request.previewId) throw new EscalaError(409, "TURNO_PREVIEW_STALE", "A prévia mudou. Revise novamente antes de confirmar.");
  if (!preview.canApply) throw new EscalaError(422, "TURNO_VALIDATION_FAILED", "Revise os impedimentos da troca no rascunho antes de salvar.");
  return saveEscala(actor, request.workspaceId, request.expectedRevision, parseEscalaInput(nextInput), false, {
    catalogIntent: true, assignedCatalogCode: preview.target.code,
  });
}
