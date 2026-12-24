import { z } from "zod";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { allowedBranches, requireEscalaCapability, type EscalaActor } from "@/lib/escalas/access/access";
import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { escalaFailure, escalaJson } from "../http";
import { createTurnoCatalogEntry, listTurnoCatalog, setTurnoCatalogArchived, syncTurnoCatalog } from "@/lib/escalas/shift-catalog/catalog";
import { applyCatalogMaintenance, getTurnoCatalogSeal, previewCatalogMaintenance } from "@/lib/escalas/shift-catalog/catalog-maintenance";
import { CATALOG_MAINTENANCE_OPERATIONS } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { applyPayrollReferencesCommand, previewPayrollReferencesCommand } from "@/lib/escalas/shift-catalog/payroll-reference-contracts";
import { applyPayrollReferences, previewPayrollReferences } from "@/lib/escalas/shift-catalog/payroll-reference-copy";
import { createTurnoCatalogEntryForClock } from "@/lib/escalas/shift-catalog/catalog-for-clock";
import { deleteTurnoCatalogEntry, listShiftRegistry, updateTurnoCatalogEntry } from "@/lib/escalas/shift-catalog/catalog-edit";
import { applyTurnoSwap, previewTurnoSwap } from "@/lib/escalas/shift-catalog/swap";
import { PAYROLL_REFERENCE_MAX_CODE } from "@/lib/escalas/shift-catalog/domain";

export const runtime = "nodejs";
const id = z.string().min(1).max(100);
const revision = z.number().int().min(1).max(2_000_000_000);
const clockDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const catalogCode = z.number().int().min(1500).max(2_000_000_000);
const assignableCode = z.union([catalogCode, z.number().int().min(1).max(PAYROLL_REFERENCE_MAX_CODE)]);
const clock = z.string().length(5);
const createCatalog = z.object({ action: z.literal("CREATE_CATALOG"), markings: z.tuple([clock, clock, clock, clock]) }).strict();
const createClock = z
  .object({
    action: z.literal("CREATE_CLOCK"),
    workspaceId: id,
    expectedRevision: revision,
    employeeId: id,
    effectiveFrom: clockDate,
    markings: z.tuple([clock, clock, clock, clock]),
  })
  .strict();
const changeCatalog = z.object({ action: z.literal("SET_CATALOG_ARCHIVED"), code: catalogCode, archived: z.boolean(), confirm: z.literal(true) }).strict();
const editableCode = z.number().int().min(1).max(2_000_000_000);
const clockMarks = z.tuple([clock, clock, clock, clock]);
const deleteEntry = z
  .object({ action: z.literal("DELETE_CATALOG_ENTRY"), code: editableCode, expectedMarkings: clockMarks, confirm: z.literal(true) })
  .strict();
const updateEntry = z
  .object({
    action: z.literal("UPDATE_CATALOG_ENTRY"),
    code: editableCode,
    nextCode: editableCode,
    expectedMarkings: clockMarks,
    markings: clockMarks,
    confirm: z.literal(true),
  })
  .strict();
const previewId = z.string().regex(/^[a-f0-9]{64}$/);
const maintenanceOperation = z.enum(CATALOG_MAINTENANCE_OPERATIONS);
const previewMaintenance = z.object({ action: z.literal("PREVIEW_CATALOG_MAINTENANCE"), operation: maintenanceOperation }).strict();
const applyMaintenance = z
  .object({ action: z.literal("APPLY_CATALOG_MAINTENANCE"), operation: maintenanceOperation, previewId, confirm: z.literal(true) })
  .strict();
