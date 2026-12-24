import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { effectiveScheduleMode } from "@/lib/escalas/imports/fpre136-schedule";
import { latestClockLabel } from "@/lib/escalas/imports/latest-clock";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import { exclusionPresentation } from "@/lib/escalas/presentation/presentation";
import { escalaAbsenceReasonLabels, type EscalaEmployee, type EscalaInput, type EscalaShift } from "@/lib/escalas/types";
import { employeeClockLabel } from "./employee-clock-choices";
import { savedEmployeeClocks } from "./saved-employee-clocks";
import type { WorkforceBranchShift, WorkforcePerson, WorkforceSnapshot } from "../workforce/workforce-panel-client";
import { clock } from "../workspace/workspace-model";

export type TeamFilter = "all" | "away" | "out" | "dismissed";
type TeamStatus = { label: string; tone: "ok" | "warn" | "muted" | "danger"; detail?: string };
export type TeamRow = {
  registration: string;
  name: string;
  sector: string;
  role: string;
  /** Ausente para quem não está no rascunho aberto. */
  employee?: EscalaEmployee;
  clocks: string[];
  status: TeamStatus;
  away: boolean;
  out: boolean;
  dismissed: boolean;
};

type Absence = { from: string; until: string | null; label: string };
type TeamBase = Pick<WorkforceSnapshot, "people" | "absences">;

const shortDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** Só os trechos de trabalho: o intervalo aparece na ficha da pessoa. */
const workLines = (schedule: string) => schedule.split(" / ").filter(part => !/\((intervalo|pausa remunerada)\)/.test(part));

