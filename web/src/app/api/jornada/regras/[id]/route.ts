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
import { isRecordNotFound, isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { fromDbList } from "@/lib/db-values";
import { jornadaRulePatchSchema, mergedJornadaRuleIssues, zodIssueDetails } from "@/lib/jornada/rule-schema";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ id: string }>;
};

function validateRuleId(id: string) {
  return id.length >= 8 && id.length <= 64;
}

/** Thrown inside the transaction so the conflicting write is rolled back. */
class MergedRuleError extends Error {
  constructor(readonly issues: ReturnType<typeof mergedJornadaRuleIssues>) {
    super("The partial update conflicts with the saved rule");
  }
}

function prismaErrorResponse(error: unknown) {
  if (isRecordNotFound(error)) {
    return jsonError(404, "RULE_NOT_FOUND", "Regra não encontrada");
  }

  if (isUniqueViolation(error)) {
    return jsonError(409, "RULE_NAME_EXISTS", "Já existe regra com este nome");
  }

  throw error;
}

export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  if (!validateRuleId(id)) {
    return jsonError(400, "INVALID_RULE_ID", "Identificador inválido");
  }

  const rule = await db.orm.public.JornadaRule.first({ id });
  if (!rule) {
    return jsonError(404, "RULE_NOT_FOUND", "Regra não encontrada");
  }

  return NextResponse.json({ ...rule, diasValidos: fromDbList(rule.diasValidos) });
}

export function POST() {
  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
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
  if (!validateRuleId(id)) {
    return jsonError(400, "INVALID_RULE_ID", "Identificador inválido");
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-regra-update",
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

  const contentLengthError = requireMaxContentLength(request, 16 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = jornadaRulePatchSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", zodIssueDetails(parsed.error));
  }

  if (Object.keys(parsed.data).length === 0) {
    return jsonError(400, "EMPTY_UPDATE", "Informe ao menos um campo");
  }

  try {
    const rule = await db.transaction(async tx => {
      const changed = requireRecord(await tx.orm.public.JornadaRule.where({ id }).updateFirst(parsed.data));

      // The update locks the row, so the returned record is the merged one.
      const issues = mergedJornadaRuleIssues(changed, parsed.data);
      if (issues.length) throw new MergedRuleError(issues);

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "UPDATE",
        entity: "JornadaRule",
        entityId: changed.id,
        metadata: parsed.data,
      });
      return changed;
    });

    return NextResponse.json({ ...rule, diasValidos: fromDbList(rule.diasValidos) });
  } catch (error) {
    if (error instanceof MergedRuleError) {
      return jsonError(400, "VALIDATION_ERROR", "Dados inválidos", error.issues);
    }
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
  if (!validateRuleId(id)) {
    return jsonError(400, "INVALID_RULE_ID", "Identificador inválido");
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "jornada-regra-delete",
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  try {
    const rule = await db.transaction(async tx => {
      const changed = requireRecord(await tx.orm.public.JornadaRule.where({ id }).updateFirst({ active: false }));

      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "DEACTIVATE",
        entity: "JornadaRule",
        entityId: changed.id,
        metadata: { id },
      });
      return changed;
    });

    return NextResponse.json({ ...rule, diasValidos: fromDbList(rule.diasValidos) });
  } catch (error) {
    return prismaErrorResponse(error);
  }
}