const sync = z
  .object({
    action: z.literal("SYNC"),
    sources: z
      .array(
        z
          .object({
            workspaceId: id,
            expectedRevision: revision,
            localShiftIds: z.array(id).min(1).max(120),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    confirm: z.literal(true),
  })
  .strict();
const swapCore = {
  workspaceId: id,
  expectedRevision: revision,
  employeeId: id,
  catalogCode: assignableCode.optional(),
  restoreReference: z.literal(true).optional(),
  effectiveFrom: clockDate,
  effectiveUntil: clockDate.optional(),
};
const validSwapSelection = (value: { restoreReference?: true; catalogCode?: number; effectiveUntil?: string }) =>
  value.restoreReference ? value.catalogCode === undefined && value.effectiveUntil !== undefined : value.catalogCode !== undefined;
const preview = z
  .object({ action: z.literal("PREVIEW_SWAP"), ...swapCore })
  .strict()
  .refine(validSwapSelection);
const apply = z
  .object({ action: z.literal("APPLY_SWAP"), ...swapCore, previewId, confirm: z.literal(true) })
  .strict()
  .refine(validSwapSelection);
const command = z.discriminatedUnion("action", [
  sync,
  preview,
  apply,
  createCatalog,
  createClock,
  changeCatalog,
  deleteEntry,
  updateEntry,
  previewMaintenance,
  applyMaintenance,
  previewPayrollReferencesCommand,
  applyPayrollReferencesCommand,
]);

const registryQuery = z
  .object({
    view: z.literal("registry"),
    search: z.string().max(48).default(""),
    filter: z.enum(["ALL", "PAYROLL", "CATALOG", "ARCHIVED"]).default("ALL"),
    cursor: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
  })
  .strict();

async function registry(request: Request, actor: EscalaActor, params: URLSearchParams) {
  const parsed = registryQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_QUERY", "Informe uma busca, um filtro e uma página válidos.");
  try {
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-read", limit: 60, windowMs: 60_000 });
    if (limited) return limited;
    return escalaJson(await listShiftRegistry(actor, parsed.data.search, parsed.data.filter, parsed.data.cursor));
  } catch (error) {
    return escalaFailure(error);
  }
}

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const params = new URL(request.url).searchParams;
  if (params.get("view") === "registry") return registry(request, guard.actor, params);
  if (!guard.actor.admin && !params.has("branchCode")) {
    return jsonError(403, "ESCALA_ACTION_FORBIDDEN", "Consulte o catálogo pelo horário padrão na Base Global.");
  }
  const parsed = z
    .object({
      branchCode: z.string().trim().min(1).max(160).transform(canonicalBranchCode).optional(),
      search: z.string().max(48).default(""),
      cursor: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(30),
    })
    .strict()
    .safeParse({
      branchCode: params.get("branchCode") ?? undefined,
      search: params.get("search") ?? "",
      cursor: params.get("cursor") ?? "0",
      limit: params.get("limit") ?? "30",
    });
  if (!parsed.success || params.getAll("branchCode").length > 1) return jsonError(400, "TURNO_INVALID_QUERY", "Informe uma filial, busca e página válidas.");
  try {
    const { branchCode, search, cursor, limit } = parsed.data;
    if (branchCode) {
      await requireEscalaCapability(guard.actor, "employee.manage", branchCode);
      await requireEscalaCapability(guard.actor, "shift.manage", branchCode);
    } else {
      const grants = await allowedBranches(guard.actor);
      if (grants && grants.length === 0) return jsonError(403, "ESCALA_BRANCH_FORBIDDEN", "Você não possui acesso a filiais desta empresa.");
    }
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-read", limit: 60, windowMs: 60_000 });
    if (limited) return limited;
    const page = await listTurnoCatalog(guard.actor, search, cursor, limit, Boolean(branchCode));
    return escalaJson(branchCode ? page : { ...page, sealedAt: await getTurnoCatalogSeal() });
  } catch (error) {
    return escalaFailure(error);
  }
}

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 512 * 1024);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = command.safeParse(body.data);
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_COMMAND", "A ação ou os dados da solicitação são inválidos.");
  try {
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-write", limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const data = parsed.data;
    if (data.action === "PREVIEW_PAYROLL_REFERENCES")
      return escalaJson(await previewPayrollReferences(guard.actor, data.supplements, data.includeValidator, data.fpre113));
    if (data.action === "APPLY_PAYROLL_REFERENCES")
      return escalaJson(await applyPayrollReferences(guard.actor, data.supplements, data.includeValidator, data.previewId, data.fpre113));
    if (data.action === "CREATE_CATALOG") return escalaJson(await createTurnoCatalogEntry(guard.actor, data.markings), 201);
    if (data.action === "CREATE_CLOCK") return escalaJson(await createTurnoCatalogEntryForClock(guard.actor, data), 201);
    if (data.action === "SET_CATALOG_ARCHIVED") return escalaJson(await setTurnoCatalogArchived(guard.actor, data.code, data.archived));
    if (data.action === "DELETE_CATALOG_ENTRY") return escalaJson(await deleteTurnoCatalogEntry(guard.actor, data));
    if (data.action === "UPDATE_CATALOG_ENTRY") return escalaJson(await updateTurnoCatalogEntry(guard.actor, data));
    if (data.action === "PREVIEW_CATALOG_MAINTENANCE" || data.action === "APPLY_CATALOG_MAINTENANCE") {
      if (!guard.actor.admin) return jsonError(403, "ESCALA_ACTION_FORBIDDEN", "A manutenção do catálogo é exclusiva da administração.");
      return escalaJson(
        data.action === "PREVIEW_CATALOG_MAINTENANCE"
          ? await previewCatalogMaintenance(guard.actor, data.operation)
          : await applyCatalogMaintenance(guard.actor, data.operation, data.previewId),
      );
    }
    if (data.action === "SYNC") return escalaJson(await syncTurnoCatalog(guard.actor, data), 201);
    if (data.action === "PREVIEW_SWAP") return escalaJson(await previewTurnoSwap(guard.actor, data));
    return escalaJson(await applyTurnoSwap(guard.actor, data));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST"]);
}
export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}