function clockLines(employee: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>, input: EscalaInput) {
  if (employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING") return ["Sem horário fixo"];
  const { current } = savedEmployeeClocks(employee, shifts, input);
  if (current) {
    const changed = current.since ? latestClockLabel({ schedule: "", since: current.since }).replace(/^\s*·\s*/, "") : undefined;
    return [...workLines(current.schedule), ...(changed ? [changed] : [])];
  }
  const labels = [
    ...new Set(
      employee.shiftIds.flatMap(id => {
        const shift = shifts.get(id);
        return shift ? [employeeClockLabel(shift)] : [];
      }),
    ),
  ];
  if (!labels.length) return ["Sem horário de referência"];
  return [...workLines(labels[0]), ...(labels.length > 1 ? [`+ ${labels.length - 1} ${labels.length === 2 ? "horário" : "horários"}`] : [])];
}

/** Afastamentos que tocam o período do planejamento: os da Base Global quando lidos, senão os dias do rascunho. */
function periodAbsences(input: EscalaInput | Pick<EscalaInput, "startDate" | "endDate">, base?: TeamBase) {
  const byRegistration = new Map<string, Absence>();
  if (base) {
    for (const item of [...base.absences].sort((a, b) => a.startDate.localeCompare(b.startDate))) {
      if (item.startDate > input.endDate || (item.endDate && item.endDate < input.startDate) || byRegistration.has(item.registration)) continue;
      byRegistration.set(item.registration, {
        from: item.startDate,
        until: item.endDate,
        label: item.reason ? escalaAbsenceReasonLabels[item.reason] : "Afastado",
      });
    }
    return byRegistration;
  }
  if (!("employees" in input)) return byRegistration;
  const registrations = new Map(input.employees.map(person => [person.id, person.registration]));
  for (const day of input.assignments) {
    const registration = registrations.get(day.employeeId);
    if (day.kind !== "ABSENCE" || !registration || day.date < input.startDate || day.date > input.endDate) continue;
    const found = byRegistration.get(registration);
    if (!found)
      byRegistration.set(registration, {
        from: day.date,
        until: day.date,
        label: day.absenceReason ? escalaAbsenceReasonLabels[day.absenceReason] : "Afastado",
      });
    else {
      if (day.date < found.from) found.from = day.date;
      if (found.until && day.date > found.until) found.until = day.date;
    }
  }
  return byRegistration;
}

/** Por que a pessoa está fora deste planejamento e o que conferir. */
export function exclusionNote(employee: EscalaEmployee) {
  return isAdministrativeEscalaSector(employee.sector)
    ? { reason: "Cadastro no setor administrativo Afastados.", guidance: "No retorno ao trabalho, confira o cadastro e indique o setor de trabalho." }
    : exclusionPresentation(employee);
}

function status(input: EscalaInput, employee: EscalaEmployee, absence?: Absence, dismissedFrom?: string | null): TeamStatus {
  if (dismissedFrom) return { label: "Demitido", tone: "danger", detail: `sem vínculo desde ${shortDay(dismissedFrom)}` };
  if (!isEscalaPlanningParticipant(employee)) return { label: "Fora desta escala", tone: "muted", detail: exclusionNote(employee).reason };
  if (absence)
    return {
      label: absence.label,
      tone: "warn",
      detail:
        absence.until === null
          ? `desde ${shortDay(absence.from)}, sem retorno`
          : absence.from === absence.until
            ? shortDay(absence.from)
            : `${shortDay(absence.from)} a ${shortDay(absence.until)}`,
    };
  if (employee.activeUntil && employee.activeUntil <= input.endDate)
    return { label: "Ativo", tone: "ok", detail: `vínculo até ${shortDay(employee.activeUntil)}` };
  return { label: "Ativo", tone: "ok" };
}

const byName = (a: WorkforcePerson, b: WorkforcePerson) =>
  a.employee.name.localeCompare(b.employee.name, "pt-BR") || a.employee.registration.localeCompare(b.employee.registration);

/** Linha de quem está só na Base Global, sem cadastro no rascunho aberto. */
function baseRow({ employee, dismissedFrom }: WorkforcePerson, current: TeamStatus, clocks: string[] = []): TeamRow {
  return {
    registration: employee.registration,
    name: employee.name,
    sector: employee.sector,
    role: employee.role,
    clocks,
    status: dismissedFrom ? { label: "Demitido", tone: "danger", detail: `sem vínculo desde ${shortDay(dismissedFrom)}` } : current,
    away: !dismissedFrom && current.tone === "warn",
    out: false,
    dismissed: Boolean(dismissedFrom),
  };
}

function baseClocks(employee: WorkforcePerson["employee"], shifts: WorkforceBranchShift[]) {
  if (effectiveScheduleMode(employee) === "UNTIMED") return ["Sem horário fixo"];
  const shift = shifts.find(item => item.id === (employee.fixedImportedShiftId ?? employee.shiftIds?.[0]));
  return shift
    ? shift.segments.filter(segment => segment.kind === "WORK").map(segment => `${clock(segment.start % 1440)}–${clock(segment.end % 1440)}`)
    : ["Sem horário definido"];
}

/** A Base Global de uma filial, sem planejamento: situação e horário padrão de hoje. */
export function baseRows(base: TeamBase, shifts: WorkforceBranchShift[], today: string): TeamRow[] {
  const absences = periodAbsences({ startDate: today, endDate: today }, base);
  return [...base.people].sort(byName).map(person => {
    const absence = absences.get(person.employee.registration);
    const current: TeamStatus =
      person.listed === false
        ? { label: "Fora da lista atual", tone: "muted" }
        : absence
          ? {
              label: absence.label,
              tone: "warn",
              detail: absence.until === null ? `desde ${shortDay(absence.from)}, sem retorno` : `até ${shortDay(absence.until)}`,
            }
          : { label: "Ativo", tone: "ok" };
    return baseRow(person, current, person.dismissedFrom ? [] : baseClocks(person.employee, shifts));
  });
}

/** Uma linha por pessoa: primeiro o rascunho, depois quem está só na base e, por fim, os desligados que já saíram. */
export function teamRows(input: EscalaInput, base?: TeamBase): TeamRow[] {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const absences = periodAbsences(input, base);
  const dismissed = new Map(base?.people.flatMap(person => (person.dismissedFrom ? [[person.employee.registration, person.dismissedFrom] as const] : [])));
  const rows: TeamRow[] = sortEmployees(input.employees).map(employee => {
    const absence = absences.get(employee.registration),
      dismissedFrom = dismissed.get(employee.registration);
    return {
      registration: employee.registration,
      name: employee.name,
      sector: employee.sector,
      role: employee.role,
      employee,
      clocks: clockLines(employee, shifts, input),
      status: status(input, employee, absence, dismissedFrom),
      away: Boolean(absence) && !dismissedFrom,
      out: !isEscalaPlanningParticipant(employee) && !dismissedFrom,
      dismissed: Boolean(dismissedFrom),
    };
  });
  const listed = new Set(rows.map(row => row.registration));
  const unlisted = (base?.people ?? []).filter(person => !listed.has(person.employee.registration)).sort(byName);
  return [
    ...rows,
    ...unlisted
      .filter(person => !person.dismissedFrom)
      .map(person =>
        baseRow(person, { label: "Não está nesta escala", tone: "muted", ...(person.listed === false ? { detail: "fora da lista atual da empresa" } : {}) }),
      ),
    ...unlisted.filter(person => person.dismissedFrom).map(person => baseRow(person, { label: "Demitido", tone: "danger" })),
  ];
}

export function matchesTeamFilter(row: TeamRow, filter: TeamFilter) {
  if (filter === "away") return row.away;
  if (filter === "out") return row.out;
  if (filter === "dismissed") return row.dismissed;
  return Boolean(row.employee) || !row.dismissed;
}
