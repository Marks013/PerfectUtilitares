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
import { branchProfileSchema } from "@/lib/escalas/branch/branch-profile";
import { readBranchProfile, saveBranchProfile } from "@/lib/escalas/branch/branch-profile.server";
import { requireMunicipalHolidayAdministrator } from "@/lib/escalas/holidays/municipal-holiday-settings.server";
import { escalaFailure, escalaJson } from "../../http";

export const runtime = "nodejs";
const branchCode = z
  .string()
  .trim()
  .regex(/^[0-9A-Za-z]{1,12}$/);
const bodySchema = z.strictObject({ branchCode, profile: branchProfileSchema });

/** Administrative city and Sunday closing of one branch, replacing the hard-coded code 02 rule. */
export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const code = branchCode.safeParse(new URL(request.url).searchParams.get("branchCode"));
  if (!code.success) return jsonError(400, "ESCALA_BRANCH_PROFILE_INVALID", "Informe o código da filial.");
  try {
    await requireMunicipalHolidayAdministrator(guard.actor);
    return escalaJson({ branchCode: code.data, profile: await readBranchProfile(guard.actor.tenantId, code.data) });
  } catch (error) {
    return escalaFailure(error);
  }
}

export async function PUT(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requestError = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4 * 1024);
  if (requestError) return requestError;
  try {
    await requireMunicipalHolidayAdministrator(guard.actor);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-filial-perfil", limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const command = bodySchema.safeParse(body.data);
    if (!command.success) return jsonError(400, "ESCALA_BRANCH_PROFILE_INVALID", "Confira o município e o fechamento de domingo da filial.");
    return escalaJson({ branchCode: command.data.branchCode, profile: await saveBranchProfile(guard.actor, command.data.branchCode, command.data.profile) });
  } catch (error) {
    return escalaFailure(error);
  }
}

export function POST() {
  return methodNotAllowed(["GET", "PUT"]);
}
export const PATCH = POST;
export const DELETE = POST;
