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
import { listEscalaRevisions, restoreEscalaRevision } from "@/lib/escalas/revisions/revision-restore.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";
const id = z.string().trim().min(1).max(100);
const revision = z.number().int().min(1).max(2_000_000_000);
const restoreCommand = z.strictObject({ action: z.literal("RESTORE"), id, expectedRevision: revision, revision });

/** Administrator-only history of one planning, newest first. */
export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requested = id.safeParse(new URL(request.url).searchParams.get("id"));
  if (!requested.success) return jsonError(400, "ESCALA_INVALID_ID", "Identificador de escala inválido.");
  try {
    return escalaJson(await listEscalaRevisions(guard.actor, requested.data));
  } catch (error) {
    return escalaFailure(error);
  }
}

/** Administrator-only: an earlier revision becomes the new current draft; the replaced one stays in the history. */
export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const requestError = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4 * 1024);
  if (requestError) return requestError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const command = restoreCommand.safeParse(body.data);
  if (!command.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "Informe o planejamento, a revisão atual e a revisão a restaurar.");
  try {
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-write", limit: 30, windowMs: 60_000 });
    if (limited) return limited;
    return escalaJson(await restoreEscalaRevision(guard.actor, command.data.id, command.data.expectedRevision, command.data.revision));
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PUT() {
  return methodNotAllowed(["GET", "POST"]);
}
export const PATCH = PUT;
export const DELETE = PUT;
