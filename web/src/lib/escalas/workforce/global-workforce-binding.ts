import type { DatabaseExecutor, Transaction } from "@/lib/db";
import type { EscalaAbsenceCommand } from "../access/access-contracts";
import { canonicalBranchCode } from "../branch/branch-code";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { parseWorkforceDraftState, readWorkforceForDraft } from "./global-workforce-draft";
import { inCompanyTeam, projectEscalaWorkforceDraft, type EscalaWorkforceSnapshot, workforcePeopleInDraft } from "./global-workforce-domain";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaInput, EscalaWorkspace } from "../types";

const outdated = () => new EscalaError(409, "ESCALA_WORKFORCE_SYNC_REQUIRED", "A base global mudou. Atualize a equipe do rascunho antes de continuar.");

export function checkWorkforceReady(workspace: Pick<EscalaWorkspace, "workforce">) {
  if (workspace.workforce?.needsSync) throw outdated();
}

export function confirmedFpre136EmployeeIds(input: EscalaInput, snapshot: EscalaWorkforceSnapshot): string[] {
  const sources = new Map(
    workforcePeopleInDraft(snapshot, input.branchCode, input.startDate, input.endDate)
      .filter(({ employee }) => employee.sourceSchedule?.report === "FPRE136")
      .map(({ employee }) => [employee.registration, stableEscalaJson(employee.sourceSchedule)]),
  );
  return input.employees
    .filter(person => person.sourceSchedule?.report === "FPRE136" && sources.get(person.registration) === stableEscalaJson(person.sourceSchedule))
    .map(person => person.id);
}

/** Only local employees with an actual visible absence in the confirmed branch. */
export function openEndedAbsenceEmployeeIds(input: EscalaInput, snapshot: EscalaWorkforceSnapshot): string[] {
  const branch = canonicalBranchCode(input.branchCode);
  const official = new Map(
    snapshot.people.filter(person => person.branchCode === branch && inCompanyTeam(person)).map(person => [person.employee.registration, person]),
  );
  const openStarts = new Map<string, string>();
  for (const event of snapshot.absences) {
    if (event.endDate !== null || !official.has(event.registration)) continue;
    const start = openStarts.get(event.registration);
    if (!start || event.startDate < start) openStarts.set(event.registration, event.startDate);
  }
  if (!openStarts.size) return [];
  const visible = new Set(operationalDates(input));
  const people = new Map(input.employees.map(person => [person.id, person]));
  const hidden = new Set<string>();
  for (const day of input.assignments) {
    if (day.kind !== "ABSENCE" || !visible.has(day.date) || hidden.has(day.employeeId)) continue;
    const person = people.get(day.employeeId);
    if (!person || day.date < person.activeFrom || (person.activeUntil && day.date > person.activeUntil)) continue;
    const start = openStarts.get(person.registration);
    const source = official.get(person.registration);
    if (!start || day.date < start || !source || day.date < source.employee.activeFrom || (source.dismissedFrom && day.date >= source.dismissedFrom)) continue;
    hidden.add(day.employeeId);
  }
  return [...hidden].sort();
}

function removableLegacyDays(
  input: EscalaInput,
  state: NonNullable<ReturnType<typeof parseWorkforceDraftState>>,
  snapshot: EscalaWorkforceSnapshot,
): [string, string][] {
  const candidates = input.assignments.filter(day => day.kind === "ABSENCE" && !day.locked);
  if (!candidates.length) return [];
  const days = new Set(operationalDates(input));
  const owned = new Set(state.managedAbsenceKeys.map(pair => JSON.stringify(pair)));
  const registrations = new Map(input.employees.map(person => [person.id, person.registration]));
  const { absenceDates } = projectEscalaWorkforceDraft(snapshot, input.branchCode, input.startDate, input.endDate);
  return candidates
    .filter(
      day =>
        days.has(day.date) &&
        !owned.has(JSON.stringify([day.employeeId, day.date])) &&
        !absenceDates.get(registrations.get(day.employeeId) ?? "")?.has(day.date),
    )
    .map(day => [day.employeeId, day.date]);
}

export async function workforceDraftInfo(
  executor: DatabaseExecutor,
  tenantId: string,
  input: EscalaInput,
  stored: unknown,
): Promise<EscalaWorkspace["workforce"]> {
  const base = await readWorkforceForDraft(executor, tenantId, input.branchCode);
  if (!base) return undefined;
  const state = parseWorkforceDraftState(stored);
  if (state?.baseRevision !== base.revision) return { needsSync: true };
  const hidden = openEndedAbsenceEmployeeIds(input, base.snapshot);
  return {
    needsSync: false,
    officialFpre136EmployeeIds: confirmedFpre136EmployeeIds(input, base.snapshot),
    legacyAbsenceDays: removableLegacyDays(input, state, base.snapshot),
    ...(hidden.length ? { openEndedAbsenceEmployeeIds: hidden } : {}),
  };
}

