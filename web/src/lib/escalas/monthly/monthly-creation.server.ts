import { applySaturdayClocks, revertSaturdayClocks } from "../rest/saturday-clock";
import { all, and, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { jsonPathEquals, textArray } from "@/lib/db-sql";
import type { EscalaActor } from "../access/access";
import type { EscalaClockOrigin, EscalaMonthlyInheritance, EscalaNotInheritedClock } from "../access/access-contracts";
import { approvedShiftIdsForEmployee, buildEscalaApprovedPolicy, createInputFromEscalaApprovedPolicy } from "../policy/approved-policy";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays, dateRange, operationalDates, visibleDates } from "../dates";
import { EscalaError } from "../errors";
import { assertExtendedEscalaSnapshotWritable } from "../revisions/extended-snapshot-writes";
import { inheritSundayExceptions } from "../rest/sunday-exception-inheritance";
import { inheritStandingHolidayRest } from "../holidays/holiday-rest-standing";
import { withRequiredMonthlyBoundaryRest } from "./monthly-boundary-rest";
import { carryMonthlyConfiguration, precedesMonthlyPeriod, precedingMonth, scheduledMonth } from "./monthly-creation";
import { inheritObservedMonthlySetup } from "./monthly-observed-inheritance";
import { inheritMonthlyPattern } from "./monthly-pattern";
import { adoptPreviousClocks, baseClockServes, carryClockChoice } from "./monthly-previous-clocks";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { decideEscalaPermission, type EscalaPermissionContext } from "../access/permissions";
import { isPayrollPeriod, planningPeriodForMonth } from "../calendar/planning-calendar";
import { reducedClockMinutes } from "../hours/reduced-clock";
import { escalaInputSchema } from "../schema";
import { applyFixedWeekendProfile, usesFixedWeekendProfile } from "../rest/rest-configuration";
import { isValidatorIntegrationCode, markingKey, markingsFromShift, turnoClockWorkMinutes } from "../shift-catalog/domain";
import { catalogShiftId, manualCatalogShift, manualShiftAt, resolveManualShiftWindow } from "../shift-catalog/manual-override";
import { readShiftCodeRenumbering } from "../shift-catalog/code-renumbering";
import { canAssignCatalogShift } from "../shift-catalog/reference-choices";
import { outboundTrainingDates } from "../training/training-coverage";
import type { EscalaInput } from "../types";
import { workforceClock } from "../workforce/workforce-clock";

type MonthlySource = { input: EscalaInput; approvedPolicyVersionId: string | null; workspaceId: string; revision: number };
type MonthlyPatternSource = MonthlySource & { status: EscalaMonthlyInheritance["sourceStatus"] };
type MonthlyApproval = Awaited<ReturnType<typeof loadEscalaApproval>>["snapshot"];

/** The first payroll cycle can reuse recurring settings, without adopting civil dates or approval. */
async function firstPayrollConfiguration(executor: DatabaseExecutor, actor: EscalaActor, target: EscalaInput): Promise<MonthlySource | undefined> {
  if (!isPayrollPeriod(target)) return;
  const nearby = await executor.orm.public.EscalaWorkspace.where(row =>
    and(
      row.tenantId.eq(actor.tenantId),
      row.branchCode.eq(target.branchCode),
      row.startDate.lt(target.startDate),
      row.endDate.gte(addDays(target.startDate, -42)),
      row.status.in(["DRAFT", "PUBLISHED"]),
    ),
  )
    .select("id", "revision")
    .orderBy([row => row.startDate.desc(), row => row.updatedAt.desc(), row => row.id.asc()])
    .all();
  for (const row of nearby) {
    const version = await executor.orm.public.EscalaRevision.select("input", "approvedPolicyVersionId").first({
      tenantId: actor.tenantId,
      workspaceId: row.id,
      revision: row.revision,
    });
    const parsed = escalaInputSchema.safeParse(version?.input);
    if (!parsed.success || parsed.data.branchCode !== target.branchCode || parsed.data.periodMode || !scheduledMonth(parsed.data)) continue;
    if (version?.approvedPolicyVersionId) {
      try {
        await loadEscalaApproval(actor, version.approvedPolicyVersionId, executor, parsed.data);
      } catch (error) {
        if (error instanceof EscalaError && [403, 409].includes(error.status)) continue;
        throw error;
      }
    }
    return { input: parsed.data, workspaceId: row.id, revision: row.revision, approvedPolicyVersionId: null };
  }
}

