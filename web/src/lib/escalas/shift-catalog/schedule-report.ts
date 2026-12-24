import { and, db, or } from "@/lib/db";
import { getEscala } from "../workspace/service";
import { requireEscalaCapability, type EscalaActor } from "../access/access";
import { EscalaError } from "../errors";
import { canonicalBranchCode } from "../branch/branch-code";
import { dayOfWeek } from "../dates";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { isAdministrativeEscalaSector } from "../roster/eligibility";
import type { EscalaEmployee, EscalaShift, EscalaWorkspace } from "../types";
import type { TurnoClockMarks } from "./contracts";
import { readShiftCodeHistory } from "./code-renumbering";
import { clockMinutes, markingKey, markingsFromShift, minutesClock } from "./domain";
import { readImportedClockMarks } from "./export-clock-integrity";
import { turnoExportCompetence, turnoExportPeriodInput, turnoExportToday } from "./export-period";
import { currentTurnoWorkforce } from "./export-workforce";
import { readLatestFpre113Confirmation } from "./payroll-reference-confirmation";
import { indexEmployeeReferenceShifts } from "./reference-choices";
import { registeredValidatorClocks } from "./validator-registered-clocks";

export type ScheduleReportSource = { workspaceId: string; revision: number };
type ScheduleReportDay = "Sábado" | "Domingo";
type ScheduleReportPerson = { branchCode: string; registration: string; name: string; role: string };
type ShiftChangeRow = ScheduleReportPerson & {
  code: string | null;
  clock: string;
  date: string;
  day?: ScheduleReportDay;
  previousCode?: string | null;
  previousClock?: string;
};
type NewShiftRow = { code: string | null; clock: string; minutes: number; branches: string[]; people: number; since: string };
type PendingRow = ScheduleReportPerson & { reason: string };
export type ScheduleReport = {
  month: string;
  sources: { branchCode: string; branchName: string; revision: number; published: boolean }[];
  newShifts: NewShiftRow[];
  changes: ShiftChangeRow[];
  pending: PendingRow[];
};

type Track = "week" | "saturday" | "sunday";
type Clock = { key: string; marks: TurnoClockMarks };
type Day = { date: string; shiftId?: string };
type Codes = { payroll: Awaited<ReturnType<typeof registeredValidatorClocks>>; catalog: Map<string, number> };
type Baseline = { code: string | null; week?: Clock; saturday?: Clock };

const clockOf = (marks: TurnoClockMarks): Clock => ({ key: markingKey(marks), marks });
const trackOf = (date: string): Track => (dayOfWeek(date) === 5 ? "saturday" : dayOfWeek(date) === 6 ? "sunday" : "week");
const trackLabel = (track: Track): ScheduleReportDay | undefined => (track === "saturday" ? "Sábado" : track === "sunday" ? "Domingo" : undefined);
const shortDate = (date: string) => `${date.slice(8)}/${date.slice(5, 7)}`;
const payrollText = (code: number) => String(code).padStart(4, "0");

function clockLabel(marks: TurnoClockMarks): string {
  const first = `${marks[0]}-${marks[1]}`;
  return marks[2] === "00:00" && marks[3] === "00:00" ? first : `${first} / ${marks[2]}-${marks[3]}`;
}

function workMinutes(marks: TurnoClockMarks): number {
  const [a, b, c, d] = marks.map(value => clockMinutes(value) ?? 0);
  return b - a + (d - c);
}

type CurrentCode = Awaited<ReturnType<typeof readShiftCodeHistory>>;

/** The clock payroll currently holds. A Saturday without its own marks follows the weekday. */
function payrollBaseline(source: EscalaEmployee["sourceSchedule"], currentCode?: CurrentCode): Baseline {
  if (source?.report !== "FPRE136") return { code: null };
  const weekday = readImportedClockMarks(source.weekday),
    saturday = readImportedClockMarks(source.saturday);
  const saved = /^\d{1,10}$/.test(source.code) && Number(source.code) > 0 ? Number(source.code) : null;
  const current = saved !== null && weekday && currentCode ? currentCode(saved, weekday) : saved;
  const code = current === null ? null : payrollText(current);
  return { code, ...(weekday ? { week: clockOf(weekday), saturday: clockOf(saturday ?? weekday) } : {}) };
}

