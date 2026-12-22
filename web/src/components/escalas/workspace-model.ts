import { clientErrorMessage } from "@/lib/api/client-error-message";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift, EscalaValidation, WeeklyHours } from "@/lib/escalas/types";
import { CCT_FROM, CCT_UNTIL, effectiveWeeklyMinutes, isMixed42LongShift, legalWeeklyHours, SUPERMARKET_CCT, usesMixed42Week } from "@/lib/escalas/labor-rules";
import { planningWeeklyHours } from "@/lib/escalas/preparation";
import { withoutLocalClockChoices } from "@/lib/escalas/hours-reference";
import { stableEscalaJson } from "@/lib/escalas/operational-input-policy";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { clockSuggestionDisabled } from "@/lib/escalas/clock-suggestion";
import { monthBounds, planningWeekDates } from "@/lib/escalas/dates";
import { withoutOrphanMovementPriorities } from "@/lib/escalas/movement";
import { storeClosingMinutes } from "@/lib/escalas/store-hours";
import { reconcileImport, type ImportChoices } from "./import-reconciliation";
import { planningWeekStartsOn, planningWeeks } from "@/lib/escalas/planning-calendar";

export const WEEKDAYS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
/** 44h is no longer offered (Samuel, 2026-12-17); a record that already uses it keeps showing its value. */
const HOURS: WeeklyHours[] = [40, 42];
export function weeklyHoursOptions(current?: WeeklyHours): WeeklyHours[] {
  return current !== undefined && !HOURS.includes(current) ? [...HOURS, current] : HOURS;
}

export function addDate(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function datesBetween(start: string, end: string) {
  const dates: string[] = [];
  for (let date = start; date <= end && dates.length < 42; date = addDate(date, 1)) dates.push(date);
  return dates;
}

export function monthPeriod(month: string) {
  return monthBounds(month);
}

// Uma instância só: criar o formatador a cada chamada pesava em listas com milhares de datas.
const civilDateFormat = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC" });
export function displayDate(date: string) {
  return civilDateFormat.format(new Date(`${date}T12:00:00Z`));
}

export function clock(minutes: number) {
  return `${Math.floor(minutes / 60)
    .toString()
    .padStart(2, "0")}:${(minutes % 60).toString().padStart(2, "0")}`;
}

export function parseClock(value: string) {
  if (!/^\d{2}:\d{2}$/.test(value)) throw new Error("Use o formato HH:MM.");
  const [hours, minutes] = value.split(":").map(Number);
  if (minutes > 59 || hours > 48 || (hours === 48 && minutes !== 0)) throw new Error("Horário inválido.");
  return hours * 60 + minutes;
}

export function newInput(branchCode: string, branchName: string, month: string, hours: WeeklyHours): EscalaInput {
  const period = monthPeriod(month);
  const weeklyTargets = [
    ...new Set(
      planningWeeks({ ...period, planningWeekStartsOn: "SUNDAY" })
        .map(({ endDate }) => Math.min(hours, legalWeeklyHours(endDate))),
    ),
  ];
  return {
    schemaVersion: 1,
    planningWeekStartsOn: "SUNDAY",
    branchCode: canonicalBranchCode(branchCode),
    branchName: branchName.trim(),
    ...period,
    visibleMonth: month,
    defaultWeeklyHours: hours,
    ...(clockSuggestionDisabled({ defaultWeeklyHours: hours }) ? { generationMode: "REST_ONLY" as const } : {}),
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "",
      validFrom: period.startDate,
      validUntil: period.endDate,
      reviewed: false,
      reviewedBy: "",
      weeklyLimit: 44,
      dailyLimitMinutes: 528,
      compensationAuthorized: false,
      normativeProfile: "CUSTOM",
      transitionWeekAccepted: false,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      allowShortMealSimulation: false,
      limitContinuousWorkBlocks: true,
      maxConsecutiveWorkDays: 5,
      calendarMode: "LOCAL",
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
    },
    shifts: weeklyTargets.map((target, index) => {
      const daily = (target * 60) / 5;
      return {
        id: index === 0 ? "turno-inicial" : `turno-inicial-${target}h`,
        name: `Diurno ${clock(daily)}`,
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 780 + daily - 240, kind: "WORK" },
        ],
      };
    }),
    employees: [],
    demands: [],
    assignments: [],
  };
}

