import { createHash } from "node:crypto";
import { z } from "zod";
import { resourceCapacityErrorResponse } from "@/lib/api/resource-capacity";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, requireSameOrigin } from "@/lib/api/security";
import { requireEscalaCapability } from "@/lib/escalas/access/access";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { EscalaError } from "@/lib/escalas/errors";
import { checkWorkforceReady } from "@/lib/escalas/workforce/global-workforce-binding";
import { getEscala } from "@/lib/escalas/workspace/service";
import { exportVacationReportPdf } from "@/lib/escalas/reports/vacation-report-pdf";
import { assertResourceCapacity } from "@/lib/system/resource-capacity";
import { logEscalaFailure } from "../failure-log";
import { escalaFailure } from "../http";

export const runtime = "nodejs";

const vacationReportQuery = z.strictObject({
  id: z.string().trim().min(1).max(100),
  revision: z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(2_000_000_000)),
  // A série anterior de clientes ainda envia a duração ao baixar o relatório.
  days: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(365))
    .optional(),
});

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  if (request.headers.has("origin") || request.headers.has("referer") || request.headers.get("sec-fetch-site") === "cross-site") {
    const originError = requireSameOrigin(request);
    if (originError) return originError;
  }
  const params = new URL(request.url).searchParams;
  const parsed = vacationReportQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success || params.size !== (parsed.data.days === undefined ? 2 : 3)) {
    return jsonError(400, "ESCALA_INVALID_VACATION_REPORT", "Confira o planejamento e a revisão antes de gerar o relatório.");
  }
  const { id, revision } = parsed.data;
  const actor = guard.actor;
  try {
    const owner = createHash("sha256")
      .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, actor.accountSessionId]))
      .digest("hex")
      .slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: `escalas-vacation-report:${owner}`, limit: 10, windowMs: 60_000 });
    if (limited) return limited;
    const workspace = await getEscala(actor, id);
    const authorize = async () => {
      await requireEscalaCapability(actor, "workspace.read", workspace.input.branchCode);
      await requireEscalaCapability(actor, "export.schedule.pdf", workspace.input.branchCode);
    };
    await authorize();
    if (workspace.revision !== revision)
      return jsonError(409, "ESCALA_STALE_REVISION", "A escala foi atualizada. Abra a revisão atual para gerar a consulta de férias.");
    if (workspace.status === "DRAFT") checkWorkforceReady(workspace);
    await assertResourceCapacity({ inputBytes: Buffer.byteLength(JSON.stringify(workspace.input)), multiplier: 6 });
    const bytes = await exportVacationReportPdf(workspace);
    await authorize();
    const branch = workspace.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-");
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="ferias-equipe-filial-${branch}-r${revision}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    const capacity = resourceCapacityErrorResponse(error);
    if (capacity) return capacity;
    if (error instanceof EscalaError) return escalaFailure(error);
    logEscalaFailure("escalas_vacation_report_failure", error);
    return jsonError(500, "ESCALA_VACATION_REPORT_FAILED", "Não foi possível gerar a consulta de férias em PDF. Tente novamente.");
  }
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
export const HEAD = POST;
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
