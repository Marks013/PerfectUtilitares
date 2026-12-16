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
import { jornadaRuleSchema, zodIssueDetails } from "@/lib/jornada/rule-schema";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

export async function GET() {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const rules = await prisma.jornadaRule.findMany({
    orderBy: [{ active: "desc" }, { duracaoMinutos: "asc" }],
  });

  return NextResponse.json(rules);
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
    keyPrefix: "jornada-regras",
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) {
    return contentTypeError;
  }

  const contentLengthError = requireMaxContentLength(request, 16 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = jornadaRuleSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Dados inválidos",
      zodIssueDetails(parsed.error),
    );
  }

  try {
    const rule = await prisma.$transaction(async (tx) => {
      const changed = await tx.jornadaRule.create({
        data: parsed.data,
      });

      await tx.auditLog.create({
        data: {
          userId: guard.session.user.id,
          action: "CREATE",
          entity: "JornadaRule",
          entityId: changed.id,
          metadata: parsed.data,
        },
      });
      return changed;
    });

    return NextResponse.json(rule, { status: 201 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return jsonError(409, "RULE_NAME_EXISTS", "Já existe regra com este nome");
    }

    throw error;
  }
}
