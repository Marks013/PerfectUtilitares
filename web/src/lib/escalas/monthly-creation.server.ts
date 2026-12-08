import { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "./access";
import type { EscalaMonthlyInheritance } from "./access-contracts";
import { approvedShiftIdsForEmployee, buildEscalaApprovedPolicy, createInputFromEscalaApprovedPolicy } from "./approved-policy";
import { loadEscalaApproval } from "./approved-policy-service";
import { applyLocalHolidayCalendar } from "./calendar";
import { addDays, operationalDates, visibleDates } from "./dates";
import { EscalaError } from "./errors";
import { carryMonthlyConfiguration, precedesMonthlyPeriod, precedingMonth, scheduledMonth } from "./monthly-creation";
import { inheritObservedMonthlySetup } from "./monthly-observed-inheritance";
import { inheritMonthlyPattern } from "./monthly-pattern";
import { stableEscalaJson } from "./operational-input-policy";
import { decideEscalaPermission, type EscalaPermissionContext } from "./permissions";
import { isPayrollPeriod, planningPeriodForMonth } from "./planning-calendar";
import { reducedClockMinutes } from "./reduced-clock";
import { escalaInputSchema } from "./schema";
import { applyFixedWeekendProfile, withBranchPlanningDefaults } from "./rest-configuration";
import { isValidatorIntegrationCode, markingKey, markingsFromShift, turnoClockWorkMinutes } from "./shift-catalog/domain";
import { manualAssignmentIssues, manualShiftAt, manualShiftIssues, materializeManualShiftOverrides, resolveManualShiftWindow, withManualShiftOverride } from "./shift-catalog/manual-override";
import { canAssignCatalogShift } from "./shift-catalog/reference-choices";
import type { EscalaInput } from "./types";
import { workforceClock } from "./workforce-clock";

type MonthlySource = { input: EscalaInput; approvedPolicyVersionId: string | null; workspaceId: string; revision: number };
type MonthlyApproval = Awaited<ReturnType<typeof loadEscalaApproval>>["snapshot"];

/** The first payroll cycle can reuse recurring settings, without adopting civil dates or approval. */
async function firstPayrollConfiguration(db: Prisma.TransactionClient, actor: EscalaActor, target: EscalaInput): Promise<MonthlySource | undefined> {
  if (!isPayrollPeriod(target)) return;
  const nearby = await db.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: { lt: target.startDate },
      endDate: { gte: addDays(target.startDate, -42) }, status: { in: ["DRAFT", "PUBLISHED"] } },
    select: { id: true, revision: true },
    orderBy: [{ startDate: "desc" }, { updatedAt: "desc" }, { id: "asc" }],
  });
  for (const row of nearby) {
    const version = await db.escalaRevision.findUnique({ where: { tenantId_workspaceId_revision: {
      tenantId: actor.tenantId, workspaceId: row.id, revision: row.revision,
    } }, select: { input: true, approvedPolicyVersionId: true } });
    const parsed = escalaInputSchema.safeParse(version?.input);
    if (!parsed.success || parsed.data.branchCode !== target.branchCode || parsed.data.periodMode || !scheduledMonth(parsed.data)) continue;
    if (version?.approvedPolicyVersionId) {
      try { await loadEscalaApproval(actor, version.approvedPolicyVersionId, db, parsed.data); }
      catch (error) {
        if (error instanceof EscalaError && [403, 409].includes(error.status)) continue;
        throw error;
      }
    }
    return { input: parsed.data, workspaceId: row.id, revision: row.revision, approvedPolicyVersionId: null };
  }
}