function codeFor(clock: Clock, day: Day, employee: EscalaEmployee, baseline: Baseline, codes: Codes, currentCode: CurrentCode): string | null {
  const manual = employee.manualShiftOverrides?.find(
    entry =>
      entry.shiftId === day.shiftId &&
      day.date >= entry.effectiveFrom &&
      day.date <= entry.effectiveUntil &&
      entry.catalogCode !== null &&
      markingKey(entry.markings) === clock.key,
  );
  // A code whose clock an administrator changed later no longer names this shift.
  const chosen = manual?.catalogCode == null ? null : currentCode(manual.catalogCode, clock.marks);
  if (chosen !== null) return payrollText(chosen);
  if (baseline.code && (baseline.week?.key === clock.key || baseline.saturday?.key === clock.key)) return baseline.code;
  const payroll = codes.payroll.get(clock.key)?.code ?? codes.catalog.get(clock.key);
  return payroll === undefined ? null : payrollText(payroll);
}

async function readCodes(shifts: readonly EscalaShift[]): Promise<Codes> {
  const clocks = new Map<string, TurnoClockMarks>();
  for (const shift of shifts) {
    const result = markingsFromShift(shift);
    if (result.ok) clocks.set(markingKey(result.markings), result.markings);
  }
  const catalog = new Map<string, number>();
  const predicates = [...clocks.values()].map(marks => {
    const [firstIn, firstOut, secondIn, secondOut] = marks.map(value => clockMinutes(value) as number);
    return { firstIn, firstOut, secondIn, secondOut };
  });
  for (let offset = 0; offset < predicates.length; offset += 250) {
    const batch = predicates.slice(offset, offset + 250);
    const rows = await db.orm.public.GlobalShiftCatalogEntry.where(entry =>
      or(
        ...batch.map(clock =>
          and(entry.firstIn.eq(clock.firstIn), entry.firstOut.eq(clock.firstOut), entry.secondIn.eq(clock.secondIn), entry.secondOut.eq(clock.secondOut)),
        ),
      ),
    )
      .select("code", "firstIn", "firstOut", "secondIn", "secondOut")
      .orderBy(entry => entry.code.asc())
      .all();
    for (const row of rows) {
      const marks = [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock);
      if (marks.every(mark => mark !== null)) catalog.set(marks.join("|"), row.code);
    }
  }
  return { catalog, payroll: await registeredValidatorClocks([...clocks.values()], "EXPORT") };
}

/** Worked days; a planning without a roster falls back to each person's weekday reference. */
function personDays(employee: EscalaEmployee, activeDates: string[], work: Day[], absent: boolean): Day[] | "AMBIGUOUS" {
  if (work.length) return [...work].sort((a, b) => a.date.localeCompare(b.date));
  if (absent) return [];
  const normal =
    employee.fixedImportedShiftId && employee.shiftIds.includes(employee.fixedImportedShiftId) ? [employee.fixedImportedShiftId] : employee.shiftIds;
  const days: Day[] = [];
  for (const date of activeDates) {
    if (trackOf(date) !== "week") continue;
    const manual = employee.manualShiftOverrides?.find(entry => date >= entry.effectiveFrom && date <= entry.effectiveUntil);
    if (!manual && normal.length > 1) return "AMBIGUOUS";
    const shiftId = manual?.shiftId ?? normal[0];
    if (shiftId) days.push({ date, shiftId });
  }
  return days;
}

