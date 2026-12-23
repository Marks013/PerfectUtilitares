import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import {
  enforcePersistentRateLimit,
  jsonError,
  readJsonBody,
  requireAdmin,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { checkCover, missingCover } from "@/lib/presence/cover-access";
import { templateIdentity, templateUpdate, templateWrite, visualTheme } from "@/lib/presence/invitation-template";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const select = { id: true, name: true, theme: true, content: true, updatedAt: true } as const;

async function authorize() {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  return tenantId || jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para usar os modelos.");
}

export async function GET() {
  const tenantId = await authorize();
  if (typeof tenantId !== "string") return tenantId;
  const templates = await prisma.presenceInvitationTemplate.findMany({
    where: { tenantId },
    select,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  return NextResponse.json(templates, { headers });
}

function changed() {
  return jsonError(409, "TEMPLATE_CHANGED", "Este modelo mudou ou foi excluído. Atualize a lista antes de continuar.");
}

async function write(request: Request, operation: "create" | "replace" | "delete") {
  const tenantId = await authorize();
  if (typeof tenantId !== "string") return tenantId;
  const problem = requireSameOrigin(request) ?? requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 16 * 1024);
  if (problem) return problem;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "presence-template-write",
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) return limited;
  const json = await readJsonBody(request);
  if (!json.ok) return json.response;
  if (operation === "delete") {
    const parsed = templateIdentity.safeParse(json.data);
    if (!parsed.success) return jsonError(400, "INVALID_TEMPLATE", "Selecione o modelo a excluir.");
    const result = await prisma.presenceInvitationTemplate.deleteMany({
      where: { tenantId, id: parsed.data.id, updatedAt: new Date(parsed.data.updatedAt) },
    });
    if (!result.count) return changed();
    return NextResponse.json({ deleted: true }, { headers });
  }

  const parsed = (operation === "replace" ? templateUpdate : templateWrite).safeParse(json.data);
  if (!parsed.success) return jsonError(400, "INVALID_TEMPLATE", "Confira o nome, o contato e os dados do modelo.");
  const { name, content } = parsed.data;
  const theme = content ? parsed.data.theme : visualTheme(parsed.data.theme);
  const invalidCover = await checkCover(tenantId, theme.coverPhotoId);
  if (invalidCover) return invalidCover;
  const data = {
    name,
    theme,
    content: content ?? Prisma.DbNull,
    coverPhotoId: theme.coverPhotoId ?? null,
  };
  try {
    if (operation === "replace") {
      const { id, updatedAt } = templateUpdate.parse(parsed.data);
      const model = await prisma.presenceInvitationTemplate.update({
        where: { tenantId, id, updatedAt: new Date(updatedAt) },
        data,
        select,
      });
      return NextResponse.json(model, { headers });
    }
    const model = await prisma.presenceInvitationTemplate.create({ data: { ...data, tenantId }, select });
    return NextResponse.json(model, { status: 201, headers });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") return changed();
      if (error.code === "P2003") return missingCover();
      if (error.code === "P2002") return jsonError(409, "TEMPLATE_EXISTS", "Este nome já está em uso. Escolha outro ou atualize o modelo existente.");
    }
    throw error;
  }
}

export function POST(request: Request) {
  return write(request, "create");
}
export function PATCH(request: Request) {
  return write(request, "replace");
}
export function DELETE(request: Request) {
  return write(request, "delete");
}
