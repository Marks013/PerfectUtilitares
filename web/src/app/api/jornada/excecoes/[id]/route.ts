import { NextResponse } from "next/server";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireAdmin,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { db, type DatabaseExecutor } from "@/lib/db";
import { isRecordNotFound, requireRecord } from "@/lib/db-errors";
import { jornadaExceptionPatchSchema, zodIssueDetails } from "@/lib/jornada/exception-schema";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ id: string }>;
};

function validateExceptionId(id: string) {
  return id.length >= 8 && id.length <= 64;
}

function prismaErrorResponse(error: unknown) {
  if (isRecordNotFound(error)) {
    return jsonError(404, "EXCEPTION_NOT_FOUND", "Exceção não encontrada");
  }

  throw error;
}

function exceptions(executor: DatabaseExecutor) {
  return executor.orm.public.JornadaException.select(
    "id",
    "userId",
    "nome",
    "horariosOriginal",
    "horariosNormalizado",
    "sabadoOriginal",
    "sabadoNormalizado",
    "active",
    "createdAt",
    "updatedAt",
  ).include("user", user => user.select("name", "email"));
}

export function GET() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}

export function POST() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const { id } = await context.params;
  if (!validateExceptionId(id)) {
    return jsonError(400, "INVALID_EXCEPTION_ID", "Identificador inválido");
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-excecoes-update",
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) {
    return contentTypeError;
  }

  const contentLengthError = requireMaxContentLength(request, 4 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = jornadaExceptionPatchSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", zodIssueDetails(parsed.error));
  }

  try {
    const exception = await db.transaction(async tx => {
      const changed = requireRecord(await exceptions(tx).where({ id }).updateFirst(parsed.data));

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "UPDATE",
        entity: "JornadaException",
        entityId: changed.id,
        metadata: parsed.data,
      });
      return changed;
    });

    return NextResponse.json(exception);
  } catch (error) {
    return prismaErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const { id } = await context.params;
  if (!validateExceptionId(id)) {
    return jsonError(400, "INVALID_EXCEPTION_ID", "Identificador inválido");
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-excecoes-delete",
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  try {
    const exception = await db.transaction(async tx => {
      const changed = requireRecord(await exceptions(tx).where({ id }).updateFirst({ active: false }));

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "DEACTIVATE",
        entity: "JornadaException",
        entityId: changed.id,
        metadata: { id },
      });
      return changed;
    });

    return NextResponse.json(exception);
  } catch (error) {
    return prismaErrorResponse(error);
  }
}