/** One row per date on which the clock of a weekday, Saturday or Sunday stops matching what came before. */
function personChanges(
  person: ScheduleReportPerson,
  employee: EscalaEmployee,
  days: Day[],
  shifts: ReadonlyMap<string, EscalaShift>,
  baseline: Baseline,
  codes: Codes,
  currentCode: CurrentCode,
  seen: (clock: Clock, code: string | null, date: string) => void,
) {
  const current: Record<Track, { clock?: Clock; code: string | null }> = {
    week: { clock: baseline.week, code: baseline.code },
    saturday: { clock: baseline.saturday, code: baseline.code },
    sunday: { clock: baseline.week, code: baseline.code },
  };
  const emitted: { track: Track; key: string; previous?: string; row: ShiftChangeRow }[] = [];
  const unreadable: string[] = [];
  for (const day of days) {
    const shift = day.shiftId ? shifts.get(day.shiftId) : undefined;
    const result = shift && markingsFromShift(shift);
    if (!result?.ok) {
      unreadable.push(shortDate(day.date));
      continue;
    }
    const clock = clockOf(result.markings),
      track = trackOf(day.date);
    const code = codeFor(clock, day, employee, baseline, codes, currentCode);
    seen(clock, code, day.date);
    const before = current[track];
    if (before.clock?.key === clock.key) continue;
    current[track] = { clock, code };
    // Weekday and weekend moving to the same new clock is one change, not one per kind of day.
    const same = emitted.find(
      entry => entry.track !== track && entry.key === clock.key && entry.previous === before.clock?.key && current[entry.track].clock?.key === clock.key,
    );
    if (same) {
      if (track === "week") delete same.row.day;
      continue;
    }
    const label = trackLabel(track);
    emitted.push({
      track,
      key: clock.key,
      previous: before.clock?.key,
      row: {
        ...person,
        code,
        clock: clockLabel(clock.marks),
        date: day.date,
        ...(label ? { day: label } : {}),
        ...(before.clock ? { previousCode: before.code, previousClock: clockLabel(before.clock.marks) } : {}),
      },
    });
  }
  return { rows: emitted.map(entry => entry.row), unreadable };
}

async function loadSources(actor: EscalaActor, month: string, sources: readonly ScheduleReportSource[]) {
  const workspaces: EscalaWorkspace[] = [];
  const branches = new Set<string>();
  for (const source of sources) {
    const workspace = await getEscala(actor, source.workspaceId);
    if (workspace.revision !== source.revision) {
      throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "O planejamento mudou. Atualize a tela e gere o relatório novamente.");
    }
    if (turnoExportCompetence(workspace.input) !== month) {
      throw new EscalaError(409, "TURNO_MONTH_MISMATCH", "Um planejamento não é do mês escolhido.");
    }
    const branch = canonicalBranchCode(workspace.input.branchCode);
    if (branches.has(branch)) throw new EscalaError(400, "TURNO_DUPLICATE_BRANCH", "Selecione somente um planejamento por filial.");
    branches.add(branch);
    workspaces.push(workspace);
  }
  return workspaces;
}

