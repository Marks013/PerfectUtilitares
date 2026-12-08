import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, readJsonBody, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { requireEscalaAccess } from "@/lib/escalas/access.server";
import { municipalHolidaySettingsSchema } from "@/lib/escalas/municipal-holiday-settings";
import { municipalHolidaySettingsWritesEnabled, readMunicipalHolidaySettings, requireMunicipalHolidayAdministrator, requireMunicipalHolidaySettingsWrites, saveMunicipalHolidaySettings } from "@/lib/escalas/municipal-holiday-settings.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";
const bodySchema = z.strictObject({
  expectedRevision: z.number().int().min(0).max(2_000_000_000),
  settings: municipalHolidaySettingsSchema,
});

export async function GET() {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  try {
    await requireMunicipalHolidayAdministrator(guard.actor);
    return escalaJson({ ...await readMunicipalHolidaySettings(guard.actor.tenantId), writesEnabled: municipalHolidaySettingsWritesEnabled() });
  } catch (error) { return escalaFailure(error); }
}

export async function PUT(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requestError = requireSameOrigin(request) ?? requireContentType(request, ["application/json"])
    ?? requireMaxContentLength(request, 64 * 1024);
  if (requestError) return requestError;
  try {
    await requireMunicipalHolidayAdministrator(guard.actor);
    requireMunicipalHolidaySettingsWrites();
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-feriados", limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const command = bodySchema.safeParse(body.data);
    if (!command.success) return jsonError(400, "ESCALA_HOLIDAY_SETTINGS_INVALID", "Confira as datas dos feriados e dos fechamentos.");
    return escalaJson({ ...await saveMunicipalHolidaySettings(guard.actor, command.data.expectedRevision, command.data.settings), writesEnabled: true });
  } catch (error) { return escalaFailure(error); }
}

export function POST() { return methodNotAllowed(["GET", "PUT"]); }
export const PATCH = POST;
export const DELETE = POST;
