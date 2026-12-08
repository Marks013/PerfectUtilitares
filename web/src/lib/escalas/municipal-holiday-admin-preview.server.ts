import { prisma } from "@/lib/prisma";
import { canonicalBranchCode } from "./branch-code";
import { applyLocalHolidayCalendar } from "./calendar";
import { EscalaError } from "./errors";
import { municipalHolidayChanges, municipalHolidayEditedDates, type MunicipalHolidayPreview } from "./municipal-holiday-admin-preview";
import type { MunicipalHolidaySettings } from "./municipal-holiday-settings";
import { readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import { escalaInputSchema } from "./schema";
import type { EscalaInput } from "./types";

const municipalityOf = (code: string) => canonicalBranchCode(code) === "02" ? "ICARAIMA" : "UMUARAMA";
const workspaceReviewRequired = () => new EscalaError(409, "ESCALA_HOLIDAY_PREVIEW_WORKSPACE", "Um rascunho não pôde ser conferido. Recarregue o calendário e tente novamente.");

export async function previewMunicipalHolidaySettings(tenantId: string, expectedRevision: number,
  proposed: MunicipalHolidaySettings): Promise<MunicipalHolidayPreview> {
  const current = await readMunicipalHolidaySettings(tenantId);
  if (current.revision !== expectedRevision) {
    throw new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_STALE", "O calendário municipal mudou. Consulte a versão atual antes de continuar.");
  }
  const changedDates = municipalHolidayEditedDates(current.settings, proposed);
  const preview: MunicipalHolidayPreview = { revision: current.revision, changes: [], drafts: [], publications: [] };
  if (!changedDates.length) return preview;
  if (changedDates.length > 62) {
    throw new EscalaError(422, "ESCALA_HOLIDAY_PREVIEW_LIMIT", "Confira até 62 alterações de data por vez.");
  }
  preview.changes = municipalHolidayChanges(current.settings, proposed);
  const ranges = [...new Set(changedDates.map(change => change.date))].map(date => ({
    startDate: { lte: date }, endDate: { gte: date },
  }));
  const plans = await prisma.escalaWorkspace.findMany({
    where: { tenantId, status: { in: ["DRAFT", "PUBLISHED"] }, OR: ranges },
    select: { id: true, revision: true, branchCode: true, branchName: true, startDate: true, endDate: true, status: true },
    orderBy: [{ branchCode: "asc" }, { startDate: "asc" }, { endDate: "asc" }, { id: "asc" }],
    take: 251,
  });
  if (plans.length > 250) {
    throw new EscalaError(422, "ESCALA_HOLIDAY_PREVIEW_LIMIT", "A alteração cruza muitos planejamentos. Confira menos datas de cada vez.");
  }
  const relevant = plans.filter(plan => changedDates.some(change => change.municipality === municipalityOf(plan.branchCode)
    && change.date >= plan.startDate && change.date <= plan.endDate));
  const selected = relevant.filter(plan => plan.status === "DRAFT");
  const revisions = selected.length ? await prisma.escalaRevision.findMany({
    where: { tenantId, OR: selected.map(plan => ({ workspaceId: plan.id, revision: plan.revision })) },
    select: { workspaceId: true, input: true },
  }) : [];
  const snapshotById = new Map(revisions.map(row => [row.workspaceId, row.input]));
  for (const { id, status, branchCode, branchName, startDate, endDate } of relevant) {
    const code = canonicalBranchCode(branchCode);
    const municipality = municipalityOf(code);
    let dates: string[];
    if (status === "PUBLISHED") {
      dates = changedDates.filter(change => change.municipality === municipality && change.date >= startDate && change.date <= endDate)
        .map(change => change.date);
    } else {
      const snapshot = escalaInputSchema.safeParse(snapshotById.get(id));
      if (!snapshot.success || canonicalBranchCode(snapshot.data.branchCode) !== code
        || snapshot.data.startDate !== startDate || snapshot.data.endDate !== endDate) throw workspaceReviewRequired();
      const input = snapshot.data;
      const before = current.revision > 0 ? applyLocalHolidayCalendar(input, current.settings) : input;
      dates = calendarDifferences(before, applyLocalHolidayCalendar(input, proposed));
    }
    if (dates.length) (status === "PUBLISHED" ? preview.publications : preview.drafts)
      .push({ branchCode: code, branchName, startDate, endDate, dates });
  }
  return preview;
}

function calendarDifferences(before: EscalaInput, after: EscalaInput): string[] {
  const dateSets = ({ policy }: EscalaInput) => [policy.holidayDates, policy.closedDates, policy.paidHolidayDates ?? [],
    policy.authorizedHolidayDates].map(dates => new Set(dates));
  const oldSets = dateSets(before), newSets = dateSets(after);
  return [...new Set([...oldSets, ...newSets].flatMap(dates => [...dates]))].sort()
    .filter(date => oldSets.some((dates, index) => dates.has(date) !== newSets[index].has(date)));
}
