import { prisma } from "@/lib/prisma";
import { allowedBranches, type EscalaActor } from "./access";
import { excludeSupersededDecemberDrafts } from "./active-december-drafts";
import { canonicalBranchCode } from "./branch-code";
import { dayOfWeek, monthBounds, visibleDates } from "./dates";
import { readPayrollCalendars } from "./monthly-creation.server";
import { compareBranches } from "./order";
import { isDecember2026Cutover } from "./planning-calendar";

export async function listEscalas(actor: EscalaActor) {
  const branches = await allowedBranches(actor);
  const rows = await prisma.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, ...(branches ? { branchCode: { in: branches } } : {}) },
    orderBy: [{ branchCode: "asc" }, { startDate: "desc" }, { id: "asc" }],
  });
  const activeRows = await excludeSupersededDecemberDrafts(actor.tenantId, rows);
  const payroll = await readPayrollCalendars(prisma, actor.tenantId, activeRows);
  return activeRows
    .sort((a, b) => compareBranches(a, b) || b.startDate.localeCompare(a.startDate) || a.id.localeCompare(b.id))
    .map((row) => {
      const sunday = { planningWeekStartsOn: "SUNDAY" as const };
      const calendar = payroll.get(row.id) ?? (dayOfWeek(row.startDate) === 6 || isDecember2026Cutover({ ...row, ...sunday }) ? sunday : {});
      const visible = visibleDates({ ...row, ...calendar });
      const month = visible[0]?.slice(0, 7);
      const visibleMonth = month && visible[0] === monthBounds(month).startDate && visible.at(-1) === monthBounds(month).endDate ? month : undefined;
      return {
        id: row.id, revision: row.revision, status: row.status,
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
