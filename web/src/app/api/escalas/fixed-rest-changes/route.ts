import { jsonError, methodNotAllowed } from "@/lib/api/security";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { readFixedRestChangesSincePrevious } from "@/lib/escalas/rest/fixed-rest-previous.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const query = new URL(request.url).searchParams;
  const id = query.get("id"),
    revision = query.get("revision");
  if ([...query].length !== 2 || !id || id.length > 128 || !revision || !/^[1-9]\d{0,9}$/.test(revision)) {
    return jsonError(400, "ESCALA_FIXED_REST_INVALID", "Informe o planejamento e a revisão exatos.");
  }
  try {
    return escalaJson(await readFixedRestChangesSincePrevious(guard.actor, id, Number(revision)));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
export const HEAD = POST;
