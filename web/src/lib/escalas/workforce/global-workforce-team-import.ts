import { canonicalBranchCode } from "../branch/branch-code";
import { CsvImportDiagnosticsError } from "../imports/csv-import-diagnostics";
import { EscalaError } from "../errors";
import { applyJourney } from "../hours/journey";
import { hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { type EscalaWorkforceSnapshot, escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import type { EscalaImportPreview } from "../imports/import-preview-contracts";
import { stableEscalaJson } from "../policy/operational-input-policy";

type WorkforcePerson = EscalaWorkforceSnapshot["people"][number];
type BranchCatalog = EscalaWorkforceSnapshot["catalogs"][number];
type SourceRow = EscalaImportPreview["employees"][number];

function reject(message: string): never {
  throw new EscalaError(422, "ESCALA_WORKFORCE_INCOMPLETE_TEAM", message);
}

function confirmBatch(previews: readonly EscalaImportPreview[], confirmedBranchCodes: readonly string[]) {
  const confirmed = new Set(confirmedBranchCodes.map(canonicalBranchCode));
  if (!previews.length || confirmed.has("") || confirmed.size !== confirmedBranchCodes.length || confirmed.size !== previews.length) {
    reject("A confirmação não corresponde às filiais do arquivo. Confira quais filiais aparecem na prévia.");
  }
  const branches = new Map<string, EscalaImportPreview>();
  const employees = new Map<string, { branchCode: string; source: SourceRow }>();
  const sourceEmployees = previews[0].report?.sourceEmployees;
  for (const preview of previews) {
    const report = preview.report;
    const coverage = preview.replacement;
    const branchCode = canonicalBranchCode(report?.branchCode ?? "");
    if (
      report?.format !== "FPRE136" ||
      !confirmed.has(branchCode) ||
      branches.has(branchCode) ||
      !coverage ||
      coverage.rejectedRows ||
      coverage.invalidIdentityRows ||
      coverage.paginationIssues?.length ||
      coverage.missingRegistrations?.some(row => !row.resolved) ||
      preview.issues.some(issue => issue.rejected) ||
      preview.totalRows !== preview.employees.length ||
      new Set(preview.shifts.map(shift => shift.id)).size !== preview.shifts.length ||
      sourceEmployees !== report.sourceEmployees ||
      report.otherBranchesExcluded !== report.sourceEmployees - preview.totalRows
    ) {
      if (confirmed.has(branchCode) && (coverage?.paginationIssues?.length || preview.issues.some(item => item.rejected))) {
        const issues = previews.flatMap(candidate => {
          const branch = canonicalBranchCode(candidate.report?.branchCode ?? "");
          if (!confirmed.has(branch)) return [];
          return [
            ...(candidate.replacement?.paginationIssues ?? []).map(({ line, message }) => ({ line, message })),
            ...candidate.issues.filter(item => item.rejected).map(({ line, message }) => ({ line, message, branchCode: branch })),
          ];
        });
        const issue = issues[0];
        throw new CsvImportDiagnosticsError("ESCALA_WORKFORCE_INCOMPLETE_TEAM", `Linha ${issue.line}: ${issue.message}`, issues);
      }
      reject("A prévia ainda não está pronta para importar. Corrija as pendências ou envie o FPRE136 completo e confira novamente.");
    }
    for (const source of preview.employees) {
      if (!/^\d{1,60}$/.test(source.registration) || employees.has(source.registration) || source.sourceSchedule?.report !== "FPRE136") {
        reject("Há matrícula inválida, repetida ou sem registro no FPRE136. Confira as matrículas oficiais e exporte o arquivo completo novamente.");
      }
      employees.set(source.registration, { branchCode, source });
    }
    branches.set(branchCode, preview);
  }
  if (employees.size !== sourceEmployees) {
    reject("Nem todos os colaboradores do arquivo foram conferidos. Exporte o relatório completo de todas as filiais incluídas.");
  }
  return { branches, employees };
}

function updateExisting(previous: WorkforcePerson, { branchCode, source }: { branchCode: string; source: SourceRow }): WorkforcePerson {
  const employee = previous.employee;
  const fixed = employee.fixedImportedShiftId;
  const sameLoad =
    employee.weeklyHoursMode === "INDIVIDUAL" ||
    employee.weeklyHours === source.weeklyHours ||
    (hasFpre136FortyHourWeek(employee) && hasFpre136FortyHourWeek(source));
  // The newest information prevails: a different payroll clock replaces the journey chosen by hand.
  const journeyReplaced = Boolean(employee.journey) && stableEscalaJson(employee.sourceSchedule) !== stableEscalaJson(source.sourceSchedule);
  const current = journeyReplaced ? applyJourney(employee, "42H", source.weeklyHours) : employee;
  const retainChosenClock =
    branchCode === previous.branchCode &&
    fixed &&
    employee.shiftIds.length === 1 &&
    employee.shiftIds[0] === fixed &&
    employee.originalShiftIds?.length === 1 &&
    employee.originalShiftIds[0] === fixed &&
    employee.scheduleMode === "TIMED" &&
    source.scheduleMode === "TIMED" &&
    source.shiftIds.length > 0 &&
    sameLoad &&
    stableEscalaJson(employee.sourceSchedule) === stableEscalaJson(source.sourceSchedule);
  const previousBranchCodes =
    branchCode === previous.branchCode
      ? previous.previousBranchCodes
      : [...new Set([...(previous.previousBranchCodes ?? []), previous.branchCode])].filter(code => code !== branchCode).sort();
  // Keep the official identity and inherited policy. The file only updates the supplied team data.
  return {
    branchCode,
    ...(previousBranchCodes?.length ? { previousBranchCodes } : {}),
    dismissedFrom: previous.dismissedFrom,
    employee: {
      ...current,
      name: source.name,
      sector: source.sector,
      role: source.role,
      activeFrom: employee.activeFrom || source.activeFrom,
      sex: employee.sex ?? source.sex,
      ...(current.weeklyHoursMode === "INDIVIDUAL" ? {} : { weeklyHours: source.weeklyHours, weeklyHoursMode: "BRANCH" as const }),
      leadership: branchCode === previous.branchCode && employee.leadership?.source === "MANUAL" ? employee.leadership : source.leadership,
      // An identical official clock is not a request to undo an explicit local choice.
      shiftIds: retainChosenClock ? employee.shiftIds : source.shiftIds,
      originalShiftIds: retainChosenClock ? employee.originalShiftIds : undefined,
      fixedImportedShiftId: retainChosenClock ? fixed : undefined,
      scheduleMode: source.scheduleMode,
      sourceSchedule: source.sourceSchedule,
      planningEnabled: employee.planningEnabled === false && !employee.planningExclusionReason ? false : source.planningEnabled,
      planningExclusionReason: source.planningExclusionReason,
    },
  };
}

function updateCatalog(branchCode: string, old: BranchCatalog | undefined, preview: EscalaImportPreview): BranchCatalog {
  const shifts = new Map(old?.shifts.map(shift => [shift.id, shift]));
  for (const shift of preview.shifts) {
    const current = shifts.get(shift.id);
    if (current && stableEscalaJson(current.segments) !== stableEscalaJson(shift.segments)) {
      reject("O mesmo horário foi identificado com entradas ou saídas diferentes. Confira o cadastro de horários na origem e exporte novamente.");
    }
    if (!current) shifts.set(shift.id, shift);
  }
  return { branchCode, shifts: [...shifts.values()] };
}

/**
 * A batch consists of server-generated previews of one file, already confirmed by the administrator.
 * The caller owns file identity and CAS checks. Current assignments are never changed here.
 */
export function applyEscalaWorkforceFpre136(
  snapshot: EscalaWorkforceSnapshot,
  previews: readonly EscalaImportPreview[],
  confirmedBranchCodes: readonly string[],
): EscalaWorkforceSnapshot {
  const { branches, employees } = confirmBatch(previews, confirmedBranchCodes);
  // A stripped zero is a conflict, not permission to create a second identity or to rename the first.
  const byNumber = new Map<string, string>();
  for (const value of [...snapshot.people.map(person => person.employee.registration), ...employees.keys()]) {
    if (!/^\d+$/.test(value)) continue;
    const numeric = value.replace(/^0+(?=\d)/, "");
    const prior = byNumber.get(numeric);
    if (prior !== undefined && prior !== value && (employees.has(prior) || employees.has(value))) {
      reject("Há matrículas que diferem só pelos zeros à esquerda. Use a matrícula oficial, incluindo todos os zeros.");
    }
    byNumber.set(numeric, value);
  }
  const people = snapshot.people.map(person => {
    const target = employees.get(person.employee.registration);
    if (!target) {
      return branches.has(person.branchCode) && person.listed !== false ? { ...person, listed: false as const } : person;
    }
    if (person.branchCode !== target.branchCode && !branches.has(person.branchCode)) {
      reject("Para atualizar uma transferência, inclua no mesmo relatório a filial de origem e a de destino.");
    }
    employees.delete(person.employee.registration);
    return updateExisting(person, target);
  });
  for (const { branchCode, source } of employees.values()) {
    const employee = escalaWorkforceSnapshotSchema.shape.people.element.shape.employee.safeParse(source);
    if (!employee.success) reject("Um cadastro novo tem dados que a base de pessoal não aceita. Confira os dados pendentes na prévia.");
    people.push({ branchCode, employee: employee.data, dismissedFrom: null });
  }
  const catalogs = new Map(snapshot.catalogs.map(catalog => [catalog.branchCode, catalog]));
  for (const [branchCode, preview] of branches) {
    catalogs.set(branchCode, updateCatalog(branchCode, catalogs.get(branchCode), preview));
  }
  const next = escalaWorkforceSnapshotSchema.safeParse({ ...snapshot, people, catalogs: [...catalogs.values()] });
  if (!next.success) reject("A importação não pôde ser aplicada à base de pessoal. Confira os dados na prévia e, se persistir, fale com o suporte.");
  return stableEscalaJson(next.data) === stableEscalaJson(snapshot) ? snapshot : next.data;
}
