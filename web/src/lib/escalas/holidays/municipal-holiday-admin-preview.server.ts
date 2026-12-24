import { and, db, or } from "@/lib/db";
import { canonicalBranchCode } from "../branch/branch-code";
import { legacyBranchProfile } from "../branch/branch-profile";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { EscalaError } from "../errors";
import { municipalHolidayChanges, municipalHolidayEditedDates, type MunicipalHolidayPreview } from "./municipal-holiday-admin-preview";
import type { MunicipalHolidaySettings } from "./municipal-holiday-settings";
import { readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import { escalaInputSchema } from "../schema";
import type { EscalaInput } from "../types";

const municipalityOf = (code: string, profiles: Map<string, string>) => profiles.get(canonicalBranchCode(code)) ?? legacyBranchProfile(code).municipality;
const workspaceReviewRequired = () =>
  new EscalaError(409, "ESCALA_HOLIDAY_PREVIEW_WORKSPACE", "Um rascunho não pôde ser conferido. Recarregue o calendário e tente novamente.");

export async function previewMunicipalHolidaySettings(
  tenantId: string,
  expectedRevision: number,
  proposed: MunicipalHolidaySettings,
): Promise<MunicipalHolidayPreview> {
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
  preview.changes = municipalHolidayChanges(changedDates);
  const orm = db.orm.public;
  const statuses = ["DRAFT", "PUBLISHED"];
  const allDates = [...new Set(changedDates.map(change => change.date))];
  // Keep stored aliases (such as "2" and "02") while filtering city and date
  // together before counting workspaces against the safety limit.
  const branches = await orm.EscalaWorkspace.where(plan =>
    and(plan.tenantId.eq(tenantId), plan.status.in(statuses), or(...allDates.map(date => and(plan.startDate.lte(date), plan.endDate.gte(date))))),
  )
    .groupBy("branchCode")
    .aggregate(plans => ({ n: plans.count() }));
  const profiles = new Map(
    (await orm.EscalaBranchProfile.where({ tenantId }).select("branchCode", "municipality").all()).map(row => [row.branchCode, row.municipality]),
  );
  const eligible: { codes: string[]; dates: string[]; draftOnly?: true }[] = (["ICARAIMA", "UMUARAMA"] as const).flatMap(municipality => {
    const dates = changedDates.filter(change => change.municipality === municipality).map(change => change.date);
    const codes = branches.filter(({ branchCode }) => municipalityOf(branchCode, profiles) === municipality).map(({ branchCode }) => branchCode);
    return dates.length && codes.length ? [{ codes, dates }] : [];
  });
  // A draft keeps the profile stamped when it was created, which can differ from the branch's current
  // parameter. So every draft in range is read and its own snapshot decides which dates apply to it.
  // Published plans carry no snapshot here and follow the branch's current parameter.
  if (branches.length) eligible.push({ codes: branches.map(({ branchCode }) => branchCode), dates: allDates, draftOnly: true });
  if (!eligible.length) return preview;
  const plans = await orm.EscalaWorkspace.where(plan =>
    and(
      plan.tenantId.eq(tenantId),
      plan.status.in(statuses),
      or(
        ...eligible.map(({ codes, dates, draftOnly }) =>
          and(
            ...(draftOnly ? [plan.status.eq("DRAFT")] : []),
            plan.branchCode.in(codes),
            or(...dates.map(date => and(plan.startDate.lte(date), plan.endDate.gte(date)))),
          ),
        ),
      ),
    ),
  )
    .select("id", "revision", "branchCode", "branchName", "startDate", "endDate", "status")
    .orderBy([plan => plan.branchCode.asc(), plan => plan.startDate.asc(), plan => plan.endDate.asc(), plan => plan.id.asc()])
    .limit(251)
    .all();
  if (plans.length > 250) {
    throw new EscalaError(422, "ESCALA_HOLIDAY_PREVIEW_LIMIT", "A alteração cruza muitos planejamentos. Confira menos datas de cada vez.");
  }
  const selected = plans.filter(plan => plan.status === "DRAFT");
  const revisions = selected.length
    ? await orm.EscalaRevision.where(version =>
        and(version.tenantId.eq(tenantId), or(...selected.map(plan => and(version.workspaceId.eq(plan.id), version.revision.eq(plan.revision))))),
      )
        .select("workspaceId", "input")
        .all()
    : [];
  const snapshotById = new Map(revisions.map(row => [row.workspaceId, row.input]));
  for (const { id, status, branchCode, branchName, startDate, endDate } of plans) {
    const code = canonicalBranchCode(branchCode);
    const municipality = municipalityOf(code, profiles);
    let dates: string[];
    if (status === "PUBLISHED") {
      dates = changedDates
        .filter(change => change.municipality === municipality && change.date >= startDate && change.date <= endDate)
        .map(change => change.date);
    } else {
      const snapshot = escalaInputSchema.safeParse(snapshotById.get(id));
      if (
        !snapshot.success ||
        canonicalBranchCode(snapshot.data.branchCode) !== code ||
        snapshot.data.startDate !== startDate ||
        snapshot.data.endDate !== endDate
      )
        throw workspaceReviewRequired();
      const input = snapshot.data;
      const before = current.revision > 0 ? applyLocalHolidayCalendar(input, current.settings) : input;
      dates = calendarDifferences(before, applyLocalHolidayCalendar(input, proposed));
    }
    if (dates.length) (status === "PUBLISHED" ? preview.publications : preview.drafts).push({ branchCode: code, branchName, startDate, endDate, dates });
  }
  return preview;
}

function calendarDifferences(before: EscalaInput, after: EscalaInput): string[] {
  const dateSets = ({ policy }: EscalaInput) =>
    [policy.holidayDates, policy.closedDates, policy.paidHolidayDates ?? [], policy.authorizedHolidayDates].map(dates => new Set(dates));
  const oldSets = dateSets(before),
    newSets = dateSets(after);
  return [...new Set([...oldSets, ...newSets].flatMap(dates => [...dates]))]
    .sort()
    .filter(date => oldSets.some((dates, index) => dates.has(date) !== newSets[index].has(date)));
}