/** Carry confirmed clocks, not attendance, into a newly created compatible period. */
export async function inheritMonthlyCatalogClocks(
  tx: Transaction,
  actor: EscalaActor,
  target: EscalaInput,
  source: EscalaInput,
  approval?: MonthlyApproval,
  publishedSource = false,
  notInherited?: EscalaNotInheritedClock[],
  clockOrigin?: EscalaClockOrigin,
): Promise<EscalaInput> {
  if ((!actor.admin && !approval && !publishedSource) || target.branchCode !== source.branchCode || !precedesMonthlyPeriod(source, target)) return target;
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
  const publishedDays = new Set(publishedSource ? operationalDates(source) : []);
  const workByEmployee = new Map<string, EscalaInput["assignments"]>();
  if (publishedDays.size)
    for (const day of source.assignments) {
      if (day.kind !== "WORK" || !publishedDays.has(day.date)) continue;
      const entries = workByEmployee.get(day.employeeId) ?? [];
      entries.push(day);
      workByEmployee.set(day.employeeId, entries);
    }
  const planned = new Map<string, EscalaInput["employees"][number]>();
  const commitments = new Map<string, EscalaInput["assignments"]>();
  for (const day of target.assignments) {
    const days = commitments.get(day.employeeId) ?? [];
    days.push(day);
    commitments.set(day.employeeId, days);
  }
  const catalog = new Map<number, readonly string[] | null>();
  const training = outboundTrainingDates(source);
  let currentCode: Awaited<ReturnType<typeof readShiftCodeRenumbering>> | undefined;
  let lockedGlobalCatalog = false,
    lockedValidator = false;
  for (const [registration, person] of people(target)) {
    const old = previous.get(registration);
    // A missing, ambiguous, renewed or ended employment link is not the same continuing choice.
    if (
      !person ||
      !old ||
      !canAssignCatalogShift(person) ||
      !canAssignCatalogShift(old) ||
      old.activeFrom !== person.activeFrom ||
      (old.activeUntil && old.activeUntil < begin) ||
      (person.activeUntil && person.activeUntil < begin)
    )
      continue;
    const from = person.activeFrom > begin ? person.activeFrom : begin;
    if (from > target.endDate || manualShiftAt(person, from)) continue;
    // "BASE" keeps the Base Global clock whenever it completes the week; "PREVIOUS" was asked for explicitly.
    if (clockOrigin === "BASE" && baseClockServes(target, person, shifts)) continue;
    const asked = clockOrigin === "PREVIOUS";
    // One person's clock that cannot be carried over never aborts the month: it is listed for a manual choice.
    const leave = (reason: EscalaNotInheritedClock["reason"]) => {
      notInherited?.push({ registration, name: person.name, reason });
    };
    const oldChoices = old.manualShiftOverrides ?? [];
    const lastTraining = training.get(old.id);
    const exact = oldChoices.find(choice => choice.effectiveFrom <= previousEnd && choice.effectiveUntil >= previousEnd);
    const continuedThroughTraining =
      lastTraining?.has(previousEnd) &&
      [...oldChoices]
        .reverse()
        .find(
          choice =>
            choice.continues &&
            choice.effectiveUntil < previousEnd &&
            dateRange(addDays(choice.effectiveUntil, 1), previousEnd).every(date => lastTraining.has(date)),
        );
    const saved = exact?.continues ? exact : continuedThroughTraining || (asked || (publishedSource && !lastTraining?.has(previousEnd)) ? exact : undefined);
    if (!saved || saved.catalogCode === null) continue;
    currentCode ??= await readShiftCodeRenumbering(tx);
    // A code renumbered by an administrator, with the same clock, is still the same choice.
    const selection = { ...saved, catalogCode: currentCode(saved.catalogCode, saved.markings) };
    if (!selection.continues && !asked) {
      // Older published workbooks did not store a continuation choice. Adopt
      // the observed closing clock as a new reference, never extend the old snapshot.
      const worked = (workByEmployee.get(old.id) ?? []).filter(
        day =>
          day.date >= selection.effectiveFrom &&
          day.date <= selection.effectiveUntil &&
          !source.policy.holidayDates.includes(day.date) &&
          !lastTraining?.has(day.date),
      );
      if (
        stableEscalaJson(old.sourceSchedule) !== stableEscalaJson(person.sourceSchedule) ||
        new Set(worked.map(day => day.date)).size < 2 ||
        worked.some(day => day.shiftId !== selection.shiftId) ||
        stableEscalaJson(previousShifts.get(selection.shiftId)?.segments) !== stableEscalaJson(manualCatalogShift(selection).segments)
      ) {
        leave("NOT_CONFIRMED");
        continue;
      }
    }
    const fromValidator = isValidatorIntegrationCode(selection.catalogCode);
    const newDefault = workforceClock(person, shifts);
    const previousDefault = workforceClock(old, previousShifts);
    // An explicit new workforce/configuration clock takes precedence over a recurring choice.
    if (!asked && newDefault && stableEscalaJson(newDefault.segments) !== stableEscalaJson(previousDefault?.segments)) continue;
    const validatorGeometry = fromValidator ? stableEscalaJson(manualCatalogShift(selection).segments) : undefined;
    if (fromValidator) {
      // This is a recurring choice from the saved predecessor, never a new client selection.
      const origin = person.sourceSchedule,
        lastOrigin = old.sourceSchedule;
      const originChanged = origin?.code !== lastOrigin?.code || origin?.weekday !== lastOrigin?.weekday || origin?.saturday !== lastOrigin?.saturday;
      if (originChanged && origin && newDefault) {
        const marks = markingsFromShift(newDefault);
        if (marks.ok) {
          const [a, b, c, d] = marks.markings;
          const weekday = origin.weekday.replace(/\s/g, "");
          if (weekday === `${a}-${b}/${c}-${d}` || (c === "00:00" && d === "00:00" && weekday === `${a}-${b}`)) continue;
        }
      }
      const [first, second] = turnoClockWorkMinutes(selection.markings),
        duration = first + second;
      if (
        originChanged ||
        stableEscalaJson(previousShifts.get(selection.shiftId)?.segments) !== validatorGeometry ||
        reducedClockMinutes(person, shifts) !== duration ||
        reducedClockMinutes(old, previousShifts) !== duration
      ) {
        leave("VALIDATOR_CONTINUITY");
        continue;
      }
    }
    const marks = markingKey(selection.markings);
    if (!catalog.has(selection.catalogCode)) {
      if (fromValidator) {
        if (!lockedValidator) {
          const { lockValidatorShiftRegistry } = await import("../shift-catalog/validator-swap");
          await lockValidatorShiftRegistry(tx);
          lockedValidator = true;
        }
        const { getValidatorTurnoClock } = await import("../shift-catalog/validator-registered-clocks");
        catalog.set(selection.catalogCode, (await getValidatorTurnoClock(selection.catalogCode, tx))?.markings ?? null);
      } else {
        const { getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } = await import("../shift-catalog/catalog");
        if (!lockedGlobalCatalog) {
          await lockGlobalTurnoCatalog(tx);
          lockedGlobalCatalog = true;
        }
        try {
          catalog.set(selection.catalogCode, (await getActiveTurnoCatalogEntry(actor, selection.catalogCode, tx)).markings);
        } catch (error) {
          if (!(error instanceof EscalaError) || ![404, 409, 422].includes(error.status)) throw error;
          catalog.set(selection.catalogCode, null);
        }
      }
    }
    if (catalog.get(selection.catalogCode)?.join(" ") !== selection.markings.join(" ")) {
      leave(fromValidator ? "VALIDATOR_CHANGED" : "CATALOG_CHANGED");
      continue;
    }
    const sameClock = (shift: EscalaInput["shifts"][number]) => {
      if (validatorGeometry) return stableEscalaJson(shift.segments) === validatorGeometry;
      const value = markingsFromShift(shift);
      return value.ok && markingKey(value.markings) === marks;
    };
    const local = [...shifts.values()].find(sameClock);
    if (
      !selection.continues &&
      !actor.admin &&
      approval &&
      !approval.seed.shifts.some(shift => approvedShiftIdsForEmployee(approval, person).has(shift.id) && sameClock(shift))
    ) {
      leave("NOT_APPROVED");
      continue;
    }
    const shiftId = local?.id ?? catalogShiftId(fromValidator ? "validator" : "catalog", selection.catalogCode, selection.markings, [...shifts.values()]);
    if (!local && shifts.has(shiftId)) {
      leave("LOCAL_ID_CONFLICT");
      continue;
    }
    const window = resolveManualShiftWindow(target, person, from);
    const carried = carryClockChoice(target, person, { ...selection, shiftId, continues: undefined, ...window }, shifts, commitments.get(person.id) ?? []);
    if ("reason" in carried) {
      leave(carried.reason);
      continue;
    }
    for (const shift of carried.shifts) shifts.set(shift.id, shift);
    planned.set(person.id, carried.person);
  }
  return planned.size ? { ...target, employees: target.employees.map(person => planned.get(person.id) ?? person), shifts: [...shifts.values()] } : target;
}

