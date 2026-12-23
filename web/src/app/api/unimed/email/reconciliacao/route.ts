import { NextResponse } from "next/server";
import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, readJsonBody, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { requireUnimedAccess } from "@/lib/unimed/access.server";
import { listUnimedUncertainEmailAttempts, reconcileUnimedEmailDelivery } from "@/lib/unimed/email-reconciliation";

export const runtime = "nodejs";

// The configured Unimed recipient list is capped at ten.
const confirmationSchema = z
  .strictObject({
    eventId: z.string().trim().min(8).max(64),
    deliveredRecipients: z.number().int().min(0).max(10),
    rejectedRecipients: z.number().int().min(0).max(10),
    confirmed: z.literal(true),
  })
  .refine(({ deliveredRecipients, rejectedRecipients }) => {
    const total = deliveredRecipients + rejectedRecipients;
    return total > 0 && total <= 10;
  });

async function requireReconciliationAccess(request: Request, action: "list" | "confirm") {
  const originError = requireSameOrigin(request);
  if (originError) return { ok: false as const, response: originError };
  const access = await requireUnimedAccess("MANAGE_CONFIG");
  if (!access.ok) return access;
  if (access.accessLevel !== "ADMIN") {
    return {
      ok: false as const,
      response: jsonError(403, "UNIMED_FORBIDDEN", "Apenas administradores podem conferir estes envios."),
    };
  }
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: `unimed-email-reconciliation-${action}`,
    limit: action === "list" ? 30 : 10,
    windowMs: 60_000,
  });
  return limited ? { ok: false as const, response: limited } : access;
}

export async function GET(request: Request) {
  const access = await requireReconciliationAccess(request, "list");
  if (!access.ok) return access.response;

  const attempts = await listUnimedUncertainEmailAttempts(access.tenantId);
  return NextResponse.json({ attempts }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const access = await requireReconciliationAccess(request, "confirm");
  if (!access.ok) return access.response;

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;
  const contentLengthError = requireMaxContentLength(request, 2 * 1024);
  if (contentLengthError) return contentLengthError;
  const json = await readJsonBody(request);
  if (!json.ok) return json.response;
  const parsed = confirmationSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "UNIMED_EMAIL_RECONCILIATION_INVALID", "Confirme o resultado e informe de 1 a 10 destinatários no total.");
  }

  const { eventId, deliveredRecipients, rejectedRecipients } = parsed.data;
  const reconciled = await reconcileUnimedEmailDelivery({
    tenantId: access.tenantId,
    moduleSessionId: access.moduleSessionId,
    eventId,
    deliveredRecipients,
    rejectedRecipients,
  });
  if (!reconciled) {
    return jsonError(409, "UNIMED_EMAIL_RECONCILIATION_UNAVAILABLE", "O envio não está disponível para conferência. Atualize a lista.");
  }
  return NextResponse.json({ reconciled: true }, { headers: { "Cache-Control": "no-store" } });
}
