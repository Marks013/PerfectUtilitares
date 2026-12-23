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
import { tenantCreateSchema, zodIssueDetails } from "@/lib/users/schema";
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db-errors";

export const runtime = "nodejs";

const tenantFields = ["id", "name", "slug", "createdAt", "updatedAt"] as const;

export async function GET() {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const tenants = await db.orm.public.Tenant.select(...tenantFields)
    .include("users", users => users.count())
    .orderBy(tenant => tenant.name.asc())
    .all();

  return NextResponse.json(tenants.map(({ users, ...tenant }) => ({ ...tenant, _count: { users } })));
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
    keyPrefix: "admin-tenants-create",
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

  const contentLengthError = requireMaxContentLength(request, 8 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = tenantCreateSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Revise os dados da empresa.", zodIssueDetails(parsed.error));
  }

  try {
    const tenant = await db.transaction(async tx => {
      const created = await tx.orm.public.Tenant.select(...tenantFields).create(parsed.data);
      await tx.orm.public.AuditLog.create({
        userId: guard.session.user.id,
        action: "CREATE",
        entity: "Tenant",
        entityId: created.id,
        metadata: parsed.data,
      });
      return created;
    });

    return NextResponse.json(tenant, { status: 201 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return jsonError(409, "TENANT_SLUG_EXISTS", "Já existe uma empresa com este identificador. Escolha outro identificador.");
    }

    throw error;
  }
}
