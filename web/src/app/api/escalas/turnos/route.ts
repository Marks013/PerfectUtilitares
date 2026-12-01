import { z } from "zod";
import { requireEscalaAccess } from "@/lib/escalas/access.server";
import { allowedBranches } from "@/lib/escalas/access";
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
import { applyCatalogMaintenance, previewCatalogMaintenance } from "@/lib/escalas/shift-catalog/catalog-maintenance";
import { CATALOG_MAINTENANCE_OPERATIONS } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { applyTurnoSwap, previewTurnoSwap } from "@/lib/escalas/shift-catalog/swap";

export const runtime = "nodejs";
const id = z.string().min(1).max(100);
const revision = z.number().int().min(1).max(2_000_000_000);
const clockDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const catalogCode = z.number().int().min(1500).max(2_000_000_000);
const clock = z.string().length(5);
const createCatalog = z.object({ action: z.literal("CREATE_CATALOG"), markings: z.tuple([clock, clock, clock, clock]) }).strict();
const changeCatalog = z.object({ action: z.literal("SET_CATALOG_ARCHIVED"), code: catalogCode, archived: z.boolean(), confirm: z.literal(true) }).strict();
const maintenanceOperation = z.enum(CATALOG_MAINTENANCE_OPERATIONS);
const previewId = z.string().regex(/^[a-f0-9]{64}$/);
const previewMaintenance = z.object({ action: z.literal("PREVIEW_CATALOG_MAINTENANCE"), operation: maintenanceOperation }).strict();
const applyMaintenance = z.object({ action: z.literal("APPLY_CATALOG_MAINTENANCE"), operation: maintenanceOperation, previewId, confirm: z.literal(true) }).strict();
const sync = z.object({
  action: z.literal("SYNC"),
  sources: z.array(z.object({
    workspaceId: id,
    expectedRevision: revision,
    localShiftIds: z.array(id).min(1).max(120),
  }).strict()).min(1).max(50),
  confirm: z.literal(true),
}).strict();
const swapCore = {
  workspaceId: id,
  expectedRevision: revision,
  employeeId: id,
  catalogCode: catalogCode.optional(),
  branchShiftId: z.string().min(8).max(110).regex(/^(?:branch|workspace):[\p{L}\p{N}_.:-]+$/u).optional(),
  effectiveFrom: clockDate,
  effectiveUntil: clockDate.optional(),
};
const preview = z.object({ action: z.literal("PREVIEW_SWAP"), ...swapCore }).strict();
const apply = z.object({ action: z.literal("APPLY_SWAP"), ...swapCore, previewId, confirm: z.literal(true) }).strict();
const command = z.discriminatedUnion("action", [sync, preview, apply, createCatalog, changeCatalog, previewMaintenance, applyMaintenance])
  .refine(data => data.action !== "PREVIEW_SWAP" && data.action !== "APPLY_SWAP"
    || (data.catalogCode === undefined) !== (data.branchShiftId === undefined));

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  if (!guard.actor.admin) return jsonError(403, "ESCALA_ACTION_FORBIDDEN", "Consulte os horários da sua filial na Base Global.");
  const params = new URL(request.url).searchParams;
  const parsed = z.object({
    search: z.string().max(48).default(""),
    cursor: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  }).strict().safeParse({
    search: params.get("search") ?? "",
    cursor: params.get("cursor") ?? "0",
    limit: params.get("limit") ?? "30",
  });
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_QUERY", "Informe uma busca e uma página válidas.");
  try {
    const grants = await allowedBranches(guard.actor);
    if (grants && grants.length === 0) return jsonError(403, "ESCALA_BRANCH_FORBIDDEN", "Você não possui acesso a filiais desta empresa.");
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-read", limit: 60, windowMs: 60_000 });
    if (limited) return limited;
    return escalaJson(await listTurnoCatalog(guard.actor, parsed.data.search, parsed.data.cursor, parsed.data.limit));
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
    if (data.action === "CREATE_CATALOG") return escalaJson(await createTurnoCatalogEntry(guard.actor, data.markings), 201);
    if (data.action === "SET_CATALOG_ARCHIVED") return escalaJson(await setTurnoCatalogArchived(guard.actor, data.code, data.archived));
    if (data.action === "PREVIEW_CATALOG_MAINTENANCE" || data.action === "APPLY_CATALOG_MAINTENANCE") {
      if (!guard.actor.admin) return jsonError(403, "ESCALA_ACTION_FORBIDDEN", "A manutenção do catálogo é exclusiva da administração.");
      return escalaJson(data.action === "PREVIEW_CATALOG_MAINTENANCE"
        ? await previewCatalogMaintenance(guard.actor, data.operation)
        : await applyCatalogMaintenance(guard.actor, data.operation, data.previewId));
    }
    if (data.action === "SYNC") return escalaJson(await syncTurnoCatalog(guard.actor, data), 201);
    if (data.action === "PREVIEW_SWAP") return escalaJson(await previewTurnoSwap(guard.actor, data));
    return escalaJson(await applyTurnoSwap(guard.actor, data));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PATCH() { return methodNotAllowed(["GET", "POST"]); }
export function DELETE() { return methodNotAllowed(["GET", "POST"]); }
