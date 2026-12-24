import { createHash } from "node:crypto";
import type { EscalaEmployee, EscalaInput, EscalaManualShiftOverride, EscalaShift } from "../types";
import { getEscala, parseEscalaInput, saveEscala } from "../workspace/service";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access/access";
import { canAssignCatalogShift } from "./reference-choices";
import { validateEscala } from "../validation/validation";
import { findTurnoCatalogCode, getActiveTurnoCatalogEntry } from "./catalog";
import type {
  TurnoSwapPreviewDto,
  TurnoSwapRequest,
  TurnoSwapPreviewRequest,
  TurnoSwapApplyRequest,
  TurnoSwapAffectedDayDto,
  TurnoSwapPreservedDayDto,
} from "./contracts";
import {
  fitsTurnoWorkBlockLimit,
  isValidatorIntegrationCode,
  markingKey,
  markingsFromShift,
  planningMealContext,
  TURNO_WORK_BLOCK_LIMIT_CLOCK,
  turnoClockMealIssue,
  turnoClockWorkMinutes,
} from "./domain";
import { payrollCodeClockMinutes } from "../hours/reduced-clock";
import { getValidatorTurnoClock } from "./validator-registered-clocks";
import { requireValidatorShiftWrites } from "./validator-swap";

import {
  catalogShiftId,
  manualCatalogShift,
  manualShiftIssues,
  materializeManualShiftOverrides,
  newDraftManualShiftIssues,
  resolveCatalogShiftWindow,
  restoreManualShiftReference,
  withManualShiftOverride,
} from "./manual-override";
import { generationScenarioBasis } from "../hours/hours-reference";
import { escalaDuration, operationalDates } from "../dates";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { firstMandatoryCoverageIncrease } from "../generation/roster-quality";
import { checkWorkforceReady } from "../workforce/global-workforce-binding";
import { draftManualRosterEdits, manualCalendarProtection } from "../roster/manual-roster-edit";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";

type SwapComputation = {
  preview: TurnoSwapPreviewDto;
  nextInput: EscalaInput;
};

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
    errors.push(
      issue.code === "INPUT_INVALID"
        ? {
            code: issue.code,
            message: "O planejamento ficou com dados inválidos. Revise o rascunho antes de confirmar a troca.",
          }
        : issue,
    );
  }
  const coverage = hasMandatoryDeficit ? firstMandatoryCoverageIncrease(before, after) : undefined;
  if (coverage)
    errors.push({
      code: "COVERAGE_DEFICIT",
      date: coverage.date,
      message: `A troca aumenta a falta de cobertura em ${coverage.sector}${coverage.role ? ` / ${coverage.role}` : ""} das ${escalaDuration(coverage.start)} às ${escalaDuration(coverage.end)}.`,
    });
  return { errors, hasRemainingPlanErrors };
}

