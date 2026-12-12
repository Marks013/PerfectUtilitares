import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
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
import { prisma } from "@/lib/prisma";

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
    return NextResponse.json(await listCodigoJornadaPage(prisma, Number(page), query));
  }

  const codigos = await prisma.codigoJornada.findMany({
    orderBy: { updatedAt: "desc" },
    take: 200,
  });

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
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Dados inválidos",
      zodIssueDetails(parsed.error),
    );
  }

  try {
    const codigo = await prisma.$transaction(async (tx) => {
      const changed = await tx.codigoJornada.create({
        data: {
          ...parsed.data,
          origem: "MANUAL",
        },
      });

      await tx.auditLog.create({
        data: {
          userId: guard.session.user.id,
          action: "CREATE",
          entity: "CodigoJornada",
          entityId: changed.id,
          metadata: parsed.data,
        },
      });
      return changed;
    });

    return NextResponse.json(codigo, { status: 201 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return jsonError(
        409,
        "CODIGO_HORARIO_EXISTS",
        "Já existe código para estes horários",
      );
    }

    throw error;
  }
}
