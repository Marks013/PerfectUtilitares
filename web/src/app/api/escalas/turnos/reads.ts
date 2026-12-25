import { z } from "zod";
import { enforcePersistentRateLimit, jsonError } from "@/lib/api/security";
import { allowedBranches, requireEscalaCapability, type EscalaActor } from "@/lib/escalas/access/access";
import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import { listTurnoCatalog } from "@/lib/escalas/shift-catalog/catalog";
import { listShiftRegistry } from "@/lib/escalas/shift-catalog/catalog-edit";
import { getTurnoCatalogSeal } from "@/lib/escalas/shift-catalog/catalog-maintenance";
import { escalaFailure, escalaJson } from "../http";

const readQuota = { keyPrefix: "escalas-turnos-read", limit: 60, windowMs: 60_000 };
const registryQuery = z
  .object({
    view: z.literal("registry"),
    search: z.string().max(48).default(""),
    filter: z.enum(["ALL", "PAYROLL", "CATALOG", "ARCHIVED"]).default("ALL"),
    cursor: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
  })
  .strict();

/** Relação de códigos e horários (`view=registry`). */
export async function readRegistry(request: Request, actor: EscalaActor, params: URLSearchParams) {
  const parsed = registryQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_QUERY", "Informe uma busca, um filtro e uma página válidos.");
  try {
    const limited = await enforcePersistentRateLimit(request, readQuota);
    if (limited) return limited;
    return escalaJson(await listShiftRegistry(actor, parsed.data.search, parsed.data.filter, parsed.data.cursor));
  } catch (error) {
    return escalaFailure(error);
  }
}

/** Página pesquisável do catálogo, irrestrita para a administração e por filial para os demais. */
export async function readCatalog(request: Request, actor: EscalaActor, params: URLSearchParams) {
  if (!actor.admin && !params.has("branchCode")) {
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
      await requireEscalaCapability(actor, "employee.manage", branchCode);
      await requireEscalaCapability(actor, "shift.manage", branchCode);
    } else {
      const grants = await allowedBranches(actor);
      if (grants && grants.length === 0) return jsonError(403, "ESCALA_BRANCH_FORBIDDEN", "Você não possui acesso a filiais desta empresa.");
    }
    const limited = await enforcePersistentRateLimit(request, readQuota);
    if (limited) return limited;
    const page = await listTurnoCatalog(actor, search, cursor, limit, Boolean(branchCode));
    return escalaJson(branchCode ? page : { ...page, sealedAt: await getTurnoCatalogSeal() });
  } catch (error) {
    return escalaFailure(error);
  }
}
