import { createHash } from "node:crypto";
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
import { deleteEscala, getEscalaForRead, listEscalas } from "@/lib/escalas/service";
import { WorkforceDraftConflict, workforceConflictContext } from "@/lib/escalas/workforce/workforce-conflict";
import { RestOnlyClockRequired, restOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { escalaFailure, escalaJson } from "./http";
import { command, id, version } from "./commands";
import { runEscalaCommand } from "./run-command";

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

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4 * 1024 * 1024);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = command.safeParse(body.data);
  if (!parsed.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "A ação ou os dados da requisição são inválidos.");
  try {
    const actor = guard.actor;
    const data = parsed.data;
    const expensive = data.action === "GENERATE";
    const control = data.action === "CANCEL_GENERATION" || data.action === "GENERATION_STATUS";
    // One user must not exhaust the quota of colleagues behind the same address.
    const owner = createHash("sha256")
      .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, actor.accountSessionId]))
      .digest("hex")
      .slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, {
      keyPrefix: `${control ? "escalas-control" : expensive ? "escalas-solver" : "escalas-write"}:${owner}`,
      limit: control ? 90 : expensive ? 6 : 30,
      windowMs: expensive ? 120_000 : 60_000,
    });
    if (limited) return limited;
    return await runEscalaCommand(request, actor, data);
  } catch (error) {
    if (error instanceof RestOnlyClockRequired) {
      // Administrators and people who may change clocks need the names to type the missing clock; others only see the message.
      const mayFixClocks =
        guard.actor.admin ||
        (await allowedBranches(guard.actor, "shift.manage").then(
          branches => branches === null || branches.length > 0,
          () => false,
        ));
      const details = mayFixClocks ? restOnlyClockContext.safeParse(error.context).data : undefined;
      return jsonError(error.status, error.code, error.message, details ? { restOnlyClock: details } : undefined);
    }
    if (error instanceof WorkforceDraftConflict) {
      const context = workforceConflictContext.safeParse({
        ...error.context,
        condition: error.context.condition ?? error.message,
      });
      const details = guard.actor.admin && context.success ? { workforceConflict: context.data } : undefined;
      return jsonError(
        error.status,
        error.code,
        "A atualização encontrou uma diferença que afeta a escala preenchida. A revisão salva foi preservada.",
        details,
      );
    }
    return escalaFailure(error);
  }
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST", "DELETE"]);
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
