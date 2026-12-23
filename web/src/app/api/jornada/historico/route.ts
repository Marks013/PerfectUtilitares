import * as Sentry from "@sentry/nextjs";
import { after, NextResponse } from "next/server";
import { z } from "zod";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireAdmin,
  requireSameOrigin,
  requireSession,
} from "@/lib/api/security";
import { all, and, db } from "@/lib/db";
import { getJornadaHistoryRetentionCutoff } from "@/lib/jornada/history-retention";

export const runtime = "nodejs";
const HISTORY_CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;
let nextHistoryCleanupAt = 0;
let historyCleanupPending = false;
const selectedDeleteSchema = z.object({
  ids: z.array(z.string().min(8).max(64)).min(1, "Selecione ao menos uma validação para excluir.").max(100, "Selecione no máximo 100 validações por exclusão."),
});

function scheduleExpiredHistoryCleanup(retentionLimit: Date) {
  if (historyCleanupPending || Date.now() < nextHistoryCleanupAt) return;
  historyCleanupPending = true;

  after(async () => {
    try {
      await db.orm.public.JornadaValidation.where(row => row.createdAt.lt(retentionLimit)).deleteAndCount();
    } catch {
      console.warn("[jornada] history retention cleanup failed");
      Sentry.captureMessage("Jornada history retention cleanup failed", {
        level: "warning",
        tags: { module: "jornada", operation: "history-retention" },
      });
    } finally {
      nextHistoryCleanupAt = Date.now() + HISTORY_CLEANUP_INTERVAL_MS;
      historyCleanupPending = false;
    }
  });
}

export async function GET(request: Request) {
  const guard = await requireSession();
  if (!guard.ok) {
    return guard.response;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-historico",
    limit: 120,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const url = new URL(request.url);
  const scope = url.searchParams.get("scope") ?? "mine";

  if (!["mine", "all"].includes(scope)) {
    return jsonError(400, "INVALID_SCOPE", "Escopo permitido: mine ou all");
  }

  if (scope === "all" && guard.session.user.role !== "ADMIN") {
    return jsonError(403, "FORBIDDEN", "Sem permissão");
  }

  const retentionLimit = getJornadaHistoryRetentionCutoff();
  const retained = db.orm.public.JornadaValidation.where(row => row.createdAt.gte(retentionLimit));
  const scoped = scope === "mine" ? retained.where({ userId: guard.session.user.id }) : retained;
  const historico = await scoped
    .include("user", user => user.select("name", "email"))
    .orderBy(row => row.createdAt.desc())
    .limit(100)
    .all();

  scheduleExpiredHistoryCleanup(retentionLimit);
  return NextResponse.json(historico, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export function POST() {
  return methodNotAllowed(["GET", "DELETE"]);
}

export async function DELETE(request: Request) {
  const sessionGuard = await requireSession();
  if (!sessionGuard.ok) {
    return sessionGuard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-historico-delete",
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const url = new URL(request.url);
  const scope = url.searchParams.get("scope") ?? "mine";
  const userId = sessionGuard.session.user.id;

  if (scope === "selected") {
    const contentTypeError = requireContentType(request, ["application/json"]);
    if (contentTypeError) {
      return contentTypeError;
    }

    const contentLengthError = requireMaxContentLength(request, 8 * 1024);
    if (contentLengthError) {
      return contentLengthError;
    }

    const json = await readJsonBody(request);
    if (!json.ok) {
      return json.response;
    }

    const parsed = selectedDeleteSchema.safeParse(json.data);
    if (!parsed.success) {
      return jsonError(400, "VALIDATION_ERROR", "Seleção inválida para exclusão.", parsed.error.issues);
    }

    const ids = [...new Set(parsed.data.ids)];
    const deletedCount = await db.transaction(async tx => {
      const changed = await tx.orm.public.JornadaValidation.where(row => and(row.userId.eq(userId), row.id.in(ids))).deleteAndCount();
      await tx.orm.public.AuditLog.create({
        userId,
        action: "DELETE_SELECTED",
        entity: "JornadaValidation",
        entityId: userId,
        metadata: { requestedCount: ids.length, deletedCount: changed },
      });
      return changed;
    });

    return NextResponse.json({ ok: true, deletedCount });
  }

  if (scope === "all") {
    const adminGuard = await requireAdmin();
    if (!adminGuard.ok) {
      return adminGuard.response;
    }

    const deletedCount = await db.transaction(async tx => {
      const changed = await tx.orm.public.JornadaValidation.where(all()).deleteAndCount();
      await tx.orm.public.AuditLog.create({
        userId,
        action: "DELETE_ALL",
        entity: "JornadaValidation",
        entityId: null,
        metadata: { deletedCount: changed },
      });
      return changed;
    });

    return NextResponse.json({ ok: true, deletedCount });
  }

  if (scope !== "mine") {
    return jsonError(400, "INVALID_SCOPE", "Escopo permitido: mine, selected ou all");
  }

  const deletedCount = await db.transaction(async tx => {
    const changed = await tx.orm.public.JornadaValidation.where({ userId }).deleteAndCount();
    await tx.orm.public.AuditLog.create({
      userId,
      action: "DELETE_OWN",
      entity: "JornadaValidation",
      entityId: userId,
      metadata: { deletedCount: changed },
    });
    return changed;
  });

  return NextResponse.json({ ok: true, deletedCount });
}