/** Carry confirmed clocks, not attendance, into a newly created compatible period. */
export async function inheritMonthlyCatalogClocks(db: Prisma.TransactionClient, actor: EscalaActor,
  target: EscalaInput, source: EscalaInput, approval?: MonthlyApproval): Promise<EscalaInput> {
  if ((!actor.admin && !approval) || target.branchCode !== source.branchCode || !precedesMonthlyPeriod(source, target)) return target;
  const previousEnd = visibleDates(source).at(-1);
  const begin = visibleDates(target)[0];
  if (!begin || !previousEnd) return target;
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
  let lockedGlobalCatalog = false, lockedValidator = false;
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
    const fromValidator = isValidatorIntegrationCode(selection.catalogCode);
    if (fromValidator) {
      const { validatorShiftWritesEnabled } = await import("./shift-catalog/validator-swap");
      if (!validatorShiftWritesEnabled()) continue;
      const origin = person.sourceSchedule, lastOrigin = old.sourceSchedule;
      if (origin?.code !== lastOrigin?.code || origin?.weekday !== lastOrigin?.weekday || origin?.saturday !== lastOrigin?.saturday) continue;
      const [first, second] = turnoClockWorkMinutes(selection.markings), duration = first + second;
      if (reducedClockMinutes(person, shifts) !== duration || reducedClockMinutes(old, previousShifts) !== duration) continue;
    }
    const marks = markingKey(selection.markings);
    if (!catalog.has(selection.catalogCode)) {
      if (fromValidator) {
        if (!lockedValidator) {
          const { lockValidatorShiftRegistry } = await import("./shift-catalog/validator-swap");
          await lockValidatorShiftRegistry(db);
          lockedValidator = true;
        }
        const { getValidatorTurnoClock } = await import("./shift-catalog/validator-registered-clocks");
        catalog.set(selection.catalogCode, (await getValidatorTurnoClock(selection.catalogCode, db))?.markings ?? null);
      } else {
        const { getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } = await import("./shift-catalog/catalog");
        if (!lockedGlobalCatalog) {
          await lockGlobalTurnoCatalog(db);
          lockedGlobalCatalog = true;
        }
        try { catalog.set(selection.catalogCode, (await getActiveTurnoCatalogEntry(actor, selection.catalogCode, db)).markings); }
        catch (error) {
          if (!(error instanceof EscalaError) || ![404, 409, 422].includes(error.status)) throw error;
          catalog.set(selection.catalogCode, null);
        }
      }
    }
    if (catalog.get(selection.catalogCode)?.join(" ") !== selection.markings.join(" ")) continue;
    const sameClock = (shift: EscalaInput["shifts"][number]) => {
      const value = markingsFromShift(shift);
      return value.ok && markingKey(value.markings) === marks;
    };
    const local = [...shifts.values()].find(sameClock);
    const shiftId = local?.id ?? `${fromValidator ? "validator" : "catalog"}-${selection.catalogCode}`;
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
export async function precedingSchedules(db: Prisma.TransactionClient, actor: EscalaActor, target: EscalaInput, forCreation = false) {
  const visibleMonth = scheduledMonth(target);
  if (!visibleMonth) return;
  const month = precedingMonth(visibleMonth);
  if (month < "2000-01") return;
  if (target.periodMode === "PAYROLL_21_20" && month === "2000-01") return;
  const { startDate, endDate } = planningPeriodForMonth(month, target.periodMode);
  const rows = await db.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: { lte: startDate }, endDate: { gte: endDate } },
    select: { id: true, revision: true, status: true,
      revisions: { where: { tenantId: actor.tenantId, status: "PUBLISHED" }, orderBy: { revision: "desc" }, take: 1,
        select: { revision: true, input: true, approvedPolicyVersionId: true, createdAt: true } } },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  let configurationDraft: MonthlySource | undefined, patternDraft: MonthlySource | undefined;
  type RatedSource = { source: MonthlySource; createdAt: number };
  let configurationPublished: RatedSource | undefined, patternPublished: RatedSource | undefined;
  function consider(workspaceId: string, revision: number, isPublished: boolean,
    version: { input: unknown; approvedPolicyVersionId: string | null; createdAt?: Date }) {
    const parsed = escalaInputSchema.safeParse(version.input);
    if (!parsed.success || parsed.data.branchCode !== target.branchCode || !precedesMonthlyPeriod(parsed.data, target)) return;
    const source = { input: parsed.data, approvedPolicyVersionId: version.approvedPolicyVersionId, workspaceId, revision };
    const dateScope = new Set(operationalDates(source.input));
    const usablePattern = !source.input.needsRegeneration && source.input.assignments.some(day =>
      dateScope.has(day.date) && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY"));
    if (!isPublished) {
      configurationDraft ??= source;
      if (usablePattern) patternDraft ??= source;
      return;
    }
    const rated = { source, createdAt: version.createdAt?.getTime() ?? 0 };
    if (!configurationPublished || rated.createdAt > configurationPublished.createdAt) configurationPublished = rated;
    if (usablePattern && (!patternPublished || rated.createdAt > patternPublished.createdAt)) patternPublished = rated;
  }
  for (const row of rows) {
    if (row.status !== "DRAFT" && row.status !== "PUBLISHED") continue;
    const published = row.revisions?.[0];
    if (published) consider(row.id, published.revision, true, published);
    if (row.status === "PUBLISHED" && published?.revision === row.revision) continue;
    if (row.status === "DRAFT" && configurationDraft && patternDraft) continue;
    const version = await db.escalaRevision.findUnique({
      where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: row.revision } },
      select: { input: true, approvedPolicyVersionId: true, createdAt: true },
    });
    if (version) consider(row.id, row.revision, row.status === "PUBLISHED", version);
  }
  const configuration = configurationDraft ?? configurationPublished?.source ?? (forCreation ? await firstPayrollConfiguration(db, actor, target) : undefined);
  // Draft settings can initialize a new configuration. Operational clocks and
  // solver hints prefer the last official revision, even after a draft reopens.
  return { configuration, clockSource: configurationPublished?.source ?? configuration,
    pattern: (patternPublished?.source ?? patternDraft)?.input, publishedPattern: patternPublished?.source };
}

