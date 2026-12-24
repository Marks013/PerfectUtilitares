import { NextResponse } from "next/server";
import { z } from "zod";
import { adminUserPageQuery, adminUserPageResult, adminUserPaginationSchema } from "@/lib/admin-user-pagination";
import { methodNotAllowed, requireAdmin } from "@/lib/api/security";
import { and, db } from "@/lib/db";
import { toDateOnly } from "@/lib/db-values";
import { getUsagePeriodRange, type UsagePeriod } from "@/lib/usage/period";

export const runtime = "nodejs";

const querySchema = z.object({
  period: z.enum(["day", "month", "year"]).default("day"),
});

const emptyModules = () => ({
  JORNADA: 0,
  FOTOS: 0,
  PDF: 0,
});

export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    period: url.searchParams.get("period") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "INVALID_PERIOD", message: "Período de uso inválido." } }, { status: 400 });
  }

  const period: UsagePeriod = parsed.data.period;
  const pagination = adminUserPaginationSchema.safeParse({
    q: url.searchParams.get("q") ?? undefined,
    after: url.searchParams.get("after") ?? undefined,
    before: url.searchParams.get("before") ?? undefined,
  });
  if (!pagination.success) {
    return NextResponse.json({ error: { code: "INVALID_PAGE", message: "Busca ou página inválida." } }, { status: 400 });
  }
  const { start, end } = getUsagePeriodRange(period);
  const { users, nextCursor, previousCursor } = adminUserPageResult(
    await adminUserPageQuery(pagination.data)
      .select("id", "name", "email", "role", "status")
      .include("tenant", tenant => tenant.select("name"))
      .all(),
    pagination.data,
  );
  const userIds = users.map(({ id }) => id);
  const totals = users.length
    ? await db.orm.public.UserUsageDaily.where(usage => and(usage.userId.in(userIds), usage.date.gte(toDateOnly(start)), usage.date.lt(toDateOnly(end))))
        .groupBy("userId", "module")
        .aggregate(usage => ({ count: usage.sum("count"), inputBytes: usage.sumBigInt("inputBytes"), outputBytes: usage.sumBigInt("outputBytes") }))
    : [];

  const usageByUser = new Map<
    string,
    {
      total: number;
      modules: ReturnType<typeof emptyModules>;
      inputBytes: bigint;
      outputBytes: bigint;
    }
  >();

  for (const item of totals) {
    const current = usageByUser.get(item.userId) ?? {
      total: 0,
      modules: emptyModules(),
      inputBytes: 0n,
      outputBytes: 0n,
    };
    const count = item.count ?? 0;
    current.total += count;
    current.modules[item.module] += count;
    current.inputBytes += item.inputBytes ?? 0n;
    current.outputBytes += item.outputBytes ?? 0n;
    usageByUser.set(item.userId, current);
  }

  return NextResponse.json(
    {
      period,
      start: start.toISOString().slice(0, 10),
      endExclusive: end.toISOString().slice(0, 10),
      nextCursor,
      previousCursor,
      users: users.map(user => {
        const usage = usageByUser.get(user.id) ?? {
          total: 0,
          modules: emptyModules(),
          inputBytes: 0n,
          outputBytes: 0n,
        };

        return {
          ...user,
          total: usage.total,
          modules: usage.modules,
          inputBytes: usage.inputBytes.toString(),
          outputBytes: usage.outputBytes.toString(),
        };
      }),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export function POST() {
  return methodNotAllowed(["GET"]);
}

export function PATCH() {
  return methodNotAllowed(["GET"]);
}

export function DELETE() {
  return methodNotAllowed(["GET"]);
}
