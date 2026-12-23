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
import { previewMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-admin-preview.server";
import { holidayWorkChangesSchema, municipalHolidaySettingsSchema } from "@/lib/escalas/holidays/municipal-holiday-settings";
import {
  assertHolidayWorkChanges,
  municipalHolidaySettingsWritesEnabled,
  readMunicipalHolidayAdminSettings,
  requireMunicipalHolidayAdministrator,
  requireMunicipalHolidaySettingsWrites,
  saveMunicipalHolidaySettings,
} from "@/lib/escalas/holidays/municipal-holiday-settings.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";
const bodySchema = z.strictObject({
  expectedRevision: z.number().int().min(0).max(2_000_000_000),
  settings: municipalHolidaySettingsSchema,
  holidayWorkChanges: holidayWorkChangesSchema.optional(),
});

export async function GET() {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  try {
    await requireMunicipalHolidayAdministrator(guard.actor);
    return escalaJson({ ...(await readMunicipalHolidayAdminSettings(guard.actor.tenantId)), writesEnabled: municipalHolidaySettingsWritesEnabled() });
  } catch (error) {
    return escalaFailure(error);
  }
}

async function handleCalendarChange(request: Request, preview: boolean) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requestError = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 64 * 1024);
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
    const { expectedRevision, settings, holidayWorkChanges } = command.data;
    if (preview) {
      assertHolidayWorkChanges(settings, holidayWorkChanges ?? []);
      return escalaJson(await previewMunicipalHolidaySettings(guard.actor.tenantId, expectedRevision, settings));
    }
    return escalaJson({ ...(await saveMunicipalHolidaySettings(guard.actor, expectedRevision, settings, holidayWorkChanges)), writesEnabled: true });
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PUT(request: Request) {
  return handleCalendarChange(request, false);
}
export function POST(request: Request) {
  return handleCalendarChange(request, true);
}
export function PATCH() {
  return methodNotAllowed(["GET", "POST", "PUT"]);
}
export const DELETE = PATCH;
