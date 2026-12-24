import { all, and, db } from "@/lib/db";
import { allowedBranches, type EscalaActor } from "../access/access";
import { excludeSupersededDecemberDrafts } from "./active-december-drafts";
import { canonicalBranchCode } from "../branch/branch-code";
import { dayOfWeek, monthBounds, visibleDates } from "../dates";
import { readPayrollCalendars } from "../monthly/monthly-creation.server";
import { compareBranches } from "../presentation/order";
import { isDecember2026Cutover } from "../calendar/planning-calendar";

export async function listEscalas(actor: EscalaActor) {
  const branches = await allowedBranches(actor);
  const pageSize = 200;
  const listPage = (after?: string) =>
    db.orm.public.EscalaWorkspace.where(row =>
      and(row.tenantId.eq(actor.tenantId), after ? row.id.gt(after) : all(), branches ? row.branchCode.in(branches) : all()),
    )
      .select("id", "branchCode", "branchName", "startDate", "endDate", "status", "revision", "updatedAt")
      .orderBy(row => row.id.asc())
      .limit(pageSize)
      .all();
  let page = await listPage();
  const rows = [...page];
  while (page.length === pageSize) {
    page = await listPage(page[page.length - 1].id);
    rows.push(...page);
  }
  const activeRows = await excludeSupersededDecemberDrafts(actor.tenantId, rows);
  const payroll = await readPayrollCalendars(db, actor.tenantId, activeRows);
  return activeRows
    .sort((a, b) => compareBranches(a, b) || b.startDate.localeCompare(a.startDate) || a.id.localeCompare(b.id))
    .map(row => {
      const sunday = { planningWeekStartsOn: "SUNDAY" as const };
      const calendar = payroll.get(row.id) ?? (dayOfWeek(row.startDate) === 6 || isDecember2026Cutover({ ...row, ...sunday }) ? sunday : {});
      const visible = visibleDates({ ...row, ...calendar });
      const month = visible[0]?.slice(0, 7);
      const visibleMonth = month && visible[0] === monthBounds(month).startDate && visible.at(-1) === monthBounds(month).endDate ? month : undefined;
      return {
        id: row.id,
        revision: row.revision,
        status: row.status,
        input: {
          branchCode: canonicalBranchCode(row.branchCode),
          branchName: row.branchName,
          startDate: row.startDate,
          endDate: row.endDate,
          ...calendar,
          ...(visibleMonth ? { visibleMonth } : {}),
        },
        updatedAt: row.updatedAt.toISOString(),
      };
    });
}
