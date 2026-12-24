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
  requireSession,
} from "@/lib/api/security";
import { db, type DatabaseExecutor } from "@/lib/db";
import { jornadaExceptionSchema, zodIssueDetails } from "@/lib/jornada/exception-schema";

export const runtime = "nodejs";

function exceptionsWithUser(executor: DatabaseExecutor) {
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

export async function GET(request: Request) {
  const url = new URL(request.url);
  const scope = url.searchParams.get("scope") ?? "all";

  if (scope === "mine") {
    const guard = await requireSession();
    if (!guard.ok) {
      return guard.response;
    }

    const exceptions = await db.orm.public.JornadaException.where({ userId: guard.session.user.id, active: true })
      .select("id", "horariosNormalizado", "sabadoNormalizado", "active")
      .orderBy(row => row.updatedAt.desc())
      .limit(100)
      .all();

    return NextResponse.json(exceptions);
  }

  if (scope !== "all") {
    return jsonError(400, "INVALID_SCOPE", "Escopo permitido: mine ou all");
  }

  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const exceptions = await exceptionsWithUser(db)
    // Coluna booleana não tem `desc()` no Prisma 8.
    .orderBy([(row, { fns }) => fns.raw`${row.active}`.returns("pg/bool@1").desc(), row => row.updatedAt.desc()])
    .limit(200)
    .all();

  return NextResponse.json(exceptions);
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST"]);
}

export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}

export async function POST(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-excecoes-create",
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

  const contentLengthError = requireMaxContentLength(request, 12 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = jornadaExceptionSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", zodIssueDetails(parsed.error));
  }

  const user = await db.orm.public.User.select("id", "status").first({ id: parsed.data.userId });
  if (user?.status !== "ACTIVE") {
    return jsonError(404, "USER_NOT_FOUND", "Usuário ativo não encontrado");
  }

  const duplicate = await db.orm.public.JornadaException.select("id").first({
    userId: parsed.data.userId,
    horariosNormalizado: parsed.data.horariosNormalizado,
    sabadoNormalizado: parsed.data.sabadoNormalizado,
    active: true,
  });
  if (duplicate) {
    return jsonError(409, "EXCEPTION_EXISTS", "Já existe exceção ativa para este usuário e horário");
  }

  const exception = await db.transaction(async tx => {
    const changed = await exceptionsWithUser(tx).create({
      userId: parsed.data.userId,
      nome: parsed.data.nome,
      horariosOriginal: parsed.data.horarios,
      horariosNormalizado: parsed.data.horariosNormalizado,
      sabadoOriginal: parsed.data.sabadoHorarios || null,
      sabadoNormalizado: parsed.data.sabadoNormalizado,
      active: parsed.data.active,
      createdById: guard.session.user.id,
    });

    await tx.orm.public.AuditLog.create({
      userId: guard.session.user.id,
      action: "CREATE",
      entity: "JornadaException",
      entityId: changed.id,
      metadata: {
        userId: changed.userId,
        horariosNormalizado: changed.horariosNormalizado,
        sabadoNormalizado: changed.sabadoNormalizado,
      },
    });
    return changed;
  });

  return NextResponse.json(exception, { status: 201 });
}
