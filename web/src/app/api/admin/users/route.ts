import { NextResponse } from "next/server";
import { methodNotAllowed, requireAdmin } from "@/lib/api/security";
import { adminUsers } from "@/lib/users/account-mutations";

export const runtime = "nodejs";

export async function GET() {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const users = await adminUsers()
    .orderBy([user => user.status.asc(), user => user.name.asc()])
    .all();

  return NextResponse.json(users);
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
