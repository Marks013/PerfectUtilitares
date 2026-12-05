import { getEscala } from "../service";
import { requireEscalaCapability, type EscalaActor } from "../access";
import { loadEscalaApproval } from "../approved-policy-service";
import { EscalaError } from "../errors";
import { checkWorkforceReady } from "../global-workforce-binding";
import { listTurnoCatalog } from "./catalog";
import { turnoCatalogOptionsSchema, type TurnoCatalogOptionsRequest, type TurnoCatalogOptionsDto } from "./flow-contracts";
import { manualCatalogShift, manualShiftIssues, resolveCatalogShiftWindow } from "./manual-override";
import { canAssignCatalogShift } from "./reference-choices";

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

export async function listTurnoCatalogOptions(actor: EscalaActor, value: TurnoCatalogOptionsRequest): Promise<TurnoCatalogOptionsDto> {
  const parsed = turnoCatalogOptionsSchema.safeParse(value);
  if (!parsed.success) throw new EscalaError(400, "TURNO_INVALID_OPTIONS", "Confira pessoa, revisão, datas e paginação.");
  const request = parsed.data;
  const { workspace, employee, window } = await optionsContext(actor, request);
  const context = { workspaceId: workspace.id, revision: workspace.revision, employeeId: employee.id,
    effectiveFrom: window.effectiveFrom, effectiveUntil: window.effectiveUntil };
  if (!canAssignCatalogShift(employee)) return { context, entries: [], nextCursor: null, pageSize: request.limit };

  // Searching the catalog never exposes people, clocks inferred from a draft, or branch approvals.
  const page = await listTurnoCatalog(actor, request.search, request.cursor, request.limit, true);
  const latest = await optionsContext(actor, request);
  if (workspace.approvedPolicyVersionId !== latest.workspace.approvedPolicyVersionId || window.effectiveUntil !== latest.window.effectiveUntil
    || !canAssignCatalogShift(latest.employee)) {
    throw new EscalaError(409, "TURNO_OPTIONS_CHANGED", "A configuração mudou. Consulte as opções novamente.");
  }
  const ownAssignments = workspace.input.assignments.filter(day => day.employeeId === employee.id);
  const entries = page.entries.map(entry => {
    const choice = { catalogCode: entry.code, shiftId: `catalog-${entry.code}`, markings: entry.markings, ...window };
    try {
      const shift = manualCatalogShift(choice);
      const incompatible = manualShiftIssues({ ...workspace.input, generationMode: "HOURS_ONLY", assignments: ownAssignments,
        shifts: [...workspace.input.shifts.filter(item => item.id !== shift.id), shift],
        employees: [{ ...employee, manualShiftOverrides: [choice] }] })
        .find(issue => issue.code !== "MANUAL_SHIFT_LOCK_CONFLICT");
      return incompatible ? { ...entry, unavailableReason: incompatible.message } : entry;
    } catch (error) {
      if (!(error instanceof EscalaError)) throw error;
      return { ...entry, unavailableReason: error.message };
    }
  });
  return { ...page, context, entries };
}