async function assignedShift(
  actor: EscalaActor,
  request: TurnoSwapRequest,
  employee: EscalaEmployee,
  existingShifts: EscalaShift[],
  currentShiftMap: Map<string, EscalaShift>,
  window: Pick<EscalaManualShiftOverride, "effectiveFrom" | "effectiveUntil" | "continues">,
) {
  if (request.catalogCode === undefined || request.branchShiftId !== undefined) {
    throw new EscalaError(
      422,
      "TURNO_CATALOG_REQUIRED",
      "Escolha um horário com código no catálogo global. Um horário sem código precisa ser cadastrado antes de uma nova atribuição.",
    );
  }
  const fromValidator = isValidatorIntegrationCode(request.catalogCode);
  if (fromValidator) requireValidatorShiftWrites();
  const duration = fromValidator ? payrollCodeClockMinutes(employee, currentShiftMap) : undefined;
  if (fromValidator && duration === undefined) {
    throw new EscalaError(
      422,
      "TURNO_VALIDATOR_REDUCED_ONLY",
      "Códigos da folha só podem ser escolhidos para jornadas reduzidas confirmadas (até 6h por dia ou 8h por dia na semana de 40h).",
    );
  }
  const target = fromValidator ? await getValidatorTurnoClock(request.catalogCode) : await getActiveTurnoCatalogEntry(actor, request.catalogCode);
  if (!target) throw new EscalaError(409, "TURNO_VALIDATOR_UNAVAILABLE", "O código selecionado não está disponível em Escalas. Consulte a lista novamente.");
  if (fromValidator && target.payrollLinkOnly) {
    throw new EscalaError(
      409,
      "TURNO_PAYROLL_LINK_ONLY",
      "Este código é apenas para exportação. Para alterar o horário, use o turno que já existe em Escalas.",
    );
  }
  if (fromValidator && turnoClockWorkMinutes(target.markings).reduce((sum, period) => sum + period, 0) !== duration) {
    throw new EscalaError(422, "TURNO_VALIDATOR_DURATION", "O horário da folha precisa manter a duração da jornada reduzida.");
  }
  const candidate = manualCatalogShift({
    catalogCode: target.code,
    shiftId: catalogShiftId(fromValidator ? "validator" : "catalog", target.code, target.markings, existingShifts),
    markings: target.markings,
    ...window,
  });
  const signature = stableEscalaJson(candidate.segments);
  const catalogShift = existingShifts.find(shift => shift.id === candidate.id);
  if (catalogShift && stableEscalaJson(catalogShift.segments) !== signature) {
    throw new EscalaError(409, "TURNO_LOCAL_ID_CONFLICT", "Não foi possível materializar o código sem colidir com um identificador local.");
  }
  // Four clock marks can describe shifts with different internal break segments.
  const reusableShift = catalogShift ?? existingShifts.find(shift => stableEscalaJson(shift.segments) === signature);
  return { target, targetShift: reusableShift ?? candidate, shifts: reusableShift ? existingShifts : [...existingShifts, candidate] };
}

