import { z } from "zod";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { requireEscalaCapability } from "@/lib/escalas/access/access";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, requireSameOrigin } from "@/lib/api/security";
import { resourceCapacityErrorResponse } from "@/lib/api/resource-capacity";
import { buildScheduleReport } from "@/lib/escalas/shift-catalog/schedule-report";
import { exportScheduleReportPdf } from "@/lib/escalas/shift-catalog/schedule-report-pdf";
import { requirePayrollReferenceCutoverComplete } from "@/lib/escalas/shift-catalog/payroll-reference-cutover";
import { assertResourceCapacity } from "@/lib/system/resource-capacity";
import { escalaFailure } from "../../http";

export const runtime = "nodejs";
const querySchema = z
  .object({
    kind: z.enum(["new-shifts", "changes"]),
    month: z.string().regex(/^(?:20[2-9]\d)-(?:0[1-9]|1[0-2])$/),
    plan: z
      .array(z.string().regex(/^[^:]{1,100}:[1-9]\d{0,8}$/))
      .min(1)
      .max(50),
  })
  .strict();
const fileNames = { "new-shifts": "novas-jornadas", changes: "alteracoes-de-horario" } as const;

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  if (request.headers.has("origin") || request.headers.has("referer") || request.headers.get("sec-fetch-site") === "cross-site") {
    const originError = requireSameOrigin(request);
    if (originError) return originError;
  }
  const params = new URL(request.url).searchParams;
  const parsed = querySchema.safeParse({ kind: params.get("kind"), month: params.get("month"), plan: params.getAll("plan") });
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_REPORT", "Escolha o mês e ao menos um planejamento.");
  try {
    await requireEscalaCapability(guard.actor, "export.integration");
    requirePayrollReferenceCutoverComplete();
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-report", limit: 12, windowMs: 60_000 });
    if (limited) return limited;
    await assertResourceCapacity({ inputBytes: parsed.data.plan.length * 512 * 1024, multiplier: 2 });
    const report = await buildScheduleReport(
      guard.actor,
      parsed.data.month,
      parsed.data.plan.map(value => {
        const [workspaceId = "", revision] = value.split(":");
        return { workspaceId, revision: Number(revision) };
      }),
    );
    const bytes = await exportScheduleReportPdf(report, parsed.data.kind);
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${fileNames[parsed.data.kind]}-${parsed.data.month}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    return resourceCapacityErrorResponse(error) ?? escalaFailure(error);
  }
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
export const HEAD = POST;
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
