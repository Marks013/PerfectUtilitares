import { prisma } from "@/lib/prisma";
import { getEscala } from "../service";
import { requireEscalaCapability, type EscalaActor } from "../access";
import { stableEscalaJson } from "../operational-input-policy";
import { EscalaError } from "../errors";
import { canAssignCatalogShift } from "./reference-choices";
import { clockMinutes, markingKey, markingsFromShift, minutesClock } from "./domain";
import { turnoCatalogOptionsSchema, type TurnoCatalogOptionsRequest, type TurnoCatalogOptionsDto } from "./flow-contracts";
import type { TurnoCatalogEntryDto } from "./contracts";
import { catalogApproval, contextualCatalogReferences, localCatalogOptions } from "./local-options";
import { resolveManualShiftWindow } from "./manual-override";

async function eligibleContext(actor: EscalaActor, request: TurnoCatalogOptionsRequest) {
  const workspace = await getEscala(actor, request.workspaceId);
  await requireEscalaCapability(actor, "shift.manage", workspace.input.branchCode);
  if (workspace.revision !== request.expectedRevision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "O planejamento mudou. Atualize as opções.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "TURNO_PUBLISHED_IMMUTABLE", "Abra uma proposta em rascunho para atribuir turnos.");
  const employee = workspace.input.employees.find(person => person.id === request.employeeId);
  if (!employee) throw new EscalaError(404, "TURNO_EMPLOYEE_NOT_FOUND", "O colaborador não pertence a esta revisão.");
  const window = resolveManualShiftWindow(workspace.input, employee, request.effectiveFrom, request.effectiveUntil);
  const approval = await catalogApproval(actor, workspace);
  let permitted: Set<string> | null = null;
  if (!actor.admin) {
    permitted = new Set(contextualCatalogReferences(workspace, employee, approval).flatMap(shift => {
      const result = markingsFromShift(shift);
      return result.ok ? [markingKey(result.markings)] : [];
    }));
  }
  const eligible = canAssignCatalogShift(employee);
  if (!eligible) permitted = new Set();
  const local = eligible && !actor.admin ? (await localCatalogOptions(actor, workspace, employee, window, approval)).map(({ entry }) => entry) : [];
  return { workspace, permitted, local, window };
}

export async function listTurnoCatalogOptions(actor: EscalaActor, value: TurnoCatalogOptionsRequest): Promise<TurnoCatalogOptionsDto> {
  const parsed = turnoCatalogOptionsSchema.safeParse(value);
  if (!parsed.success) throw new EscalaError(400, "TURNO_INVALID_OPTIONS", "Confira pessoa, revisão, datas e paginação.");
  const request = parsed.data, initial = await eligibleContext(actor, request);
  const tuples = initial.permitted === null ? null : [...initial.permitted].map(key => {
    const [firstIn, firstOut, secondIn, secondOut] = key.split("|").map(value => clockMinutes(value) as number);
    return { firstIn, firstOut, secondIn, secondOut };
  });
  const search = request.search.toLocaleLowerCase("pt-BR");
  const numericCursor = typeof request.cursor === "number" ? request.cursor : 0;
  const localOffset = typeof request.cursor === "string" ? Number(request.cursor.slice(2)) : 0;
  if (actor.admin && typeof request.cursor === "string") {
    throw new EscalaError(400, "TURNO_INVALID_OPTIONS", "A paginação desta consulta não corresponde às opções disponíveis.");
  }
  // Filtering before paging avoids presenting a global page as a contextual result.
  const entries: TurnoCatalogEntryDto[] = [];
  let cursor = actor.admin ? numericCursor : 0;
  if (tuples === null || tuples.length) {
    while (!actor.admin || entries.length <= request.limit) {
      const rows = await prisma.shiftCatalogEntry.findMany({ where: { tenantId: actor.tenantId, archivedAt: null, code: { gt: cursor },
        ...(tuples ? { OR: tuples } : {}) }, orderBy: { code: "asc" }, take: 100,
        select: { code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true } });
      for (const row of rows) {
        const marks = [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock);
        if (marks.some(mark => mark === null)) throw new EscalaError(500, "TURNO_CATALOG_CORRUPT", "O catálogo contém um horário inválido.");
        const markings = marks as [string, string, string, string];
        if (!initial.permitted || initial.permitted.has(markingKey(markings))) {
          const name = markings.join(" ");
          if (!search || `${row.code} ${name}`.toLocaleLowerCase("pt-BR").includes(search)) entries.push({ code: row.code, name, markings });
        }
      }
      if (rows.length < 100 || actor.admin && entries.length > request.limit) break;
      const next = rows.at(-1)?.code ?? cursor;
      if (next <= cursor) throw new EscalaError(503, "TURNO_OPTIONS_UNAVAILABLE", "Não foi possível continuar a consulta.");
      cursor = next;
    }
  }
  const latest = await eligibleContext(actor, request);
  if (initial.workspace.approvedPolicyVersionId !== latest.workspace.approvedPolicyVersionId
    || initial.window.effectiveUntil !== latest.window.effectiveUntil
    || stableEscalaJson(initial.local) !== stableEscalaJson(latest.local)
    || stableEscalaJson(initial.permitted === null ? null : [...initial.permitted].sort()) !== stableEscalaJson(latest.permitted === null ? null : [...latest.permitted].sort())) {
    throw new EscalaError(409, "TURNO_OPTIONS_CHANGED", "A configuração mudou. Consulte as opções novamente.");
  }
  const globalMarks = new Set(entries.map(entry => markingKey(entry.markings)));
  const local = initial.local.filter(entry => {
    const key = markingKey(entry.markings);
    if (globalMarks.has(key) || search && !entry.name.toLocaleLowerCase("pt-BR").includes(search)) return false;
    globalMarks.add(key);
    return true;
  }).sort((a, b) => Number(Boolean(a.unavailableReason)) - Number(Boolean(b.unavailableReason))
    || a.name.localeCompare(b.name, "pt-BR") || a.branchShiftId.localeCompare(b.branchShiftId));
  const unavailable = new Map(initial.local.flatMap(entry => entry.unavailableReason ? [[markingKey(entry.markings), entry.unavailableReason] as const] : []));
  const globals = typeof request.cursor === "string" ? [] : entries.filter(entry => entry.code > numericCursor).map(entry => {
    const unavailableReason = unavailable.get(markingKey(entry.markings));
    return unavailableReason ? { ...entry, unavailableReason } : entry;
  });
  const combined = [...globals, ...local.slice(localOffset)];
  const page = combined.slice(0, request.limit);
  const last = page.at(-1);
  const nextCursor = combined.length > request.limit && last
    ? last.code === null ? `L:${localOffset + page.length - globals.length}` : String(last.code)
    : null;
  return { context: { workspaceId: request.workspaceId, revision: request.expectedRevision, employeeId: request.employeeId,
    effectiveFrom: initial.window.effectiveFrom, effectiveUntil: initial.window.effectiveUntil }, entries: page,
    nextCursor, pageSize: request.limit };
}
