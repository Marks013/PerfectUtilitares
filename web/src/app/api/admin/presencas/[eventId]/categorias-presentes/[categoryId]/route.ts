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
import { isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { normalizePresenceGiftCategoryName } from "@/lib/presence/gift-category";
import { bumpPublicRevision } from "@/lib/presence/revision";
import { presenceGiftCategoryUpdateSchema, zodPresenceIssues } from "@/lib/presence/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ eventId: string; categoryId: string }> };

async function ownedCategory(eventId: string, categoryId: string, tenantId: string) {
  return db.orm.public.PresenceGiftCategory.where({ id: categoryId, eventId })
    .where(category => category.event.some(event => event.tenantId.eq(tenantId)))
    .select("id")
    .first();
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gift-categories-update", limit: 60, windowMs: 60_000 });
  if (limited) return limited;
  const typeError = requireContentType(request, ["application/json"]);
  if (typeError) return typeError;
  const lengthError = requireMaxContentLength(request, 8 * 1024);
  if (lengthError) return lengthError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = presenceGiftCategoryUpdateSchema.safeParse(body.data);
  if (!parsed.success) return jsonError(400, "VALIDATION_ERROR", "Revise os dados da categoria.", zodPresenceIssues(parsed.error));
  const { eventId, categoryId } = await context.params;
  if (!(await ownedCategory(eventId, categoryId, tenantId))) return jsonError(404, "GIFT_CATEGORY_NOT_FOUND", "Categoria não encontrada.");
  try {
    const category = await db.transaction(async tx => {
      const { gifts, ...updated } = requireRecord(
        await tx.orm.public.PresenceGiftCategory.where({ id: categoryId })
          .select("id", "name", "emoji", "position")
          .include("gifts", related => related.count())
          .updateFirst({
            ...parsed.data,
            ...(parsed.data.name ? { normalizedName: normalizePresenceGiftCategoryName(parsed.data.name) } : {}),
          }),
      );
      await bumpPublicRevision(tx, eventId);
      return { ...updated, _count: { gifts } };
    });
    return NextResponse.json(category, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (isUniqueViolation(error)) return jsonError(409, "GIFT_CATEGORY_EXISTS", "Já existe uma categoria com este nome.");
    throw error;
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gift-categories-delete", limit: 30, windowMs: 60_000 });
  if (limited) return limited;
  const { eventId, categoryId } = await context.params;
  if (!(await ownedCategory(eventId, categoryId, tenantId))) return jsonError(404, "GIFT_CATEGORY_NOT_FOUND", "Categoria não encontrada.");
  await db.transaction(async tx => {
    requireRecord(await tx.orm.public.PresenceGiftCategory.where({ id: categoryId }).select("id").deleteFirst());
    await bumpPublicRevision(tx, eventId);
    await tx.orm.public.PresenceActivity.create({
      eventId,
      actorUserId: guard.session.user.id,
      action: "DELETE",
      entityType: "PresenceGiftCategory",
      entityId: categoryId,
    });
  });
  return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } });
}

export function GET() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}
export function POST() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}