/** Read only the public calendar metadata from the exact authorized revisions. */
export async function readPayrollCalendars(db: Prisma.TransactionClient, tenantId: string, rows: readonly {
  id: string; revision: number; startDate: string; endDate: string;
}[]) {
  const periodMode = "PAYROLL_21_20" as const;
  const candidates = rows.filter(row => isPayrollPeriod({ ...row, periodMode }));
  if (!candidates.length) return new Map<string, { periodMode: typeof periodMode; planningWeekStartsOn?: "SUNDAY" }>();
  const identity = candidates.map(row => Prisma.sql`(${row.id}::text, ${row.revision}::integer)`);
  const selected = await db.$queryRaw<{ id: string; startsOn: string | null }[]>`
    SELECT r."workspaceId" AS id, r.input->>'planningWeekStartsOn' AS "startsOn"
    FROM "EscalaRevision" r
    WHERE r."tenantId" = ${tenantId} AND r.input->>'periodMode' = ${periodMode}
      AND (r."workspaceId", r.revision) IN (${Prisma.join(identity)})
  `;
  return new Map(selected.map(row => [row.id, { periodMode,
    ...(row.startsOn === "SUNDAY" ? { planningWeekStartsOn: "SUNDAY" as const } : {}) }]));
}

export async function findMonthlyApproval(db: Prisma.TransactionClient, actor: EscalaActor, input: EscalaInput, preferred?: string) {
  const row = await db.escalaBranchPolicyVersion.findFirst({
    where: { tenantId: actor.tenantId, branchCode: input.branchCode, startDate: input.startDate, endDate: input.endDate,
      visibleMonth: input.visibleMonth ?? null, ...payrollApprovalFilter(input), ...(preferred ? { id: preferred } : {}) },
    orderBy: [{ revokedAt: { sort: "asc", nulls: "first" } }, { version: "desc" }], select: { id: true, revokedAt: true },
  });
  if (preferred && (!row || row.id !== preferred))
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "A configuração selecionada não pertence a esta filial e período.");
  if (row?.revokedAt && (preferred || !actor.admin))
    throw new EscalaError(409, "ESCALA_CONFIG_REVOKED", "A configuração deste período foi revogada. Consulte o administrador.");
  return row && !row.revokedAt ? row : null;
}

