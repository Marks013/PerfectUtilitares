import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";

const userPageSize = 50;
const cursor = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional();

export const adminUserPaginationSchema = z
  .object({
    q: z.string().trim().max(120).default(""),
    after: cursor,
    before: cursor,
  })
  .refine(({ after, before }) => !(after && before));

type AdminUserPagination = z.infer<typeof adminUserPaginationSchema>;

export function adminUserPageArgs({ q, after, before }: AdminUserPagination) {
  const term = q.replaceAll(/[\\%_]/g, "\\$&");
  const where: Prisma.UserWhereInput = {
    ...(term
      ? {
          OR: [
            { name: { contains: term, mode: "insensitive" } },
            { email: { contains: term, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(before ? { id: { lt: before } } : after ? { id: { gt: after } } : {}),
  };

  // Keep the cursor stable when a user's name or status changes, including deletion.
  return {
    where,
    orderBy: { id: before ? "desc" : "asc" } as const,
    take: userPageSize + 1,
  };
}

export function adminUserPageResult<T extends { id: string }>(
  rows: T[],
  { after, before }: AdminUserPagination,
) {
  const hasMore = rows.length > userPageSize;
  const users = rows.slice(0, userPageSize);
  if (before) users.reverse();

  return {
    users,
    previousCursor: (before ? hasMore : !!after) ? (users[0]?.id ?? null) : null,
    nextCursor: (before || hasMore) ? (users.at(-1)?.id ?? null) : null,
  };
}