export function carryWorkforceState(input: EscalaInput, stored: unknown) {
  const state = parseWorkforceDraftState(stored);
  if (!state) return null;
  const people = new Set(input.employees.map(person => person.id));
  return {
    ...state,
    managedAbsenceKeys: state.managedAbsenceKeys.filter(([id, date]) => people.has(id) && date >= input.startDate && date <= input.endDate),
    managedEmploymentEnds: state.managedEmploymentEnds.filter(end => people.has(end.employeeId)),
  };
}

/** A narrower workbook keeps outside days as history, not as an up-to-date projection. */
export function assertWorkbookAbsenceScope(before: EscalaInput, next: EscalaInput, snapshot: EscalaWorkforceSnapshot) {
  if (!before.scheduleWorkbookDates || !snapshot.absences.length) return;
  const visibleBefore = new Set(before.scheduleWorkbookDates);
  const added = operationalDates(next).filter(date => !visibleBefore.has(date));
  if (!added.length) return;
  const policy = applyLocalHolidayCalendar(next).policy;
  const closed = new Set(policy.closedDates),
    holidays = new Set(policy.holidayDates);
  const marks = new Map(next.assignments.map(day => [`${day.employeeId}\0${day.date}`, day.kind]));
  const { absenceDates } = projectEscalaWorkforceDraft(snapshot, next.branchCode, next.startDate, next.endDate);
  for (const person of next.employees) {
    const official = absenceDates.get(person.registration);
    if (!official) continue;
    for (const date of added) {
      if (!official.has(date) || closed.has(date) || date < person.activeFrom || (person.activeUntil && date > person.activeUntil)) continue;
      const mark = marks.get(`${person.id}\0${date}`);
      if (mark === "ABSENCE" || (mark === "HOLIDAY" && holidays.has(date))) continue;
      throw new EscalaError(
        409,
        "ESCALA_WORKBOOK_ABSENCE_SCOPE",
        `A Base Global tem um afastamento em ${date.split("-").reverse().join("/")} ainda não refletido no rascunho. Mantenha o recorte anterior ou abra um novo planejamento com a Base Global atualizada.`,
      );
    }
  }
}

export async function checkWorkforceWrite(
  tx: Transaction,
  tenantId: string,
  workspace: Pick<EscalaWorkspace, "id" | "revision" | "status" | "input">,
  next?: EscalaInput,
  options: { legacyTeamWrite?: boolean; absenceCommand?: EscalaAbsenceCommand; verifiedWorkbookScope?: EscalaInput } = {},
) {
  if (workspace.status !== "DRAFT") return;
  const base = await readWorkforceForDraft(tx, tenantId, workspace.input.branchCode);
  if (!base) return;
  const row = await tx.orm.public.EscalaWorkspace.select("workforceState").first({
    tenantId,
    id: workspace.id,
    revision: workspace.revision,
    status: "DRAFT",
  });
  const state = parseWorkforceDraftState(row?.workforceState);
  if (!state || state.baseRevision !== base.revision) throw outdated();
  if (!next) return base;
  const person = (input: EscalaInput) =>
    input.employees
      .map(({ id, registration, name, sector, role, activeFrom, activeUntil }) => [id, registration, name, sector, role, activeFrom, activeUntil])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const absence = (input: EscalaInput) =>
    input.assignments.filter(day => day.kind === "ABSENCE").sort((a, b) => a.employeeId.localeCompare(b.employeeId) || a.date.localeCompare(b.date));
  const command = options.absenceCommand;
  const removable =
    command?.action === "REMOVE_ABSENCE"
      ? new Set(removableLegacyDays(workspace.input, state, base.snapshot).map(pair => JSON.stringify(pair)))
      : new Set<string>();
  const expected = absence(workspace.input).filter(
    day =>
      !(
        command &&
        day.employeeId === command.employeeId &&
        day.date >= command.startDate &&
        day.date <= command.endDate &&
        removable.has(JSON.stringify([day.employeeId, day.date]))
      ),
  );
  if (
    options.legacyTeamWrite ||
    command?.action === "ADD_ABSENCE" ||
    stableEscalaJson(person(workspace.input)) !== stableEscalaJson(person(next)) ||
    stableEscalaJson(expected) !== stableEscalaJson(absence(next))
  ) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_MANAGED", "Atualize cadastros, admissões e afastamentos na base global da filial.");
  }
  assertWorkbookAbsenceScope(workspace.input, options.verifiedWorkbookScope ?? next, base.snapshot);
  return base;
}