function payrollApprovalFilter(input: EscalaInput): Prisma.EscalaBranchPolicyVersionWhereInput {
  return input.periodMode ? { snapshot: { path: ["configuration", "periodMode"], equals: input.periodMode } } : {};
}

export async function inheritMonthlyDraft(db: Prisma.TransactionClient, actor: EscalaActor, target: EscalaInput,
  previous: Awaited<ReturnType<typeof precedingSchedules>>, approval: MonthlyApproval | undefined,
  context: EscalaPermissionContext, scopedMonth: boolean, branchDefaults: boolean) {
  let input = previous?.clockSource
    ? await inheritMonthlyCatalogClocks(db, actor, target, previous.clockSource.input, approval) : target;
  if (branchDefaults) input = withBranchPlanningDefaults(input);

  let monthlyInheritance: EscalaMonthlyInheritance | undefined;
  const published = scopedMonth ? previous?.publishedPattern?.input : undefined;
  const sourceMonth = published && scheduledMonth(published);
  if (published && sourceMonth) {
    const canAssign = decideEscalaPermission(context, "shift.manage").allowed;
    const canAdjustRest = decideEscalaPermission(context, "employee.manage").allowed;
    const approved = new Map(approval?.seed.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
    const scheduled = new Map(input.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
    const inherited = inheritObservedMonthlySetup(applyLocalHolidayCalendar(input), published, (person, shift) => {
      if (!canAssign) return false;
      if (!approval && actor.admin) return true;
      const geometry = stableEscalaJson(shift.segments);
      if (approval) return [...approvedShiftIdsForEmployee(approval, person)].some(id => approved.get(id) === geometry);
      return person.shiftIds.some(id => scheduled.get(id) === geometry);
    }, canAdjustRest);
    input = inherited.input;
    const evidence = inherited.inherited;
    if (evidence.clocks || evidence.fixedRest || evidence.restPreferences) monthlyInheritance = { sourceMonth, ...evidence };
  }
  const pattern = published ?? previous?.pattern;
  if (pattern && pattern.policy.planningProfile === input.policy.planningProfile)
    input = inheritMonthlyPattern(applyLocalHolidayCalendar(input), pattern);
  return { input: applyFixedWeekendProfile(input), monthlyInheritance };
}

export async function authorizeMonthlyConfiguration(db: Prisma.TransactionClient, actor: EscalaActor,
  target: EscalaInput, source: MonthlySource) {
  if (!source.approvedPolicyVersionId) return;
  let parent: Awaited<ReturnType<typeof loadEscalaApproval>>;
  try { parent = await loadEscalaApproval(actor, source.approvedPolicyVersionId, db, source.input); }
  catch (error) { if (error instanceof EscalaError && (error.status === 403 || error.status === 409)) return; throw error; }
  // A configuration explicitly registered for the target period takes precedence,
  // even when all versions were revoked. The fallback must not bypass that choice.
  const period = { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: target.startDate, endDate: target.endDate };
  const exact = await db.escalaBranchPolicyVersion.findFirst({
    where: { ...period, ...payrollApprovalFilter(target) },
    select: { id: true },
  });
  if (exact) return;
  const last = target.periodMode ? await db.escalaBranchPolicyVersion.findFirst({
    where: period, orderBy: { version: "desc" }, select: { version: true },
  }) : null;
  if (last && last.version >= 2_147_483_647) return;
  const inherited = carryMonthlyConfiguration(target, source.input);
  const candidate = buildEscalaApprovedPolicy({
    input: {
      ...inherited, shifts: parent.snapshot.seed.shifts,
      employees: parent.snapshot.seed.employees.map(person => ({
        ...person, historyKnown: false, history: [], manualShiftOverrides: undefined,
        manualShiftBaseIds: undefined, manualShiftByDate: undefined,
      })),
    },
    version: (last?.version ?? 0) + 1, carriedApproval: true, selectedSeedAssignments: [],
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
