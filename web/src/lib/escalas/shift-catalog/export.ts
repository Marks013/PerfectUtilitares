import { createHash } from "node:crypto";
import { effectiveReferenceChoices, indexEmployeeReferenceShifts } from "./reference-choices";
import { prisma } from "@/lib/prisma";
import { getEscala } from "../service";
import { EscalaError } from "../errors";
import { canonicalBranchCode } from "../branch-code";
import { effectiveScheduleMode } from "../fpre136-schedule";
import { operationalEscalaInput } from "../eligibility";
import { isPayrollPeriod } from "../planning-calendar";
import { requireEscalaCapability, type EscalaActor } from "../access";
import type { EscalaWorkspace } from "../types";
import type {
  TurnoExportManifestDto,
  TurnoExportManifestRequest,
  TurnoExportOmissionDto,
  TurnoExportSelection,
} from "./contracts";
import { clockMinutes, markingKey, markingsFromShift, renderTurnoTxt, type TurnoExportFormat, type TurnoTxtRow } from "./domain";
import type { TurnoUnrepresentableReason } from "./domain";
import { admitTurnoFile, isTurnoCatalogSealed, readTurnoManifest, storeTurnoManifest, turnoCatalogStamp, turnoFileReferenceStamp, type TurnoManifestPayload } from "./catalog";
import { downloadTurnoSelection } from "./selection-export";
import { turnoExportCompetence, turnoExportPeriodInput, turnoExportRosterAbsenceIds, turnoExportToday } from "./export-period";
import { currentTurnoWorkforceAbsences } from "./export-workforce";
import { hasConflictingWorkedClocks, needsReducedClockReview } from "./export-clock-integrity";
import { registeredValidatorClocks } from "./validator-registered-clocks";
import { turnoPayrollFileSuffix } from "./flow-contracts";
import { readLatestFpre113Confirmation } from "./payroll-reference-confirmation";
import { turnoIssueLines } from "./export-checkpoints";

type SelectedWorkspace = { workspace: EscalaWorkspace; selection: TurnoExportSelection; absentIds: ReadonlySet<string> };