export function newEmployee(hours: WeeklyHours, shiftId?: string | string[]): EscalaEmployee {
  return {
    id: crypto.randomUUID(),
    registration: "",
    name: "",
    sector: "",
    role: "",
    weeklyHours: hours,
    weeklyHoursMode: "INDIVIDUAL",
    shiftIds: Array.isArray(shiftId) ? [...new Set(shiftId)] : shiftId ? [shiftId] : [],
    activeFrom: "",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    sundayRestRule: "PROTECTIVE",
    preferredOffDays: [],
    historyKnown: false,
    history: [],
  };
}

/** Resolve legacy branch references before changing the selected branch target. */
export function changeBranchWeeklyHours(input: EscalaInput, hours: WeeklyHours): EscalaInput {
  if (input.defaultWeeklyHours === hours) return input;
  // 42h keeps rest suggestions only. Leaving 42h restores the default mode, which suggests clocks again.
  const { generationMode, ...rest } = input;
  const mode = clockSuggestionDisabled({ defaultWeeklyHours: hours }) ? "REST_ONLY" as const
    : clockSuggestionDisabled(input) ? undefined : generationMode;
  return { ...rest, ...(mode ? { generationMode: mode } : {}), defaultWeeklyHours: hours, needsRegeneration: true,
    employees: input.employees.map((person) => ({ ...person, ...planningWeeklyHours(person, input.defaultWeeklyHours, hours) })),
    demands: input.demands.filter((demand) => !demand.estimated),
  };
}

/** Changing the calculation scope preserves every day and reference until regeneration. */
export function changeGenerationMode(input: EscalaInput, generationMode: NonNullable<EscalaInput["generationMode"]>): EscalaInput {
  if ((input.generationMode ?? "DAYS_AND_HOURS") === generationMode) return input;
  return { ...input, generationMode,
    needsRegeneration: input.needsRegeneration || input.assignments.length > 0 || generationMode === "HOURS_ONLY",
    demands: input.demands.filter(demand => demand.estimated !== true),
  };
}

/** Keep the visible roster for comparison; only a real closing-time change invalidates it. */
export function changeStoreClosingMinutes(input: EscalaInput, closingMinutes: number | undefined): EscalaInput {
  if (closingMinutes !== undefined && (!Number.isInteger(closingMinutes) || closingMinutes < 1 || closingMinutes > 1440)) {
    throw new Error("Informe um horário de fechamento válido.");
  }
  if (input.storeClosingMinutes === closingMinutes) return input;
  const updated = { ...input, storeClosingMinutes: closingMinutes };
  if (storeClosingMinutes(input) === storeClosingMinutes(updated)) return updated;
  return {
    ...updated,
    needsRegeneration: input.needsRegeneration || input.assignments.length > 0,
    demands: input.demands.filter(demand => demand.estimated !== true),
  };
}

/** Only changes the proposal preference; imported clocks and locked assignments remain untouched. */
export function changeContinuousWorkLimit(input: EscalaInput, enabled: boolean): EscalaInput {
  if ((input.policy.limitContinuousWorkBlocks === true) === enabled) return input;
  return { ...input, policy: { ...input.policy, limitContinuousWorkBlocks: enabled } };
}

export function mixed42EligibleSectors(input: EscalaInput): string[] {
  if (input.defaultWeeklyHours !== 42) return [];
  const weeks = planningWeekDates(input);
  const scope = { ...input, simulation: true, mixed42Sectors: [...new Set(input.employees.map((person) => person.sector).filter(Boolean))] };
  const eligible = input.employees.filter((person) => {
    const reference = { ...person, ...planningWeeklyHours(person, 42, 42) };
    return weeks.some((week) => (!person.activeUntil || person.activeUntil >= week[0])
      && (!person.activeFrom || person.activeFrom <= week[week.length - 1]) && usesMixed42Week(scope, reference, week[0]));
  });
  return [...new Set(eligible.map((person) => person.sector))].sort((a, b) => a.localeCompare(b, "pt-BR"));
}

