import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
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
import { allowedBranches } from "@/lib/escalas/access/access";
import { deleteEscala, getEscalaForRead, listEscalas } from "@/lib/escalas/workspace/service";
import { escalaFailure, escalaJson } from "./http";
import { id, version } from "./fields";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  try {
    const actor = guard.actor;
    const requestedId = new URL(request.url).searchParams.get("id");
    if (requestedId !== null) {
      if (!id.safeParse(requestedId).success) return jsonError(400, "ESCALA_INVALID_ID", "Identificador de escala inválido.");
      // Next owns HTTP framing; a pre-compressed Web Response can lose its encoding header.
      return escalaJson(await getEscalaForRead(actor, requestedId));
    }
    const createScope = await allowedBranches(actor, "workspace.create");
    return escalaJson({ workspaces: await listEscalas(actor), canCreate: createScope === null || createScope.length > 0 });
  } catch (error) {
    return escalaFailure(error);
  }
}

/** As alterações mudaram para as rotas vizinhas; uma aba aberta antes da atualização ainda publica aqui. */
export function POST() {
  return jsonError(410, "ESCALA_PAGE_OUTDATED", "O sistema foi atualizado. Recarregue a página para continuar.");
}

export function PATCH() {
  return methodNotAllowed(["GET", "DELETE"]);
}

export async function DELETE(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4096);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = z.object({ workspaceId: id, expectedRevision: version.expectedRevision }).strict().safeParse(body.data);
  if (!parsed.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "Informe o planejamento selecionado e sua revisão atual para excluir.");
  try {
    const actor = guard.actor;
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-write", limit: 30, windowMs: 60_000 });
    if (limited) return limited;
    return escalaJson(await deleteEscala(actor, parsed.data.workspaceId, parsed.data.expectedRevision));
  } catch (error) {
    return escalaFailure(error);
  }
}
