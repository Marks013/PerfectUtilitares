import { NextResponse } from "next/server";
import { jsonError, methodNotAllowed, requireAdmin } from "@/lib/api/security";
import { adminUserPage, adminUserPaginationSchema } from "@/lib/admin-user-pagination";

export const runtime = "nodejs";

/** Mesma página da tela: `q` busca por nome ou e-mail; `after`/`before` são os cursores devolvidos. */
export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const parsed = adminUserPaginationSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Página de usuários inválida");
  }

  return NextResponse.json(await adminUserPage(parsed.data));
}

export function PATCH() {
  return methodNotAllowed(["GET"]);
}

export function DELETE() {
  return methodNotAllowed(["GET"]);
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