function mixed42Key(input: EscalaInput) {
  return JSON.stringify([...new Set(input.mixed42Sectors ?? [])].sort());
}

export function changeMixed42Sectors(input: EscalaInput, selected: string[]): EscalaInput {
  const mixed42Sectors = mixed42EligibleSectors(input).filter((sector) => selected.includes(sector));
  if (mixed42Key(input) === mixed42Key({ ...input, mixed42Sectors })) return input;
  return { ...input, mixed42Sectors: mixed42Sectors.length ? mixed42Sectors : undefined,
    ...(mixed42Sectors.length ? { simulation: true } : {}),
    needsRegeneration: input.needsRegeneration || input.assignments.length > 0,
    demands: input.demands.filter((demand) => !demand.estimated),
  };
}

/** Keeps the settings tied to sectors consistent after a team edit: mixed 42h sectors and movement priorities of sectors that no longer exist. */
export function pruneMixed42Sectors(input: EscalaInput): EscalaInput {
  const pruned = input.mixed42Sectors?.length ? changeMixed42Sectors(input, input.mixed42Sectors) : input;
  const movementPriorities = withoutOrphanMovementPriorities(pruned);
  return movementPriorities === pruned.movementPriorities ? pruned : { ...pruned, movementPriorities };
}

/** Changes that make a previously generated scenario obsolete. Manual day edits remain intentional. */
function absenceDays(input: EscalaInput): string {
  return JSON.stringify(input.assignments.filter((item) => item.kind === "ABSENCE").map((item) => JSON.stringify([item.employeeId, item.date])).sort());
}

function coverageBandsChanged(previous: EscalaInput["demands"], next: EscalaInput["demands"]) {
  return previous.length !== next.length || previous.some((before, index) => {
    const after = next[index];
    return before.id !== after.id || before.date !== after.date || before.sector !== after.sector
      || before.role !== after.role || before.start !== after.start || before.end !== after.end || before.minimum !== after.minimum;
  });
}

function confirmedCoverageChanged(previous: EscalaInput, next: EscalaInput) {
  return previous.demands !== next.demands
    && coverageBandsChanged(previous.demands.filter(demand => demand.estimated !== true), next.demands.filter(demand => demand.estimated !== true));
}

export function scenarioDefinitionChanged(previous: EscalaInput, next: EscalaInput): boolean {
  if (planningWeekStartsOn(previous) !== planningWeekStartsOn(next)) return true;
  if (mixed42Key(previous) !== mixed42Key(next) || absenceDays(previous) !== absenceDays(next)) return true;
  if (storeClosingMinutes(previous) !== storeClosingMinutes(next)) return true;
  if (previous.defaultWeeklyHours !== next.defaultWeeklyHours || previous.startDate !== next.startDate || previous.endDate !== next.endDate) return true;
  if ((previous.generationMode ?? "DAYS_AND_HOURS") !== (next.generationMode ?? "DAYS_AND_HOURS")) return true;
  if (confirmedCoverageChanged(previous, next)) return true;
  // A single person's manual clock is a local adjustment: it never makes the generated scenario obsolete.
  // Key and list order are presentation: reapplying an unchanged form or moving a person in the list changes nothing.
  const byId = (items: readonly { id?: unknown }[]) => [...items].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const before = withoutLocalClockChoices(previous), after = withoutLocalClockChoices(next);
  return (["employees", "shifts"] as const).some(key => previous[key] !== next[key] && stableEscalaJson(byId(before[key])) !== stableEscalaJson(byId(after[key])))
    || (["policy", "movementPriorities"] as const).some(key => previous[key] !== next[key] && stableEscalaJson(previous[key]) !== stableEscalaJson(next[key]));
}