function monthRange(year: number, month: number) {
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function hashRows(rows: readonly TurnoTxtRow[]): string {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

function omission(
  workspaceId: string,
  employeeId: string,
  registration: string,
  reason: TurnoExportOmissionDto["reason"],
): TurnoExportOmissionDto {
  return { workspaceId, employeeId, registration, reason };
}

async function selectedWorkspaces(actor: EscalaActor, month: number, year: number, selections: readonly TurnoExportSelection[]): Promise<SelectedWorkspace[]> {
  const { start, end } = monthRange(year, month);
  const seenBranches = new Set<string>();
  const selected: SelectedWorkspace[] = [];
  const today = turnoExportToday();
  let officialAbsences: ReadonlySet<string> | undefined;
  for (const selection of selections) {
    const workspace = await getEscala(actor, selection.workspaceId);
    if (workspace.revision !== selection.revision) throw new EscalaError(409, "TURNO_REVISION_CONFLICT", "A revisão do planejamento mudou. Atualize a prévia de exportação.");
    const payroll = isPayrollPeriod(workspace.input);
    const competence = turnoExportCompetence(workspace.input);
    if (competence !== `${year}-${String(month).padStart(2, "0")}`) {
      throw new EscalaError(409, "TURNO_MONTH_MISMATCH", "O planejamento selecionado não corresponde ao mês escolhido.");
    }
    if (!payroll && (workspace.input.startDate > end || workspace.input.endDate < start)) {
      throw new EscalaError(409, "TURNO_MONTH_OUTSIDE_PLAN", "O planejamento não cobre o mês selecionado.");
    }
    const branchCode = canonicalBranchCode(workspace.input.branchCode);
    if (seenBranches.has(branchCode)) throw new EscalaError(400, "TURNO_DUPLICATE_BRANCH", "Selecione somente um planejamento por filial.");
    seenBranches.add(branchCode);
    const employeeIds = new Set<string>();
    for (const employee of selection.employees) {
      if (employeeIds.has(employee.employeeId)) throw new EscalaError(400, "TURNO_DUPLICATE_EMPLOYEE", "A seleção contém um colaborador repetido.");
      employeeIds.add(employee.employeeId);
    }
    const knownEmployeeIds = new Set(workspace.input.employees.map(employee => employee.id));
    if ([...employeeIds].some(employeeId => !knownEmployeeIds.has(employeeId))) {
      throw new EscalaError(400, "TURNO_EMPLOYEE_NOT_FOUND", "A seleção contém um colaborador que não pertence ao planejamento.");
    }
    const input = operationalEscalaInput(workspace.input);
    const includedIds = new Set(input.employees.map(employee => employee.id));
    const absentIds = turnoExportRosterAbsenceIds(turnoExportPeriodInput(input), today);
    officialAbsences ??= await currentTurnoWorkforceAbsences(actor, today);
    for (const employee of input.employees) if (officialAbsences.has(employee.registration)) absentIds.add(employee.id);
    selected.push({ workspace: { ...workspace, input }, absentIds,
      selection: { ...selection, employees: selection.employees.filter(employee => includedIds.has(employee.employeeId)) } });
  }
  if (selected.length === 0) throw new EscalaError(400, "TURNO_EMPTY_EXPORT", "Selecione ao menos um planejamento.");
  return selected.sort((a, b) => a.workspace.input.branchCode.localeCompare(b.workspace.input.branchCode));
}

async function catalogCodeMap(selected: readonly SelectedWorkspace[]) {
  const tuples = new Map<string, { firstIn: number; firstOut: number; secondIn: number; secondOut: number }>();
  const geometry = [];
  for (const { workspace, selection, absentIds } of selected) {
    const shifts = new Map(workspace.input.shifts.map(shift => [shift.id, shift]));
    for (const choice of selection.employees) {
      if (absentIds.has(choice.employeeId)) continue;
      const shift = shifts.get(choice.localShiftId);
      if (!shift) continue;
      const markings = markingsFromShift(shift);
      if (!markings.ok) continue;
      geometry.push(markings.markings);
      const tuple = markings.markings.map(value => clockMinutes(value) as number);
      const [firstIn, firstOut, secondIn, secondOut] = tuple;
      tuples.set(tuple.join("|"), { firstIn, firstOut, secondIn, secondOut });
    }
  }
  const codes = new Map<string, number>();
  const predicates = [...tuples.values()];
  for (let offset = 0; offset < predicates.length; offset += 250) {
    // The permanent company-independent number is resolved only after each
    // source and selected employee has been authorized.
    const rows = await prisma.globalShiftCatalogEntry.findMany({
      where: { OR: predicates.slice(offset, offset + 250) },
      select: { code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true },
    });
    for (const row of rows) codes.set([row.firstIn, row.firstOut, row.secondIn, row.secondOut].join("|"), row.code);
  }
  return { codes, registered: await registeredValidatorClocks(geometry, "EXPORT") };
}

async function buildExportRows(actor: EscalaActor, month: number, year: number, selections: readonly TurnoExportSelection[]) {
  const selected = await selectedWorkspaces(actor, month, year, selections);
  const { codes, registered } = await catalogCodeMap(selected);
  const fpre113 = await readLatestFpre113Confirmation(actor.tenantId);
  const rows: TurnoTxtRow[] = [];
  const omissions: TurnoExportOmissionDto[] = [];
  const seenRegistrations = new Set<string>();

  for (const { workspace, selection, absentIds } of selected) {
    const input = turnoExportPeriodInput(workspace.input);
    const references = indexEmployeeReferenceShifts(input);
    const { dates, shifts } = references;
    const people = input.employees.filter(person => dates.some(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil)))
      .sort((a, b) => a.registration.localeCompare(b.registration) || a.id.localeCompare(b.id));
    const choices = new Map(selection.employees.map(choice => [choice.employeeId, choice.localShiftId]));

    for (const person of people) {
      if (absentIds.has(person.id)) {
        if (choices.has(person.id)) omissions.push(omission(workspace.id, person.id, person.registration, "ABSENT"));
        continue;
      }
      const mode = effectiveScheduleMode(person);
      const localShiftId = choices.get(person.id);
      if (!localShiftId) {
        omissions.push(omission(workspace.id, person.id, person.registration, mode === "UNTIMED" ? "UNTIMED" : "NO_REFERENCE"));
        continue;
      }
      if (/[,"\u2028\u2029\p{Cc}]/u.test(person.registration)) {
        throw new EscalaError(422, "TURNO_REGISTRATION_UNSUPPORTED", "A matrícula contém delimitador ou caractere de controle. Corrija o valor na origem antes de gerar o TXT.");
      }
      if (person.registration) {
        if (seenRegistrations.has(person.registration)) {
          throw new EscalaError(409, "TURNO_EXPORT_BLOCKED", "Matrícula repetida. Corrija a origem ou retire explicitamente as pessoas da seleção.");
        }
        seenRegistrations.add(person.registration);
      }
      if (mode === "MISSING") {
        omissions.push(omission(workspace.id, person.id, person.registration, "MISSING"));
        continue;
      }
      if (mode === "UNTIMED") {
        omissions.push(omission(workspace.id, person.id, person.registration, "UNTIMED"));
        continue;
      }
      const shift = shifts.get(localShiftId);
      const activeDates = dates.filter(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil));
      const work = references.work(person);
      if (!shift || !effectiveReferenceChoices(person, activeDates, work, shifts).some(choice => choice.shiftId === localShiftId)) {
        omissions.push(omission(workspace.id, person.id, person.registration, "NO_REFERENCE"));
        continue;
      }
      if (hasConflictingWorkedClocks(work, shifts)) {
        omissions.push(omission(workspace.id, person.id, person.registration, "DIVERGENT_WORK_CLOCKS"));
        continue;
      }
      const markings = markingsFromShift(shift);
      if (!markings.ok) {
        omissions.push(omission(workspace.id, person.id, person.registration, (markings.reason as TurnoUnrepresentableReason)));
        continue;
      }
      if (registered.has(markingKey(markings.markings))) {
        omissions.push(omission(workspace.id, person.id, person.registration, "ALREADY_IN_JOURNEY_VALIDATOR"));
        continue;
      }
      const tuple = markings.markings.map(value => (clockMinutes(value) as number)).join("|");
      const code = codes.get(tuple);
      if (!code) {
        const reason = needsReducedClockReview(person, markings.markings) ? "REDUCED_CLOCK_REVIEW" : "CATALOG_REQUIRED";
        omissions.push(omission(workspace.id, person.id, person.registration, reason));
        continue;
      }
      const catalogConfirmed = fpre113?.markingsByCode.get(code) === markings.markings.join(" ");
      rows.push({ registration: person.registration, code, markings: markings.markings,
        ...(catalogConfirmed ? { catalogConfirmed: true as const } : {}) });
    }
  }
  return { rows, omissions, selected, fpre113Id: fpre113?.id };
}

export async function createTurnoExportManifest(actor: EscalaActor, request: TurnoExportManifestRequest): Promise<TurnoExportManifestDto> {
  const stamp = await turnoCatalogStamp(actor);
  const { rows, omissions, selected } = await buildExportRows(actor, request.month, request.year, request.selections);
  const selections = selected.map(({ workspace, selection }) => ({
    workspaceId: workspace.id,
    revision: workspace.revision,
    employees: [...selection.employees].sort((a, b) => a.employeeId.localeCompare(b.employeeId)),
  }));
  const payload: TurnoManifestPayload = {
    version: 1,
    month: request.month,
    year: request.year,
    selections,
    rowsHash: hashRows(rows),
  };
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const manifestId = await storeTurnoManifest(actor, payload, expiresAt, stamp);
  return {
    manifestId,
    expiresAt: expiresAt.toISOString(),
    month: request.month,
    year: request.year,
    rowCount: rows.length,
    omissions,
    formats: ["TXT1", "TXT2"],
  };
}

export async function downloadTurnoExport(actor: EscalaActor, manifestId: string, format: TurnoExportFormat, acceptOmissions: boolean) {
  const payload = await readTurnoManifest(actor, manifestId);
  // Read before resolving the bytes: if the local catalog is used, it must
  // Already be sealed. A file using only external reference codes never seals it.
  const sealed = await isTurnoCatalogSealed();
  const requireSeal = () => {
    if (!sealed) throw new EscalaError(409, "TURNO_CATALOG_PREPARATION", "Fixe a numeração ao conferir a seleção da primeira emissão.");
  };
  if (payload.version === 2) {
    const { issue, usesGlobalCodes, ...result } = await downloadTurnoSelection(actor, payload, format, acceptOmissions);
    if (usesGlobalCodes) requireSeal();
    const usedOnly = payload.request.mode !== "CATALOG" || payload.request.scope === "USED";
    if (issue) await admitTurnoFile(actor, usedOnly, { ...issue, usesGlobalCodes });
    else {
      if (usesGlobalCodes) await admitTurnoFile(actor, usedOnly);
      await requireEscalaCapability(actor, "export.integration");
    }
    return result;
  }
  requireSeal();
  if (format !== "TXT1" && format !== "TXT2") {
    throw new EscalaError(400, "TURNO_FORMAT_FORBIDDEN", "Confira a seleção atual para gerar este formato.");
  }
  const referenceStamp = format === "TXT2" ? await turnoFileReferenceStamp(actor) : undefined;
  const { rows, omissions, selected, fpre113Id } = await buildExportRows(actor, payload.month, payload.year, payload.selections);
  if (hashRows(rows) !== payload.rowsHash) throw new EscalaError(409, "TURNO_MANIFEST_STALE", "O recorte da exportação mudou. Gere uma nova prévia.");
  if (rows.length === 0) throw new EscalaError(409, "TURNO_EXPORT_EMPTY", "Não há horários válidos para exportar.");
  if (omissions.length > 0 && !acceptOmissions) throw new EscalaError(409, "TURNO_EXPORT_OMISSIONS", "Revise os horários omitidos e confirme explicitamente para baixar o arquivo.");
  const bytes = renderTurnoTxt(format, rows);
  if (!bytes.length) throw new EscalaError(409, "TURNO_EXPORT_EMPTY", "Os horários da seleção já foram confirmados na folha.");
  await requireEscalaCapability(actor, "export.integration");
  if (referenceStamp !== undefined) await admitTurnoFile(actor, true, {
    format: "CADASTRO", lines: turnoIssueLines("CADASTRO", rows, actor.tenantId),
    sources: payload.selections, fpre113Id, referenceStamp, usesGlobalCodes: true,
  });
  else await admitTurnoFile(actor, true);
  return {
    bytes,
    omissions,
    month: payload.month,
    year: payload.year,
    periodSuffix: turnoPayrollFileSuffix(selected.map(({ workspace }) => isPayrollPeriod(workspace.input))),
  };
}

