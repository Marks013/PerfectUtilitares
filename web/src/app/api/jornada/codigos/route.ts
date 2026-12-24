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
import { listCodigoJornadaPage } from "@/lib/codigos/repository";
import { formatCodigoJornada } from "@/lib/codigos/code-format";
import { codigoJornadaSchema, zodIssueDetails } from "@/lib/codigos/schema";
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db-errors";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const params = new URL(request.url).searchParams;
  if (params.has("page") || params.has("q")) {
    const page = params.get("page") ?? "1";
    const query = params.get("q")?.trim() ?? "";
    if (!/^[1-9]\d{0,8}$/.test(page) || query.length > 80) {
      return jsonError(400, "CODIGO_QUERY_INVALID", "Informe uma página válida e busque com até 80 caracteres.");
    }
    return NextResponse.json(await listCodigoJornadaPage(db, Number(page), query));
  }

  const codigos = await db.orm.public.CodigoJornada.orderBy(row => row.updatedAt.desc())
    .limit(200)
    .all();

  return NextResponse.json(codigos.map(row => ({ ...row, codigo: formatCodigoJornada(row.codigo) })));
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
    keyPrefix: "jornada-codigos-create",
    limit: 40,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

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

  const parsed = codigoJornadaSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", zodIssueDetails(parsed.error));
  }

  try {
    const codigo = await db.transaction(async tx => {
      const changed = await tx.orm.public.CodigoJornada.create({
        ...parsed.data,
        origem: "MANUAL",
      });

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "CREATE",
        entity: "CodigoJornada",
        entityId: changed.id,
        metadata: parsed.data,
      });
      return changed;
    });

    return NextResponse.json(codigo, { status: 201 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return jsonError(409, "CODIGO_HORARIO_EXISTS", "Já existe código para estes horários");
    }

    throw error;
  }
}