/** Configuration and operational evidence can come from different revisions of the same branch/month. */
export async function precedingSchedules(executor: DatabaseExecutor, actor: EscalaActor, target: EscalaInput, forCreation = false) {
  const visibleMonth = scheduledMonth(target);
  if (!visibleMonth) return;
  const month = precedingMonth(visibleMonth);
  if (month < "2000-01") return;
  if (target.periodMode === "PAYROLL_21_20" && month === "2000-01") return;
  const { startDate, endDate } = planningPeriodForMonth(month, target.periodMode);
  const rows = await executor.orm.public.EscalaWorkspace.where(row =>
    and(row.tenantId.eq(actor.tenantId), row.branchCode.eq(target.branchCode), row.startDate.lte(startDate), row.endDate.gte(endDate)),
  )
    .select("id", "revision", "status")
    .include("revisions", versions =>
      versions
        .where({ tenantId: actor.tenantId, status: "PUBLISHED" })
        .orderBy(version => version.revision.desc())
        .limit(1)
        .select("revision", "input", "approvedPolicyVersionId", "createdAt"),
    )
    .orderBy([row => row.updatedAt.desc(), row => row.id.asc()])
    .all();
  let configurationDraft: MonthlySource | undefined, patternDraft: MonthlySource | undefined;
  type RatedSource = { source: MonthlySource; createdAt: number };
  let configurationPublished: RatedSource | undefined, patternPublished: RatedSource | undefined;
  function consider(
    workspaceId: string,
    revision: number,
    isPublished: boolean,
    version: { input: unknown; approvedPolicyVersionId: string | null; createdAt?: Date },
  ) {
    const parsed = escalaInputSchema.safeParse(version.input);
    if (!parsed.success || parsed.data.branchCode !== target.branchCode || !precedesMonthlyPeriod(parsed.data, target)) return;
    const source = { input: revertSaturdayClocks(parsed.data), approvedPolicyVersionId: version.approvedPolicyVersionId, workspaceId, revision };
    const dateScope = new Set(operationalDates(source.input));
    const usablePattern =
      !source.input.needsRegeneration &&
      source.input.assignments.some(day => dateScope.has(day.date) && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY"));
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
    const published = row.revisions[0];
    if (published) consider(row.id, published.revision, true, published);
    if (row.status === "PUBLISHED" && published?.revision === row.revision) continue;
    if (row.status === "DRAFT" && configurationDraft && patternDraft) continue;
    const version = await executor.orm.public.EscalaRevision.select("input", "approvedPolicyVersionId", "createdAt").first({
      tenantId: actor.tenantId,
      workspaceId: row.id,
      revision: row.revision,
    });
    if (version) consider(row.id, row.revision, row.status === "PUBLISHED", version);
  }
  const configuration =
    configurationDraft ?? configurationPublished?.source ?? (forCreation ? await firstPayrollConfiguration(executor, actor, target) : undefined);
  // Draft settings can initialize a new configuration. Operational clocks and
  // solver hints prefer the last official revision, even after a draft reopens.
  const patternSource: MonthlyPatternSource | undefined = patternPublished
    ? { ...patternPublished.source, status: "PUBLISHED" }
    : patternDraft && { ...patternDraft, status: "DRAFT" };
  return { configuration, clockSource: configurationPublished?.source ?? configuration, clockSourcePublished: Boolean(configurationPublished), patternSource };
}

/** Read only the public calendar metadata from the exact authorized revisions. */
export async function readPayrollCalendars(
  executor: DatabaseExecutor,
  tenantId: string,
  rows: readonly {
    id: string;
    revision: number;
    startDate: string;
    endDate: string;
  }[],
) {
  const periodMode = "PAYROLL_21_20" as const;
  const candidates = rows.filter(row => isPayrollPeriod({ ...row, periodMode }));
  const calendars = new Map<string, { periodMode: typeof periodMode; planningWeekStartsOn?: "SUNDAY" }>();
  const batchSize = 200;
  for (let index = 0; index < candidates.length; index += batchSize) {
    const batch = candidates.slice(index, index + batchSize);
    const ids = textArray(batch.map(row => row.id));
    const revisions = textArray(batch.map(row => String(row.revision)));
    const selected = await executor.query(
      executor.raw.sql`
        SELECT r."workspaceId" AS id, r.input->>'planningWeekStartsOn' AS "startsOn"
        FROM "EscalaRevision" r
        WHERE r."tenantId" = ${tenantId} AND r.input->>'periodMode' = ${periodMode}
          AND (r."workspaceId", r.revision) IN (
            SELECT pair.id, pair.revision::integer FROM unnest(${ids}::text[], ${revisions}::text[]) AS pair(id, revision)
          )
      `
        .returnsRow({ id: "pg/text@1", startsOn: "pg/text@1" })
        .build(),
    );
    for (const row of selected) calendars.set(row.id, { periodMode, ...(row.startsOn === "SUNDAY" ? { planningWeekStartsOn: "SUNDAY" as const } : {}) });
  }
  return calendars;
}

export async function findMonthlyApproval(executor: DatabaseExecutor, actor: EscalaActor, input: EscalaInput, preferred?: string) {
  const row = await executor.orm.public.EscalaBranchPolicyVersion.where({
    tenantId: actor.tenantId,
    branchCode: input.branchCode,
    startDate: input.startDate,
    endDate: input.endDate,
    visibleMonth: input.visibleMonth ?? null,
    ...(preferred ? { id: preferred } : {}),
  })
    .where((policy, { fns }) => payrollApprovalFilter(fns, policy.snapshot, input))
    .orderBy([policy => policy.revokedAt.asc({ nulls: "first" }), policy => policy.version.desc()])
    .select("id", "revokedAt")
    .first();
  if (preferred && (!row || row.id !== preferred))
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "A configuração selecionada não pertence a esta filial e período.");
  if (row?.revokedAt && (preferred || !actor.admin))
    throw new EscalaError(409, "ESCALA_CONFIG_REVOKED", "A configuração deste período foi revogada. Consulte o administrador.");
  return row && !row.revokedAt ? row : null;
}

