import { methodNotAllowed, readJsonBody, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { previewEscalaTraining } from "@/lib/escalas/training/training-preview.server";
import { escalaFailure, escalaJson } from "../../http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const invalid = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4096);
  if (invalid) return invalid;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  try {
    return escalaJson(await previewEscalaTraining(guard.actor, body.data));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function GET() {
  return methodNotAllowed(["POST"]);
}
