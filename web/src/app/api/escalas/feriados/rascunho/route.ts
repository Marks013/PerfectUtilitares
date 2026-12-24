import { z } from "zod";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { applyMunicipalHolidayDraft, previewMunicipalHolidayDraft } from "@/lib/escalas/holidays/municipal-holiday-draft.server";
import { escalaFailure, escalaJson } from "../../http";

export const runtime = "nodejs";
const target = { workspaceId: z.string().min(1).max(128), expectedRevision: z.number().int().positive().max(2_000_000_000) };
const bodySchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("PREVIEW"), ...target }),
  z.strictObject({ action: z.literal("APPLY"), ...target, impactToken: z.string().regex(/^[a-f0-9]{64}$/) }),
]);

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requestError = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 2048);
  if (requestError) return requestError;
  try {
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-feriados-rascunho", limit: 45, windowMs: 60_000 });
    if (limited) return limited;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const command = bodySchema.safeParse(body.data);
    if (!command.success) return jsonError(400, "ESCALA_HOLIDAY_DRAFT_INVALID", "Selecione o rascunho e confira seus feriados antes de aplicar.");
    const action = command.data;
    return action.action === "PREVIEW"
      ? escalaJson(await previewMunicipalHolidayDraft(guard.actor, action.workspaceId, action.expectedRevision))
      : escalaJson({ workspace: await applyMunicipalHolidayDraft(guard.actor, action.workspaceId, action.expectedRevision, action.impactToken) });
  } catch (error) {
    return escalaFailure(error);
  }
}

export function GET() {
  return methodNotAllowed(["POST"]);
}
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
