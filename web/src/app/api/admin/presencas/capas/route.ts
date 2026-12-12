import { NextResponse } from "next/server";
import {
  enforcePersistentRateLimit,
  jsonError,
  requireAdmin,
  requireSameOrigin,
} from "@/lib/api/security";
import {
  presenceCoverNotFound,
  presenceCoverResponse,
  readPresenceCoverId,
  readPresenceCoverUpload,
} from "@/lib/presence/cover-upload";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COVER_UPLOAD_LOCK_NAMESPACE = 943023;
const MAX_COVERS_PER_TENANT = 256;
const MAX_UNLINKED_COVERS_PER_TENANT = 24;

async function requireCoverAdmin() {
  const guard = await requireAdmin();
  if (!guard.ok) return { error: guard.response } as const;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return { error: jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para gerenciar capas.") } as const;
  }
  return { tenantId } as const;
}

export async function GET(request: Request) {
  const admin = await requireCoverAdmin();
  if (admin.error) return admin.error;

  const id = readPresenceCoverId(request);
  if (!id) return presenceCoverNotFound();

  const photo = await prisma.presenceCoverPhoto.findFirst({
    where: { id, tenantId: admin.tenantId },
    select: { bytes: true },
  });
  return photo ? presenceCoverResponse(photo.bytes) : presenceCoverNotFound();
}

export async function POST(request: Request) {
  const admin = await requireCoverAdmin();
  if (admin.error) return admin.error;

  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-covers-upload",
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const image = await readPresenceCoverUpload(request);
  if (image.error) return image.error;

  const { tenantId } = admin;
  const bytes = Uint8Array.from(image.bytes);
  const photo = await prisma.$transaction(async (tx) => {
    // Serialize uploads for the tenant across workers so parallel uploads cannot exceed the quota.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COVER_UPLOAD_LOCK_NAMESPACE}::integer, hashtext(${tenantId}))`;
    const total = await tx.presenceCoverPhoto.count({ where: { tenantId } });
    if (total >= MAX_COVERS_PER_TENANT) return { error: "COVER_STORAGE_LIMIT" } as const;

    const unlinked = await tx.presenceCoverPhoto.count({
      where: { tenantId, events: { none: {} }, templates: { none: {} } },
    });
    if (unlinked >= MAX_UNLINKED_COVERS_PER_TENANT) return { error: "COVER_PENDING_LIMIT" } as const;

    return tx.presenceCoverPhoto.create({
      data: { tenantId, bytes },
      select: { id: true },
    });
  });

  if ("error" in photo) {
    const message = photo.error === "COVER_STORAGE_LIMIT"
      ? "A empresa atingiu o limite de capas armazenadas."
      : "Há muitas capas sem uso. Salve a capa em um convite ou aguarde a limpeza automática.";
    return jsonError(409, photo.error, message);
  }

  return NextResponse.json(photo, { status: 201, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}
