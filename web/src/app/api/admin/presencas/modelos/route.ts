import { NextResponse } from "next/server";
import {
  enforcePersistentRateLimit,
  jsonError,
  readJsonBody,
  requireAdmin,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { db } from "@/lib/db";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { checkCover, missingCover } from "@/lib/presence/cover-access";
import { templateIdentity, templateUpdate, templateWrite, visualTheme } from "@/lib/presence/invitation-template";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const fields = ["id", "name", "theme", "content", "updatedAt"] as const;

async function authorize() {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  return tenantId || jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para usar os modelos.");
}

export async function GET() {
  const tenantId = await authorize();
  if (typeof tenantId !== "string") return tenantId;
  const templates = await db.orm.public.PresenceInvitationTemplate.where({ tenantId })
    .select(...fields)
    .orderBy([template => template.updatedAt.desc(), template => template.id.desc()])
    .all();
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
    const deleted = await db.orm.public.PresenceInvitationTemplate.where({
      tenantId,
      id: parsed.data.id,
      updatedAt: new Date(parsed.data.updatedAt),
    }).deleteAndCount();
    if (!deleted) return changed();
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
    content: content ?? null,
    coverPhotoId: theme.coverPhotoId ?? null,
  };
  try {
    if (operation === "replace") {
      const { id, updatedAt } = templateUpdate.parse(parsed.data);
      // Um único UPDATE condicional: a versão aberta não sobrescreve uma mais nova.
      const [model] = await db.orm.public.PresenceInvitationTemplate.where({ tenantId, id, updatedAt: new Date(updatedAt) })
        .select(...fields)
        .updateAll(data);
      return model ? NextResponse.json(model, { headers }) : changed();
    }
    const model = await db.orm.public.PresenceInvitationTemplate.select(...fields).create({ ...data, tenantId });
    return NextResponse.json(model, { status: 201, headers });
  } catch (error) {
    if (isForeignKeyViolation(error)) return missingCover();
    if (isUniqueViolation(error)) return jsonError(409, "TEMPLATE_EXISTS", "Este nome já está em uso. Escolha outro ou atualize o modelo existente.");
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
