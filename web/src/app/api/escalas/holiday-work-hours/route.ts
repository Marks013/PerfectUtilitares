import { createHash } from "node:crypto";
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
import { holidayWorkCommand, holidayWorkSelection } from "@/lib/escalas/holidays/holiday-work-hours";
import { getHolidayWorkHours, saveHolidayWorkHours } from "@/lib/escalas/holidays/holiday-work-hours.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";
const invalidInput = () => jsonError(400, "ESCALA_HOLIDAY_WORK_INVALID", "Confira o planejamento, a data e os horários ou o total informado (HH:MM).");

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  if (request.headers.has("origin") || request.headers.has("referer") || request.headers.get("sec-fetch-site") === "cross-site") {
    const invalid = requireSameOrigin(request);
    if (invalid) return invalid;
  }
  const query = new URL(request.url).searchParams;
  const id = query.get("id"),
    revision = query.get("revision");
  if ([...query].length !== 2 || !revision || !/^[1-9]\d{0,9}$/.test(revision)) return invalidInput();
  const parsed = holidayWorkSelection.safeParse({ id, revision: Number(revision) });
  if (!parsed.success) return invalidInput();
  try {
    return escalaJson(await getHolidayWorkHours(guard.actor, parsed.data.id, parsed.data.revision));
  } catch (error) {
    return escalaFailure(error);
  }
}

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const invalid = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4096);
  if (invalid) return invalid;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = holidayWorkCommand.safeParse(body.data);
  if (!parsed.success) return invalidInput();
  try {
    const { actor } = guard;
    const owner = createHash("sha256")
      .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId]))
      .digest("hex")
      .slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: `escalas-holiday-work:${owner}`, limit: 40, windowMs: 60_000 });
    return limited ?? escalaJson(await saveHolidayWorkHours(actor, parsed.data));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PUT() {
  return methodNotAllowed(["GET", "POST"]);
}
export const HEAD = PUT;
export const PATCH = PUT;
export const DELETE = PUT;
