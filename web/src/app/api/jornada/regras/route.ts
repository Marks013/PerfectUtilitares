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
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db-errors";
import { fromDbList } from "@/lib/db-values";
import { jornadaRuleSchema, zodIssueDetails } from "@/lib/jornada/rule-schema";

export const runtime = "nodejs";

export async function GET() {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  // Coluna booleana não tem `desc()` no Prisma 8.
  const rules = await db.orm.public.JornadaRule.orderBy([
    (rule, { fns }) => fns.raw`${rule.active}`.returns("pg/bool@1").desc(),
    rule => rule.duracaoMinutos.asc(),
  ]).all();

  return NextResponse.json(rules.map(rule => ({ ...rule, diasValidos: fromDbList(rule.diasValidos) })));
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
    return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", zodIssueDetails(parsed.error));
  }

  try {
    const rule = await db.transaction(async tx => {
      const changed = await tx.orm.public.JornadaRule.create(parsed.data);

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "CREATE",
        entity: "JornadaRule",
        entityId: changed.id,
        metadata: parsed.data,
      });
      return changed;
    });

    return NextResponse.json({ ...rule, diasValidos: fromDbList(rule.diasValidos) }, { status: 201 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return jsonError(409, "RULE_NAME_EXISTS", "Já existe regra com este nome");
    }

    throw error;
  }
}
