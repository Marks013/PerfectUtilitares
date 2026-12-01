import type { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "./access";
import { approvedShiftIdsForEmployee, buildEscalaApprovedPolicy, createInputFromEscalaApprovedPolicy } from "./approved-policy";
import { loadEscalaApproval } from "./approved-policy-service";
import { monthBounds, visibleDates } from "./dates";
import { EscalaError } from "./errors";
import { carryMonthlyConfiguration, precedingMonth, scheduledMonth } from "./monthly-creation";
import { stableEscalaJson } from "./operational-input-policy";
import { escalaInputSchema } from "./schema";
import { markingKey, markingsFromShift } from "./shift-catalog/domain";
import { manualAssignmentIssues, manualShiftAt, manualShiftIssues, materializeManualShiftOverrides, resolveManualShiftWindow, withManualShiftOverride } from "./shift-catalog/manual-override";
import { canAssignCatalogShift } from "./shift-catalog/reference-choices";
import type { EscalaInput } from "./types";
import { workforceClock } from "./workforce-clock";

type MonthlySource = { input: EscalaInput; approvedPolicyVersionId: string | null; workspaceId: string; revision: number };
type MonthlyApproval = Awaited<ReturnType<typeof loadEscalaApproval>>["snapshot"];

/** Carry confirmed clocks, not attendance, into a newly created compatible period. */
export async function inheritMonthlyCatalogClocks(db: Prisma.TransactionClient, actor: EscalaActor,
  target: EscalaInput, source: EscalaInput, approval?: MonthlyApproval): Promise<EscalaInput> {
  const month = scheduledMonth(target);
  if (!month || (!actor.admin && !approval) || target.branchCode !== source.branchCode || scheduledMonth(source) !== precedingMonth(month)) return target;
  const previousEnd = monthBounds(precedingMonth(month)).endDate;
  const begin = visibleDates(target)[0];
  if (!begin) return target;
  const people = (input: EscalaInput) => {
    const entries = new Map<string, EscalaInput["employees"][number] | null>();
    for (const person of input.employees) {
      const key = person.registration.trim();
      if (key) entries.set(key, entries.has(key) ? null : person);
    }
    return entries;
  };
  const previous = people(source);
  const shifts = new Map(target.shifts.map(shift => [shift.id, shift]));
  const previousShifts = new Map(source.shifts.map(shift => [shift.id, shift]));
  const planned = new Map<string, EscalaInput["employees"][number]>();
  const commitments = new Map<string, EscalaInput["assignments"]>();
  for (const day of target.assignments) {
    const days = commitments.get(day.employeeId) ?? [];
    days.push(day);
    commitments.set(day.employeeId, days);
  }
  const catalog = new Map<number, readonly string[] | null>();
  for (const [registration, person] of people(target)) {
    const old = previous.get(registration);
    if (!person || !old || !canAssignCatalogShift(person) || !canAssignCatalogShift(old) || old.activeFrom !== person.activeFrom
      || old.activeUntil && old.activeUntil < begin || person.activeUntil && person.activeUntil < begin) continue;
    const from = person.activeFrom > begin ? person.activeFrom : begin;
    if (from > target.endDate || manualShiftAt(person, from)) continue;
    const newDefault = workforceClock(person, shifts);
    const previousDefault = workforceClock(old, previousShifts);
    if (newDefault && stableEscalaJson(newDefault.segments) !== stableEscalaJson(previousDefault?.segments)) continue;
    const selection = old.manualShiftOverrides?.find(choice => choice.continues &&
      choice.effectiveFrom <= previousEnd && choice.effectiveUntil >= previousEnd);
    if (!selection || selection.catalogCode === null) continue;
    const marks = markingKey(selection.markings);
    if (!catalog.has(selection.catalogCode)) {
      const { getActiveTurnoCatalogEntry } = await import("./shift-catalog/catalog");
      try { catalog.set(selection.catalogCode, (await getActiveTurnoCatalogEntry(actor, selection.catalogCode, db)).markings); }
      catch (error) {
        if (!(error instanceof EscalaError) || ![404, 409, 422].includes(error.status)) throw error;
        catalog.set(selection.catalogCode, null);
      }
    }
    if (catalog.get(selection.catalogCode)?.join(" ") !== selection.markings.join(" ")) continue;
    const allowed = approval && approvedShiftIdsForEmployee(approval, person);
    const sameClock = (shift: EscalaInput["shifts"][number]) => {
      const value = markingsFromShift(shift);
      return value.ok && markingKey(value.markings) === marks;
    };
    if (approval && !approval.seed.shifts.some(shift => allowed?.has(shift.id) && sameClock(shift))) continue;
    const local = [...shifts.values()].find(sameClock);
    const shiftId = local?.id ?? `catalog-${selection.catalogCode}`;
    if (!local && shifts.has(shiftId)) continue;
    const window = resolveManualShiftWindow(target, person, from);
    const updated = withManualShiftOverride(person, { ...selection, shiftId, continues: undefined, ...window });
    if (person.originalShiftIds === undefined) delete updated.originalShiftIds;
    let candidate: EscalaInput;
    try {
      candidate = materializeManualShiftOverrides({
        ...target, employees: [updated], shifts: [...shifts.values()], assignments: commitments.get(person.id) ?? [],
      });
    } catch (error) {
      if (!(error instanceof EscalaError) || error.code !== "ESCALA_SHIFT_LIMIT") throw error;
      continue;
    }
    // Check a hypothetical working day throughout the interval without creating attendance on any date.
    if (manualShiftIssues({ ...candidate, generationMode: "HOURS_ONLY" }).length || manualAssignmentIssues(candidate).length) continue;
    for (const shift of candidate.shifts) shifts.set(shift.id, shift);
    planned.set(person.id, candidate.employees[0]);
  }
  return planned.size ? { ...target, employees: target.employees.map(person => planned.get(person.id) ?? person), shifts: [...shifts.values()] } : target;
}

/** Configuration and operational evidence can come from different revisions of the same branch/month. */
export async function precedingSchedules(db: Prisma.TransactionClient, actor: EscalaActor, target: EscalaInput) {
  const visibleMonth = scheduledMonth(target);
  if (!visibleMonth) return;
  const month = precedingMonth(visibleMonth);
  if (month < "2000-01") return;
  const { startDate, endDate } = monthBounds(month);
  const rows = await db.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: { lte: startDate }, endDate: { gte: endDate } },
    select: { id: true, revision: true, status: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  let configurationDraft: MonthlySource | undefined, configurationPublished: MonthlySource | undefined;
  let patternDraft: MonthlySource | undefined, patternPublished: MonthlySource | undefined;
  for (const row of rows) {
    if (row.status !== "DRAFT" && row.status !== "PUBLISHED") continue;
    const version = await db.escalaRevision.findUnique({
      where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: row.revision } },
      select: { input: true, approvedPolicyVersionId: true },
    });
    const parsed = escalaInputSchema.safeParse(version?.input);
    if (!version || !parsed.success || parsed.data.branchCode !== target.branchCode || scheduledMonth(parsed.data) !== month) continue;
    const source = { input: parsed.data, approvedPolicyVersionId: version.approvedPolicyVersionId, workspaceId: row.id, revision: row.revision };
    const usablePattern = !source.input.needsRegeneration && source.input.assignments.some(day =>
      day.date.startsWith(month + "-") && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY"));
    if (row.status === "DRAFT") {
      configurationDraft ??= source;
      if (usablePattern) patternDraft ??= source;
    } else {
      configurationPublished ??= source;
      if (usablePattern) patternPublished ??= source;
    }
    if (patternDraft) break;
  }
  return { configuration: configurationDraft ?? configurationPublished, pattern: (patternDraft ?? patternPublished)?.input };
}

