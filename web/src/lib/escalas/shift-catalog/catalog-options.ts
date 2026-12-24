import { getEscala } from "../workspace/service";
import { requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { EscalaError } from "../errors";
import { checkWorkforceReady } from "../workforce/global-workforce-binding";
import { operationalDates } from "../dates";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import { listTurnoCatalog } from "./catalog";
import { isValidatorIntegrationCode, markingKey, markingsFromShift, turnoClockWorkMinutes } from "./domain";
import { turnoCatalogOptionsSchema, type TurnoCatalogOptionsRequest, type TurnoCatalogOptionsDto } from "./flow-contracts";
import { manualCatalogShift, manualShiftIssues, resolveCatalogShiftWindow } from "./manual-override";
import { payrollReferenceCutoverPaused } from "./payroll-reference-cutover";
import { canAssignCatalogShift } from "./reference-choices";
import { payrollCodeClockMinutes } from "../hours/reduced-clock";
import { listValidatorTurnoClocks, registeredValidatorClocks } from "./validator-registered-clocks";
import { validatorShiftWritesEnabled } from "./validator-swap";

async function optionsContext(actor: EscalaActor, request: TurnoCatalogOptionsRequest) {
  const workspace = await getEscala(actor, request.workspaceId);
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  if (workspace.revision !== request.expectedRevision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "O planejamento mudou. Atualize as opções.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "TURNO_PUBLISHED_IMMUTABLE", "Abra uma proposta em rascunho para atribuir turnos.");
  checkWorkforceReady(workspace);
  const employee = workspace.input.employees.find(person => person.id === request.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  const window = resolveCatalogShiftWindow(workspace.input, employee, request.effectiveFrom, request.effectiveUntil);
  if (!actor.admin && workspace.approvedPolicyVersionId) {
    await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, undefined, workspace.input);
  }
  return { workspace, employee, window };
}

async function currentPayrollClock(
  input: EscalaInput,
  employee: EscalaEmployee,
  duration: number,
  window: { effectiveFrom: string; effectiveUntil: string },
  shifts: ReadonlyMap<string, EscalaShift>,
): Promise<TurnoCatalogOptionsDto["currentPayrollReference"]> {
  if (payrollReferenceCutoverPaused()) return;
  const dates = operationalDates(input).filter(
    date =>
      date >= window.effectiveFrom && date <= window.effectiveUntil && date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil),
  );
  if (!dates.length) return;
  const activeDates = new Set(dates);
  const work = input.assignments.filter(day => day.employeeId === employee.id && day.kind === "WORK" && activeDates.has(day.date));
  const base = employee.manualShiftBaseIds ?? employee.shiftIds;
  const fixed = employee.fixedImportedShiftId;
  const ids = work.length ? work.map(day => day.shiftId) : fixed && base.includes(fixed) ? [fixed] : base;
  const marksFor = (id: string | undefined) => {
    const shift = id ? shifts.get(id) : undefined;
    const result = shift ? markingsFromShift(shift) : undefined;
    return result?.ok ? result.markings : undefined;
  };
  const markings = marksFor(ids[0]);
  if (!markings || (!work.length && ids.length !== 1) || turnoClockWorkMinutes(markings).reduce((sum, minutes) => sum + minutes, 0) !== duration) return;
  const key = markingKey(markings);
  const sameClock = (id: string | undefined) => {
    const marks = marksFor(id);
    return marks !== undefined && markingKey(marks) === key;
  };
  if (!ids.every(sameClock)) return;
  const manual = (employee.manualShiftOverrides ?? []).filter(choice => dates.some(date => date >= choice.effectiveFrom && date <= choice.effectiveUntil));
  if (
    manual.some(choice => !sameClock(choice.shiftId) || markingKey(choice.markings) !== key) ||
    dates.some(date => employee.manualShiftByDate?.[date] !== undefined && !sameClock(employee.manualShiftByDate[date]))
  )
    return;

  const reference = (await registeredValidatorClocks([markings])).get(key);
  if (
    !reference?.code ||
    reference.conflict ||
    manual.some(choice => choice.catalogCode !== null && isValidatorIntegrationCode(choice.catalogCode) && choice.catalogCode !== reference.code)
  )
    return;
  return { code: String(reference.code).padStart(4, "0"), markings };
}

export async function listTurnoCatalogOptions(actor: EscalaActor, value: TurnoCatalogOptionsRequest): Promise<TurnoCatalogOptionsDto> {
  const parsed = turnoCatalogOptionsSchema.safeParse(value);
  if (!parsed.success) throw new EscalaError(400, "TURNO_INVALID_OPTIONS", "Confira pessoa, revisão, datas e paginação.");
  const request = parsed.data;
  const { workspace, employee, window } = await optionsContext(actor, request);
  const context = {
    workspaceId: workspace.id,
    revision: workspace.revision,
    employeeId: employee.id,
    effectiveFrom: window.effectiveFrom,
    effectiveUntil: window.effectiveUntil,
  };
  if (!canAssignCatalogShift(employee)) return { context, entries: [], nextCursor: null, pageSize: request.limit };

  // Searching the catalog never exposes people, clocks inferred from a draft, or branch approvals.
  const page = await listTurnoCatalog(actor, request.search, request.cursor, request.limit, true);
  const shifts = new Map(workspace.input.shifts.map(shift => [shift.id, shift]));
  const duration = payrollCodeClockMinutes(employee, shifts);
  const validatorSearchAvailable = duration === undefined ? undefined : validatorShiftWritesEnabled();
  const currentPayrollReference = duration === undefined ? undefined : await currentPayrollClock(workspace.input, employee, duration, window, shifts);
  const query = request.search.trim().replace(/\s*[/–—-]\s*|\s+/gu, " ");
  const validatorOptions =
    validatorSearchAvailable && request.cursor === 0 && duration !== undefined
      ? (await listValidatorTurnoClocks(duration)).filter(
          entry => (entry.validatorCodeText ?? String(entry.code)).includes(query) || entry.markings.join(" ").includes(query),
        )
      : [];
  const latest = await optionsContext(actor, request);
  if (
    workspace.approvedPolicyVersionId !== latest.workspace.approvedPolicyVersionId ||
    window.effectiveUntil !== latest.window.effectiveUntil ||
    !canAssignCatalogShift(latest.employee)
  ) {
    throw new EscalaError(409, "TURNO_OPTIONS_CHANGED", "A configuração mudou. Consulte as opções novamente.");
  }
  const ownAssignments = workspace.input.assignments.filter(day => day.employeeId === employee.id);
  const check = (entry: TurnoCatalogOptionsDto["entries"][number]) => {
    const choice = { catalogCode: entry.code, shiftId: `${entry.fromValidator ? "validator" : "catalog"}-${entry.code}`, markings: entry.markings, ...window };
    try {
      const shift = manualCatalogShift(choice);
      const incompatible = manualShiftIssues({
        ...workspace.input,
        generationMode: "HOURS_ONLY",
        assignments: ownAssignments,
        shifts: [...workspace.input.shifts.filter(item => item.id !== shift.id), shift],
        employees: [{ ...employee, manualShiftOverrides: [choice] }],
      }).find(issue => issue.code !== "MANUAL_SHIFT_LOCK_CONFLICT");
      return incompatible ? { ...entry, unavailableReason: incompatible.message } : entry;
    } catch (error) {
      if (!(error instanceof EscalaError)) throw error;
      return { ...entry, unavailableReason: error.message };
    }
  };
  const validatorEntries = validatorOptions.filter(entry => String(entry.code).padStart(4, "0") !== currentPayrollReference?.code).map(check);
  return {
    ...page,
    context,
    entries: page.entries.map(check),
    ...(validatorEntries.length ? { validatorEntries } : {}),
    ...(currentPayrollReference ? { currentPayrollReference } : {}),
    ...(validatorSearchAvailable !== undefined ? { validatorSearchAvailable } : {}),
  };
}
