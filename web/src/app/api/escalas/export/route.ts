import { createHash } from "node:crypto";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { requireEscalaCapability } from "@/lib/escalas/access/access";
import { createEscalaExportDescriptor } from "@/lib/escalas/export/export-projection-contract";
import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed } from "@/lib/api/security";
import { resourceCapacityErrorResponse } from "@/lib/api/resource-capacity";
import { assertResourceCapacity } from "@/lib/system/resource-capacity";
import { getEscala } from "@/lib/escalas/workspace/service";
import { exportEscalaPdf, exportEscalaXlsx } from "@/lib/escalas/export/export";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import { canExportSavedDraftPdf } from "@/lib/escalas/export/saved-draft-pdf";
import { escalaExportCache, ESCALA_EXPORT_CONTENT_VERSION } from "@/lib/escalas/export/export-cache";
import { checkWorkforceReady } from "@/lib/escalas/workforce/global-workforce-binding";
import { markingKey, markingsFromShift } from "@/lib/escalas/shift-catalog/domain";
import { registeredReducedClockKeys } from "@/lib/escalas/shift-catalog/validator-registered-clocks";
import { escalaFailure } from "../http";

export const runtime = "nodejs";
const query = z.object({
  id: z.string().min(1).max(100),
  format: z.enum(["pdf", "xlsx"]),
  mode: z.enum(["rest", "hours", "both"]).default("both"),
  order: z.enum(["schedule", "name"]).optional(),
  revision: z.coerce.number().int().min(1).max(2_000_000_000).optional(),
  separateSectors: z.enum(["true", "false"]).default("true"),
  projection: z.enum(["BASIC_SCHEDULE", "ADMIN_FULL"]).default("BASIC_SCHEDULE"),
  draft: z.literal("true").optional(),
});

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const params = new URL(request.url).searchParams;
  const keys = [...params.keys()];
  if (keys.some(key => !Object.hasOwn(query.shape, key)) || new Set(keys).size !== keys.length) {
    return jsonError(400, "ESCALA_INVALID_EXPORT", "Há filtros não disponíveis nesta exportação ou parâmetros repetidos. Confira o recorte solicitado.");
  }
  const parsed = query.safeParse({
    id: params.get("id"),
    format: params.get("format"),
    mode: params.get("mode") ?? undefined,
    revision: params.get("revision") ?? undefined,
    separateSectors: params.get("format") === "pdf" ? (params.get("separateSectors") ?? undefined) : undefined,
    projection: params.get("projection") ?? undefined,
    order: params.get("order") ?? undefined,
    draft: params.get("draft") ?? undefined,
  });
  if (!parsed.success) return jsonError(400, "ESCALA_INVALID_EXPORT", "Informe uma escala, versão, visualização e formato válidos.");
  const { format, projection, draft } = parsed.data;
  const pdf = format === "pdf";
  const draftForReview = draft === "true";
  if (draftForReview && (!pdf || projection !== "BASIC_SCHEDULE" || parsed.data.revision === undefined)) {
    return jsonError(400, "ESCALA_INVALID_EXPORT", "O PDF para conferência exige uma revisão da grade e a visualização básica.");
  }
  try {
    const owner = createHash("sha256")
      .update(JSON.stringify([guard.actor.tenantId, guard.actor.userId, guard.actor.moduleSessionId, guard.actor.accountSessionId]))
      .digest("hex")
      .slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: `escalas-export:${owner}`, limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const workspace = await getEscala(guard.actor, parsed.data.id, parsed.data.revision);
    await requireEscalaCapability(guard.actor, `export.schedule.${parsed.data.format}`, workspace.input.branchCode);
    if (parsed.data.projection === "ADMIN_FULL") {
      await requireEscalaCapability(guard.actor, "report.analytics");
    }
    const isDraft = workspace.status === "DRAFT";
    if (isDraft) checkWorkforceReady(workspace);
    if (isHoursReferenceOnly(workspace.input) && parsed.data.mode !== "hours")
      return jsonError(
        409,
        "ESCALA_HOURS_REFERENCES_ONLY",
        "Este planejamento contém somente referências de horários. Selecione o relatório de jornadas ou gere também as folgas antes de exportar uma escala completa.",
      );
    if (isDraft && isHoursReferenceOnly(workspace.input) && !workspace.validation.valid)
      return jsonError(409, "ESCALA_HOURS_REFERENCE_INVALID", "Confira os horários indicados antes de exportar as referências.");
    const requiresDraftPdf = pdf && projection === "BASIC_SCHEDULE" && canExportSavedDraftPdf(workspace);
    if (draftForReview && !requiresDraftPdf)
      return jsonError(409, "ESCALA_DRAFT_PDF_UNAVAILABLE", "Esta revisão não está disponível como PDF para conferência. Confira a revisão salva da grade.");
    if (isDraft && (workspace.input.policy.maxConsecutiveWorkDays > 5 || (workspace.input.needsRegeneration && !draftForReview)))
      return jsonError(409, "ESCALA_SCENARIO_OUTDATED", "Gere e aplique uma nova proposta, depois salve a revisão para exportar o cenário atualizado.");
    if (requiresDraftPdf && !draftForReview)
      return jsonError(409, "ESCALA_DRAFT_PDF_REQUIRED", "Use “Gerar PDF do rascunho” para baixar a revisão salva com o aviso de pendências.");
    const separateSectors = pdf && parsed.data.separateSectors === "true";
    // Authorization and stale-scenario checks deliberately precede all cache access.
    const descriptor = createEscalaExportDescriptor({
      contentVersion: ESCALA_EXPORT_CONTENT_VERSION,
      tenantId: guard.actor.tenantId,
      workspaceId: workspace.id,
      branchCode: workspace.input.branchCode,
      revision: workspace.revision,
      mode: parsed.data.mode,
      format: parsed.data.format,
      projection: parsed.data.projection,
      separateSectors,
      order: parsed.data.order,
    });
    if (!descriptor) return jsonError(400, "ESCALA_INVALID_EXPORT", "Projeção inválida.");
    const restOmissions = parsed.data.mode === "hours" ? [] : [...(workspace.workforce?.openEndedAbsenceEmployeeIds ?? [])].sort();
    const clocks =
      !isDraft || parsed.data.mode === "rest"
        ? []
        : workspace.input.shifts.flatMap(shift => {
            const result = markingsFromShift(shift);
            return result.ok ? [{ id: shift.id, markings: result.markings }] : [];
          });
    const registered = await registeredReducedClockKeys(clocks.map(({ markings }) => markings));
    const omittedHourShifts = new Set(
      clocks
        .filter(({ markings }) => registered.has(markingKey(markings)))
        .map(({ id }) => id)
        .sort(),
    );
    // A live registry can affect a draft view, but not an already published file's hours.
    const key = JSON.stringify([descriptor.cacheKey, owner, restOmissions, [...omittedHourShifts], draftForReview]);
    const content = await escalaExportCache.get(key, async () => {
      await assertResourceCapacity({ inputBytes: Buffer.byteLength(JSON.stringify(workspace.input)), multiplier: 4 });
      return pdf
        ? exportEscalaPdf(workspace, parsed.data.mode, {
            separateSectors,
            projection: parsed.data.projection,
            omittedHourShifts,
            order: parsed.data.order,
            draftForReview,
          })
        : exportEscalaXlsx(workspace, parsed.data.mode, omittedHourShifts, parsed.data.order);
    });
    await requireEscalaCapability(guard.actor, `export.schedule.${parsed.data.format}`, workspace.input.branchCode);
    if (parsed.data.projection === "ADMIN_FULL") await requireEscalaCapability(guard.actor, "report.analytics");
    return new Response(Buffer.from(content), {
      headers: {
        "Content-Type": pdf ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="escala-${workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "_")}-${workspace.input.startDate}-v${workspace.revision}${draftForReview ? "-rascunho" : ""}.${parsed.data.format}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    const response = resourceCapacityErrorResponse(error) ?? escalaFailure(error);
    if (response.status === 429) response.headers.set("Retry-After", "3");
    return response;
  }
}
export function POST() {
  return methodNotAllowed(["GET"]);
}