function payrollApprovalFilter(fns: Parameters<typeof jsonPathEquals>[0], snapshot: unknown, input: EscalaInput) {
  return input.periodMode ? jsonPathEquals(fns, snapshot, ["configuration", "periodMode"], input.periodMode) : all();
}

/** Audit metadata keeps registrations and reasons only, never names. */
export function auditMonthlyInheritance({ notInherited, ...rest }: EscalaMonthlyInheritance) {
  return { ...rest, ...(notInherited?.length ? { notInherited: notInherited.map(({ registration, reason }) => ({ registration, reason })) } : {}) };
}

export async function inheritMonthlyDraft(
  tx: Transaction,
  actor: EscalaActor,
  target: EscalaInput,
  previous: Awaited<ReturnType<typeof precedingSchedules>>,
  approval: MonthlyApproval | undefined,
  context: EscalaPermissionContext,
  scopedMonth: boolean,
  clockOrigin?: EscalaClockOrigin,
) {
  const canAssign = decideEscalaPermission(context, "shift.manage").allowed;
  const notInherited: EscalaNotInheritedClock[] = [];
  let input =
    previous?.clockSource && canAssign
      ? await inheritMonthlyCatalogClocks(tx, actor, target, previous.clockSource.input, approval, previous.clockSourcePublished, notInherited, clockOrigin)
      : target;
  const approved = new Map(approval?.seed.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
  const scheduled = new Map(input.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
  const canUseClock = (person: EscalaInput["employees"][number], shift: EscalaInput["shifts"][number]) => {
    if (!canAssign) return false;
    if (!approval && actor.admin) return true;
    const geometry = stableEscalaJson(shift.segments);
    if (approval) return [...approvedShiftIdsForEmployee(approval, person)].some(id => approved.get(id) === geometry);
    return person.shiftIds.some(id => scheduled.get(id) === geometry);
  };
  if (clockOrigin === "PREVIOUS" && previous?.clockSource && canAssign)
    input = adoptPreviousClocks(input, previous.clockSource.input, clockOrigin, canUseClock, notInherited);

  let monthlyInheritance: EscalaMonthlyInheritance | undefined;
  let observedFixedRests: ReadonlyMap<string, readonly number[]> | undefined;
  const source = previous?.patternSource;
  const sourceMonth = scopedMonth && source && scheduledMonth(source.input);
  if (source && sourceMonth) {
    const originalOverrides = new Map(target.employees.map(person => [person.id, person.manualShiftOverrides]));
    const inheritedClocks = input.employees.filter(
      person => stableEscalaJson(person.manualShiftOverrides) !== stableEscalaJson(originalOverrides.get(person.id)),
    ).length;
    const canAdjustRest = decideEscalaPermission(context, "employee.manage").allowed;
    const calendar = applyLocalHolidayCalendar(input),
      current = new Map(calendar.shifts.map(shift => [shift.id, shift]));
    const inherited = inheritObservedMonthlySetup(
      calendar,
      source.input,
      (person, shift) => !(clockOrigin === "BASE" && baseClockServes(calendar, person, current)) && canUseClock(person, shift),
      canAdjustRest,
      source.status,
    );
    input = process.env.ESCALAS_EXTENDED_SNAPSHOT_WRITES !== "0" ? inheritSundayExceptions(inherited.input, source.input, source.status) : inherited.input;
    if (process.env.ESCALAS_HOLIDAY_REST_WRITES !== "0") input = inheritStandingHolidayRest(input, source.input, source.status);
    observedFixedRests = inherited.observedFixedRests;
    const evidence = { ...inherited.inherited, clocks: inherited.inherited.clocks + inheritedClocks };
    if (evidence.clocks || evidence.fixedRest || evidence.restPreferences || notInherited.length)
      monthlyInheritance = { sourceMonth, sourceStatus: source.status, ...evidence, ...(notInherited.length ? { notInherited } : {}) };
  }
  const pattern = source?.input;
  if (scopedMonth && source?.status === "PUBLISHED") input = withRequiredMonthlyBoundaryRest(input);
  if (pattern && usesFixedWeekendProfile(pattern) === usesFixedWeekendProfile(input))
    input = inheritMonthlyPattern(applyLocalHolidayCalendar(input), pattern, observedFixedRests);
  // Depois das outras heranças: quem ainda não completa a semana recupera o horário que já tinha escolhido à mão.
  if (clockOrigin === "BASE" && previous?.clockSource && canAssign)
    input = adoptPreviousClocks(input, previous.clockSource.input, clockOrigin, canUseClock, notInherited);
  return { input: applySaturdayClocks(applyFixedWeekendProfile(input)), monthlyInheritance };
}

export async function authorizeMonthlyConfiguration(tx: Transaction, actor: EscalaActor, target: EscalaInput, source: MonthlySource) {
  if (!source.approvedPolicyVersionId) return;
  let parent: Awaited<ReturnType<typeof loadEscalaApproval>>;
  try {
    parent = await loadEscalaApproval(actor, source.approvedPolicyVersionId, tx, source.input);
  } catch (error) {
    if (error instanceof EscalaError && (error.status === 403 || error.status === 409)) return;
    throw error;
  }
  // A configuration explicitly registered for the target period takes precedence,
  // even when all versions were revoked. The fallback must not bypass that choice.
  const period = { tenantId: actor.tenantId, branchCode: target.branchCode, startDate: target.startDate, endDate: target.endDate };
  const policies = tx.orm.public.EscalaBranchPolicyVersion;
  const exact = await policies
    .where(period)
    .where((policy, { fns }) => payrollApprovalFilter(fns, policy.snapshot, target))
    .select("id")
    .first();
  if (exact) return;
  const last = target.periodMode
    ? await policies
        .where(period)
        .orderBy(policy => policy.version.desc())
        .select("version")
        .first()
    : null;
  if (last && last.version >= 2_147_483_647) return;
  const inherited = carryMonthlyConfiguration(target, source.input);
  const candidate = buildEscalaApprovedPolicy({
    input: {
      ...inherited,
      shifts: parent.snapshot.seed.shifts,
      employees: parent.snapshot.seed.employees.map(person => ({
        ...person,
        historyKnown: false,
        history: [],
        manualShiftOverrides: undefined,
        manualShiftBaseIds: undefined,
        manualShiftByDate: undefined,
      })),
    },
    version: (last?.version ?? 0) + 1,
    carriedApproval: true,
    selectedSeedAssignments: [],
    regimeModelSelections: parent.snapshot.regimeModels.map(model => ({
      id: model.id,
      label: model.label,
      employeeId: model.sourceEmployeeId,
    })),
    provenance: {
      tenantId: actor.tenantId,
      approvedById: parent.row.approvedById,
      approvedAt: parent.row.approvedAt.toISOString(),
      origin: { workspaceId: source.workspaceId, revision: source.revision },
    },
  });
  if (!candidate.ok) return;
  const { snapshot, approvedAt, ...record } = candidate.value;
  const canonical = createInputFromEscalaApprovedPolicy(snapshot, record.snapshotHash);
  if (!canonical.ok) return;
  assertExtendedEscalaSnapshotWritable(snapshot.seed);
  const row = await policies.select("id").create({
    ...record,
    snapshot: JSON.parse(JSON.stringify(snapshot)),
    approvedAt: new Date(approvedAt),
  });
  return { id: row.id, input: canonical.value };
}