export async function buildScheduleReport(actor: EscalaActor, month: string, sources: readonly ScheduleReportSource[]): Promise<ScheduleReport> {
  await requireEscalaCapability(actor, "export.integration");
  const workspaces = await loadSources(actor, month, sources);
  const today = turnoExportToday();
  const [workforce, fpre113, codes, currentCode] = await Promise.all([
    currentTurnoWorkforce(actor),
    readLatestFpre113Confirmation(actor.tenantId),
    readCodes(workspaces.flatMap(workspace => workspace.input.shifts)),
    readShiftCodeHistory(db),
  ]);
  const payrollClocks = new Set<string>(codes.payroll.keys());
  // Every clock payroll informed for anyone is already registered there.
  for (const employee of [...[...workforce.values()].map(person => person.employee), ...workspaces.flatMap(workspace => workspace.input.employees)]) {
    const baseline = payrollBaseline(employee.sourceSchedule);
    for (const clock of [baseline.week, baseline.saturday]) if (clock) payrollClocks.add(clock.key);
  }
  for (const markings of fpre113?.markingsByCode.values() ?? []) payrollClocks.add(markings.replaceAll(" ", "|"));

  const changes: ShiftChangeRow[] = [],
    pending: PendingRow[] = [];
  const newShifts = new Map<string, NewShiftRow & { keys: Set<string> }>();
  for (const workspace of workspaces) {
    const input = turnoExportPeriodInput(workspace.input);
    const index = indexEmployeeReferenceShifts(input);
    const branchCode = canonicalBranchCode(input.branchCode);
    const absent = new Set(input.assignments.filter(day => day.kind === "ABSENCE").map(day => day.employeeId));
    for (const employee of input.employees) {
      if (isAdministrativeEscalaSector(employee.sector) || effectiveScheduleMode(employee) === "UNTIMED") continue;
      const activeDates = index.activeDates(employee);
      if (!activeDates.length) continue;
      const person = { branchCode, registration: employee.registration, name: employee.name, role: employee.role };
      const days = personDays(employee, activeDates, index.work(employee), absent.has(employee.id));
      if (days === "AMBIGUOUS") {
        pending.push({ ...person, reason: "Mais de um horário de referência e nenhum dia de trabalho na grade." });
        continue;
      }
      if (!days.length) continue;
      const current = workforce.get(employee.registration);
      if (current && (current.branchCode !== branchCode || current.listed === false || (current.dismissedFrom && current.dismissedFrom <= today))) {
        pending.push({ ...person, reason: "Cadastro mudou de filial ou saiu da base. Confira antes de alterar o horário." });
        continue;
      }
      const baseline = payrollBaseline(current ? current.employee.sourceSchedule : employee.sourceSchedule, currentCode);
      const identity = JSON.stringify([branchCode, employee.id]);
      const result = personChanges(person, employee, days, index.shifts, baseline, codes, currentCode, (clock, code, date) => {
        if (payrollClocks.has(clock.key)) return;
        let entry = newShifts.get(clock.key);
        if (!entry) {
          entry = { code, clock: clockLabel(clock.marks), minutes: workMinutes(clock.marks), branches: [], people: 0, since: date, keys: new Set() };
          newShifts.set(clock.key, entry);
        }
        if (!entry.branches.includes(branchCode)) entry.branches.push(branchCode);
        if (date < entry.since) entry.since = date;
        entry.code ??= code;
        entry.keys.add(identity);
      });
      changes.push(...result.rows);
      if (result.unreadable.length) pending.push({ ...person, reason: `Horário incompleto na grade em ${result.unreadable.join(", ")}.` });
      if (result.rows.some(row => row.code === null)) pending.push({ ...person, reason: "Horário sem código. Cadastre em Administração, Turnos e códigos." });
    }
  }
  const byPerson = (a: ScheduleReportPerson, b: ScheduleReportPerson) =>
    a.branchCode.localeCompare(b.branchCode, "pt-BR", { numeric: true }) ||
    a.name.localeCompare(b.name, "pt-BR") ||
    a.registration.localeCompare(b.registration);
  changes.sort((a, b) => byPerson(a, b) || a.date.localeCompare(b.date));
  pending.sort(byPerson);
  // Access can be revoked while the report is being assembled.
  await requireEscalaCapability(actor, "export.integration");
  return {
    month,
    sources: workspaces
      .map(workspace => ({
        branchCode: canonicalBranchCode(workspace.input.branchCode),
        branchName: workspace.input.branchName,
        revision: workspace.revision,
        published: workspace.status === "PUBLISHED",
      }))
      .sort((a, b) => a.branchCode.localeCompare(b.branchCode, "pt-BR", { numeric: true })),
    newShifts: [...newShifts.values()]
      .map(({ keys, ...row }) => ({ ...row, people: keys.size, branches: row.branches.sort((a, b) => a.localeCompare(b, "pt-BR", { numeric: true })) }))
      .sort((a, b) => (a.code ?? "~").localeCompare(b.code ?? "~", "pt-BR", { numeric: true }) || a.clock.localeCompare(b.clock)),
    changes,
    pending,
  };
}
