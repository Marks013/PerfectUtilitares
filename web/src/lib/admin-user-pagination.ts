import { z } from "zod";
import { all, db, or } from "@/lib/db";

const userPageSize = 50;
const cursor = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,80}$/)
  .optional();

export const adminUserPaginationSchema = z
  .object({
    q: z.string().trim().max(120).default(""),
    after: cursor,
    before: cursor,
  })
  .refine(({ after, before }) => !(after && before));

type AdminUserPagination = z.infer<typeof adminUserPaginationSchema>;

/** Consulta da página: filtro, ordem e limite. Quem chama escolhe os campos. */
export function adminUserPageQuery({ q, after, before }: AdminUserPagination) {
  const term = q.replaceAll(/[\\%_]/g, "\\$&");
  let users = db.orm.public.User.where(all());
  if (term) users = users.where(user => or(user.name.ilike(`%${term}%`), user.email.ilike(`%${term}%`)));
  if (before) users = users.where(user => user.id.lt(before));
  else if (after) users = users.where(user => user.id.gt(after));

  // Keep the cursor stable when a user's name or status changes, including deletion.
  return users.orderBy(user => (before ? user.id.desc() : user.id.asc())).limit(userPageSize + 1);
}

export function adminUserPageResult<T extends { id: string }>(rows: T[], { after, before }: AdminUserPagination) {
  const hasMore = rows.length > userPageSize;
  const users = rows.slice(0, userPageSize);
  if (before) users.reverse();

  return {
    users,
    previousCursor: (before ? hasMore : !!after) ? (users[0]?.id ?? null) : null,
    nextCursor: before || hasMore ? (users.at(-1)?.id ?? null) : null,
  };
}