export async function authorizeMonthlyConfiguration(db: Prisma.TransactionClient, actor: EscalaActor,
  target: EscalaInput, source: MonthlySource) {
  if (!source.approvedPolicyVersionId) return;
  let parent: Awaited<ReturnType<typeof loadEscalaApproval>>;
  try { parent = await loadEscalaApproval(actor, source.approvedPolicyVersionId, db, source.input); }
  catch (error) { if (error instanceof EscalaError && (error.status === 403 || error.status === 409)) return; throw error; }
  // A configuration explicitly registered for the target period takes precedence,
  // even when all versions were revoked. The fallback must not bypass that choice.
  const exact = await db.escalaBranchPolicyVersion.findFirst({
    where: { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: target.startDate, endDate: target.endDate },
    select: { id: true },
  });
  if (exact) return;
  const inherited = carryMonthlyConfiguration(target, source.input);
  const candidate = buildEscalaApprovedPolicy({
    input: {
      ...inherited, shifts: parent.snapshot.seed.shifts,
      employees: parent.snapshot.seed.employees.map(person => ({
        ...person, historyKnown: false, history: [], manualShiftOverrides: undefined,
        manualShiftBaseIds: undefined, manualShiftByDate: undefined,
      })),
    },
    version: 1, carriedApproval: true, selectedSeedAssignments: [],
    regimeModelSelections: parent.snapshot.regimeModels.map(model => ({
      id: model.id, label: model.label, employeeId: model.sourceEmployeeId,
    })),
    provenance: {
      tenantId: actor.tenantId, approvedById: parent.row.approvedById, approvedAt: parent.row.approvedAt.toISOString(),
      origin: { workspaceId: source.workspaceId, revision: source.revision },
    },
  });
  if (!candidate.ok) return;
  const { snapshot, approvedAt, ...record } = candidate.value;
  const canonical = createInputFromEscalaApprovedPolicy(snapshot, record.snapshotHash);
  if (!canonical.ok) return;
  const row = await db.escalaBranchPolicyVersion.create({ data: {
    ...record, snapshot: JSON.parse(JSON.stringify(snapshot)), approvedAt: new Date(approvedAt),
  } });
  return { id: row.id, input: canonical.value };
}