export function hasOutdatedResults(input: EscalaInput, validation: EscalaValidation | null): boolean {
  if (input.needsRegeneration || input.policy.maxConsecutiveWorkDays > 5) return true;
  // Workbook-imported grades are the source of truth: reduced clocks (8h/40h, 5h50) must not read as a stale proposal.
  if (input.scheduleWorkbookDates?.length) return false;
  if (!validation?.issues.some((issue) => ['WEEKLY_MINUTES', 'WEEKLY_LIMIT'].includes(issue.code))) return false;
  const shifts = new Map(input.shifts.map((shift) => [shift.id, shift]));
  return input.employees.some((person) => person.scheduleMode !== "MISSING" && person.scheduleMode !== "UNTIMED"
    && input.assignments.some((assignment) => {
      if (assignment.employeeId !== person.id || assignment.kind !== "WORK") return false;
      const shift = shifts.get(assignment.shiftId ?? "");
      if (!shift) return false;
      const minutes = shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
      if (usesMixed42Week(input, person, assignment.date)) return minutes !== 480 && !isMixed42LongShift(shift);
      return minutes !== effectiveWeeklyMinutes(person, assignment.date, input) / 5;
    }));
}

export function coverageDefinitionChanged(previous: EscalaInput, next: EscalaInput): boolean {
  if (planningWeekStartsOn(previous) !== planningWeekStartsOn(next)) return true;
  if (mixed42Key(previous) !== mixed42Key(next) || absenceDays(previous) !== absenceDays(next)) return true;
  if (storeClosingMinutes(previous) !== storeClosingMinutes(next)) return true;
  if ((previous.policy.limitContinuousWorkBlocks === true) !== (next.policy.limitContinuousWorkBlocks === true)) return true;
  if ((previous.generationMode ?? "DAYS_AND_HOURS") !== (next.generationMode ?? "DAYS_AND_HOURS")) return true;
  if (previous.defaultWeeklyHours !== next.defaultWeeklyHours || previous.startDate !== next.startDate || previous.endDate !== next.endDate) return true;
  if (previous.employees !== next.employees || previous.shifts !== next.shifts) return true;
  // An explicit confirmation of unchanged bands must not clear the newly selected review.
  if (previous.policy.coverageReview !== "CONFIRMED" && next.policy.coverageReview === "CONFIRMED"
    && !coverageBandsChanged(previous.demands, next.demands)
    && previous.demands.every((demand, index) => demand.estimated === true || next.demands[index].estimated !== true)) return false;
  return confirmedCoverageChanged(previous, next);
}

export function selectNormativeProfile(
  input: EscalaInput,
  normativeProfile: NonNullable<EscalaInput["policy"]["normativeProfile"]>,
): EscalaInput {
  const previous = input.policy;
  return {
    ...input,
    policy: {
      ...previous,
      normativeProfile,
      reviewed: false,
      ...(previous.collectiveAgreement
        ? { collectiveAgreement: { ...previous.collectiveAgreement, reviewed: false } }
        : {}),
      ...(previous.operationalCertificate
        ? { operationalCertificate: { ...previous.operationalCertificate, reviewed: false } }
        : {}),
      ...(normativeProfile === SUPERMARKET_CCT
        ? {
            source: "PR003084/2026 — CCT Supermercados Umuarama, cl. 28/29/30/35/46",
            validFrom: CCT_FROM,
            validUntil: CCT_UNTIL,
            holidayRestAllowed: false,
            maxConsecutiveWorkDays: 5,
          }
        : {}),
    },
  };
}

export function replaceAssignment(assignments: EscalaAssignment[], next: EscalaAssignment) {
  return [...assignments.filter((item) => item.employeeId !== next.employeeId || item.date !== next.date), next];
}

export function mergeImport(input: EscalaInput, employees: EscalaEmployee[], shifts: EscalaShift[], choices?: ImportChoices): EscalaInput {
  return reconcileImport(input, employees, shifts, choices);
}

export function errorMessage(error: unknown) {
  return clientErrorMessage(error, "Não foi possível concluir. Tente novamente.");
}

export function isCurrentResponse(signal: AbortSignal, responseVersion: number, currentVersion: number) {
  return !signal.aborted && responseVersion === currentVersion;
}

export function responseMessage(body: unknown) {
  if (body && typeof body === "object") {
    const value = body as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof value.error === "string") return value.error;
    return value.error?.message ?? value.message ?? "Não foi possível concluir a operação.";
  }
  return "Resposta inválida do servidor.";
}
