import { createHash } from "node:crypto";
import type { z } from "zod";
import { enforcePersistentRateLimit, jsonError, readJsonBody, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { allowedBranches, type EscalaActor } from "@/lib/escalas/access/access";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { RestOnlyClockRequired, restOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { WorkforceDraftConflict, workforceConflictContext } from "@/lib/escalas/workforce/workforce-conflict";
import { escalaFailure } from "./http";

/** Balde do limite de requisições. As rotas de comando dividem os mesmos baldes por pessoa e sessão. */
export type CommandQuota = { bucket: "escalas-write" | "escalas-solver" | "escalas-control"; limit: number; windowMs: number };
const writeQuota: CommandQuota = { bucket: "escalas-write", limit: 30, windowMs: 60_000 };

type Command<T> = {
  schema: z.ZodType<T>;
  quota?: (data: T) => CommandQuota;
  run: (request: Request, actor: EscalaActor, data: T) => Promise<Response>;
};

/** POST de uma rota de comando: acesso, origem, tamanho, formato, limite e a tradução dos erros do serviço. */
export function escalaCommandRoute<T>({ schema, quota, run }: Command<T>) {
  return async (request: Request) => {
    const guard = await requireEscalaAccess();
    if (!guard.ok) return guard.response;
    const originError = requireSameOrigin(request);
    if (originError) return originError;
    const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4 * 1024 * 1024);
    if (contentError) return contentError;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = schema.safeParse(body.data);
    if (!parsed.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "A ação ou os dados da requisição são inválidos.");
    try {
      const actor = guard.actor;
      // One user must not exhaust the quota of colleagues behind the same address.
      const owner = createHash("sha256")
        .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, actor.accountSessionId]))
        .digest("hex")
        .slice(0, 24);
      const { bucket, limit, windowMs } = quota?.(parsed.data) ?? writeQuota;
      const limited = await enforcePersistentRateLimit(request, { keyPrefix: `${bucket}:${owner}`, limit, windowMs });
      if (limited) return limited;
      return await run(request, actor, parsed.data);
    } catch (error) {
      return commandFailure(guard.actor, error);
    }
  };
}

async function commandFailure(actor: EscalaActor, error: unknown) {
  if (error instanceof RestOnlyClockRequired) {
    // Administrators and people who may change clocks need the names to type the missing clock; others only see the message.
    const mayFixClocks =
      actor.admin ||
      (await allowedBranches(actor, "shift.manage").then(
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
    const details = actor.admin && context.success ? { workforceConflict: context.data } : undefined;
    return jsonError(error.status, error.code, "A atualização encontrou uma diferença que afeta a escala preenchida. A revisão salva foi preservada.", details);
  }
  return escalaFailure(error);
}