async function computeSwap(actor: EscalaActor, request: TurnoSwapRequest): Promise<SwapComputation> {
  const workspace = await getEscala(actor, request.workspaceId);
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  if (workspace.revision !== request.expectedRevision)
    throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão mudou. Atualize a prévia antes de confirmar.");
  if (workspace.status !== "DRAFT")
    throw new EscalaError(
      409,
      "TURNO_PUBLISHED_IMMUTABLE",
      "A publicação não pode ser alterada por esta ação. Crie uma proposta em rascunho pelo fluxo autorizado.",
    );
  checkWorkforceReady(workspace);
  const { input } = workspace;
  const employee = input.employees.find(person => person.id === request.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  if (!canAssignCatalogShift(employee)) {
    throw new EscalaError(
      422,
      "MANUAL_SHIFT_SCHEDULE_MODE",
      "A troca exige uma referência de horário controlado incluída no planejamento. Não foi criado horário para ENC ou pessoa excluída.",
    );
  }
  const visible = new Set(operationalDates(input)),
    protectedDates = manualCalendarProtection(input);
  if (!actor.admin && workspace.approvedPolicyVersionId) {
    await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, undefined, input);
  }
  const currentShiftMap = new Map(input.shifts.map(shift => [shift.id, shift]));
  const restoration = request.restoreReference
    ? (() => {
        if (!request.effectiveUntil || request.catalogCode !== undefined || request.branchShiftId !== undefined) {
          throw new EscalaError(400, "TURNO_RESTORE_SELECTION", "Informe apenas a vigência exata da alteração manual.");
        }
        const restored = restoreManualShiftReference(input, employee, request.effectiveFrom, request.effectiveUntil);
        const markings = markingsFromShift(restored.baseShift);
        if (!markings.ok) {
          throw new EscalaError(422, "TURNO_RESTORE_BASE_INVALID", "Não foi possível conferir as marcações do horário de referência original.");
        }
        return { ...restored, target: { code: null, name: restored.baseShift.name || markings.markings.join(" "), markings: markings.markings } };
      })()
    : undefined;
  const window = restoration
    ? { effectiveFrom: restoration.removed.effectiveFrom, effectiveUntil: restoration.removed.effectiveUntil, continues: undefined }
    : resolveCatalogShiftWindow(input, employee, request.effectiveFrom, request.effectiveUntil);
  const { target, targetShift, shifts }: { target: TurnoSwapPreviewDto["target"]; targetShift: EscalaShift; shifts: EscalaShift[] } = restoration
    ? { target: restoration.target, targetShift: restoration.baseShift, shifts: input.shifts }
    : await assignedShift(actor, request, employee, input.shifts, currentShiftMap, window);
  const fromValidator = target.fromValidator === true;
  const affected: TurnoSwapAffectedDayDto[] = [];
  const preserved: TurnoSwapPreservedDayDto[] = [];
  const previousCodesByShiftId = new Map<string, number | null>();
  for (const assignment of restoration ? [] : input.assignments) {
    if (
      assignment.employeeId !== employee.id ||
      assignment.date < window.effectiveFrom ||
      assignment.date > window.effectiveUntil ||
      !visible.has(assignment.date) ||
      protectedDates.has(assignment.date) ||
      !assignment.shiftId ||
      previousCodesByShiftId.has(assignment.shiftId)
    )
      continue;
    const previousShift = currentShiftMap.get(assignment.shiftId);
    const previousMarkings = previousShift && markingsFromShift(previousShift);
    previousCodesByShiftId.set(assignment.shiftId, previousMarkings?.ok ? await findTurnoCatalogCode(actor, previousMarkings.markings) : null);
  }
  const blockedByPreserved: TurnoSwapPreviewDto["validationIssues"] = [];
  const assignments = input.assignments.map(assignment => {
    if (assignment.employeeId !== employee.id || assignment.date < window.effectiveFrom || assignment.date > window.effectiveUntil) return assignment;
    if (!restoration && !visible.has(assignment.date)) return assignment;
    const restoreProtection =
      restoration &&
      assignment.kind === "WORK" &&
      assignment.shiftId !== targetShift.id &&
      (assignment.locked !== false ||
        protectedDates.has(assignment.date) ||
        !visible.has(assignment.date) ||
        assignment.shiftId !== restoration.removed.shiftId);
    if (restoreProtection) {
      preserved.push({ date: assignment.date, reason: protectedDates.has(assignment.date) ? "HOLIDAY" : assignment.locked !== false ? "LOCKED" : "MANUAL" });
      blockedByPreserved.push({
        code: "TURNO_RESTORE_PROTECTED",
        date: assignment.date,
        message: "Este dia depende de um horário diferente da referência original e foi preservado. Confira a marcação antes de remover a alteração.",
      });
      return assignment;
    }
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
    if (fromValidator && assignment.locked && assignment.shiftId !== targetShift.id) {
      preserved.push({ date: assignment.date, reason: "LOCKED" });
      return assignment;
    }
    if (restoration && assignment.shiftId === targetShift.id) return assignment;
    const oldShift = currentShiftMap.get(assignment.shiftId);
    const oldMarkings = oldShift && markingsFromShift(oldShift);
    const previousChoice = employee.manualShiftOverrides?.find(
      choice => choice.shiftId === assignment.shiftId && assignment.date >= choice.effectiveFrom && assignment.date <= choice.effectiveUntil,
    );
    const previousCatalogCode = oldMarkings?.ok
      ? previousChoice?.catalogCode !== null &&
        previousChoice?.catalogCode !== undefined &&
        markingKey(previousChoice.markings) === markingKey(oldMarkings.markings)
        ? previousChoice.catalogCode
        : (previousCodesByShiftId.get(assignment.shiftId) ?? null)
      : null;
    const next = { ...assignment, shiftId: targetShift.id };
    affected.push({
      date: assignment.date,
      previousShiftId: assignment.shiftId,
      previousCatalogCode,
      nextShiftId: targetShift.id,
      nextCatalogCode: target.code,
    });
    return next;
  });

  const selection = {
    catalogCode: target.code,
    shiftId: targetShift.id,
    markings: target.markings,
    ...window,
  };
  const nextEmployee = restoration?.employee ?? withManualShiftOverride(employee, selection);
  // A global catalog selection never changes the source of the employee's imported schedule.
  if (!actor.admin) {
    if (employee.originalShiftIds === undefined) delete nextEmployee.originalShiftIds;
    if (employee.scheduleMode === undefined) delete nextEmployee.scheduleMode;
  }
  const nextInput = materializeManualShiftOverrides({
    ...input,
    employees: input.employees.map(person => (person.id === employee.id ? nextEmployee : person)),
    shifts,
    assignments,
  });
  const validationLevel = assignments.some(day => ["WORK", "OFF", "DUTY"].includes(day.kind)) ? ("FULL_SCHEDULE" as const) : ("NO_SCHEDULE" as const);
  const referenceIssues = manualShiftIssues({
    ...nextInput,
    generationMode: "HOURS_ONLY",
    employees: [{ ...nextEmployee, manualShiftOverrides: [selection] }],
  });
  const clockIssues: TurnoSwapPreviewDto["validationIssues"] = [];
  if (!restoration && !fitsTurnoWorkBlockLimit(target.markings))
    clockIssues.push({
      code: "TURNO_WORK_BLOCK_LIMIT",
      message: `O novo horário deve ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK} em cada período de trabalho.`,
    });
  const mealIssue = restoration ? undefined : turnoClockMealIssue(target.markings, planningMealContext(input));
  if (mealIssue) clockIssues.push({ code: "MEAL_INTERVAL", message: mealIssue });
  const manualEdits = draftManualRosterEdits(workspace.input, nextInput);
  const assignmentIssues = newDraftManualShiftIssues(workspace.input, nextInput, manualEdits);
  const { errors, hasRemainingPlanErrors } =
    validationLevel === "FULL_SCHEDULE" ? compareScheduleErrors(workspace.input, nextInput) : { errors: [], hasRemainingPlanErrors: false };
  const trainingIssues: TurnoSwapPreviewDto["validationIssues"] = [];
  try {
    assertTrainingDraftUnchanged(workspace.input, nextInput);
  } catch (error) {
    if (!(error instanceof EscalaError)) throw error;
    trainingIssues.push({ code: error.code, message: error.message });
  }
  const validationIssues = [
    ...new Map(
      [...referenceIssues, ...clockIssues, ...errors, ...assignmentIssues, ...trainingIssues, ...blockedByPreserved].map(issue => {
        const detail = { code: issue.code, message: issue.message, ...(issue.date ? { date: issue.date } : {}) };
        return [stableEscalaJson(detail), detail];
      }),
    ).values(),
  ];
  const previewCore = {
    workspaceId: workspace.id,
    expectedRevision: workspace.revision,
    employeeId: employee.id,
    registration: employee.registration,
    target,
    ...(restoration ? ({ restoresReference: true } as const) : {}),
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
  const intent = [
    request.workspaceId,
    request.expectedRevision,
    request.employeeId,
    request.catalogCode,
    request.branchShiftId,
    request.effectiveFrom,
    request.effectiveUntil,
    request.restoreReference,
  ];
  const previewId = createHash("sha256")
    .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, intent, previewCore, generationScenarioBasis(nextInput)]))
    .digest("hex");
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
    catalogIntent: true,
    ...(preview.target.code === null
      ? {}
      : preview.target.fromValidator
        ? { assignedValidatorClock: { employeeId: preview.employeeId, code: preview.target.code, markings: preview.target.markings } }
        : { assignedCatalogCode: preview.target.code }),
  });
}
