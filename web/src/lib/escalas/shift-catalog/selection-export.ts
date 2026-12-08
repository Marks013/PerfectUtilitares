import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getEscala } from "../service";
import { requireEscalaCapability, type EscalaActor } from "../access";
import { EscalaError } from "../errors";
import { canonicalBranchCode } from "../branch-code";
import { effectiveScheduleMode } from "../fpre136-schedule";
import { isAdministrativeEscalaSector } from "../eligibility";
import { stableEscalaJson } from "../operational-input-policy";
import type { EscalaAssignment, EscalaEmployee } from "../types";
import { isPayrollPeriod } from "../planning-calendar";
import { turnoExportCompetence, turnoExportPeriodInput, turnoExportRosterAbsenceIds, turnoExportToday } from "./export-period";
import { currentTurnoWorkforce } from "./export-workforce";
import { hasConflictingWorkedClocks, importedPayrollComparison, matchesImportedClockMarks, needsReducedClockReview } from "./export-clock-integrity";
import { effectiveReferenceChoices, indexEmployeeReferenceShifts } from "./reference-choices";
import { registeredValidatorClocks } from "./validator-registered-clocks";
import { clockMinutes, compareTurnoEmployeeRows, isValidatorIntegrationCode, markingKey, markingsFromShift, minutesClock, renderTurnoTxt, supportsTurnoVinculos, type TurnoExportFormat } from "./domain";
import type { TurnoCatalogEntryDto } from "./contracts";
import { isTurnoCatalogSealed, readTurnoManifest, storeTurnoManifest, turnoCatalogStamp } from "./catalog";
import { TURNO_CATALOG_EXPORT_FORMATS, TURNO_EMPLOYEE_EXPORT_FORMATS, turnoPayrollFileSuffix, turnoSelectionManifestSchema, type TurnoSelectionManifestRequest, type TurnoSelectionManifestDto,
  type TurnoFlowPersonKey, type TurnoSelectionOmission, type TurnoEmployeeExportLine, type TurnoSelectionBlocker, type TurnoUnchangedEmployee } from "./flow-contracts";

export type TurnoSelectionPayload = { version: 2; request: TurnoSelectionManifestRequest; selectionDigest: string };
type Reference = { id: string; source: string; label: string; markings?: TurnoCatalogEntryDto["markings"];
  code?: number; assignedValidatorCode?: number; reason?: TurnoSelectionOmission["reason"] };
type Person = TurnoFlowPersonKey & { employee: EscalaEmployee; payroll: EscalaEmployee["sourceSchedule"];
  branchCode: string; references: Reference[]; absent: boolean; conflictingWork: boolean; workedDates: string[] };
const key = (value: TurnoFlowPersonKey) => JSON.stringify([value.workspaceId, value.employeeId]);
const compare = (left: unknown, right: unknown) => stableEscalaJson(left).localeCompare(stableEscalaJson(right));
const error = (code: string, message: string, status = 400): never => { throw new EscalaError(status, code, message); };

function normalize(value: TurnoSelectionManifestRequest): TurnoSelectionManifestRequest {
  const parsed = turnoSelectionManifestSchema.safeParse(value);
  if (!parsed.success) return error("TURNO_INVALID_SELECTION", "Confira a seleção, os filtros e os limites do arquivo.");
  const request = parsed.data;
  request.sources.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  request.filters = { branchCodes: [...new Set(request.filters.branchCodes.map(canonicalBranchCode))].sort(),
    employeeKeys: [...new Map(request.filters.employeeKeys.map(entry => [key(entry), entry])).values()].sort(compare),
    sectors: [...new Map(request.filters.sectors.map(entry => [stableEscalaJson(entry), entry])).values()].sort(compare),
    catalogCodes: [...new Set(request.filters.catalogCodes)].sort((a, b) => a - b),
    registrations: [...new Set(request.filters.registrations)].sort() };
  if (request.mode === "CATALOG") request.codes.sort((a, b) => a - b);
  else request.members.sort((a, b) => key(a).localeCompare(key(b)));
  return request;
}

function referenceChoices(index: ReturnType<typeof indexEmployeeReferenceShifts>, employee: EscalaEmployee, dates: string[], work: EscalaAssignment[]): Reference[] {
  const { shifts } = index;
  const choices = effectiveReferenceChoices(employee, dates, work, shifts);
  // Missing WORK IDs remain diagnostics; never fall back to a base reference when WORK exists.
  const associated = work.length ? work.flatMap(day => day.shiftId ? [day.shiftId] : [])
    : [...employee.shiftIds, ...(employee.manualShiftOverrides ?? []).filter(entry => dates.some(date => date >= entry.effectiveFrom && date <= entry.effectiveUntil)).map(entry => entry.shiftId)];
  const references: Reference[] = choices.map(choice => {
    const shift = shifts.get(choice.shiftId), result = shift && markingsFromShift(shift);
    return { id: choice.shiftId, source: choice.source, label: choice.label,
      ...(result?.ok ? { markings: result.markings } : { reason: result && !result.ok ? result.reason : "STALE_REFERENCE" }) };
  });
  for (const id of new Set(associated)) if (!shifts.has(id)) references.push({ id, source: work.length ? "WORK" : "BASE", label: "Referência indisponível", reason: "STALE_REFERENCE" });
  return references.sort((a, b) => a.id.localeCompare(b.id));
}

async function sourcePeople(actor: EscalaActor, request: TurnoSelectionManifestRequest) {
  const month = `${request.year}-${String(request.month).padStart(2, "0")}`;
  const people: Person[] = [], branches = new Set<string>();
  const payrollSources: boolean[] = [];
  const rawEmployeeKeys = new Set<string>(), administrativeKeys = new Set<string>();
  const today = turnoExportToday();
  let workforce: Awaited<ReturnType<typeof currentTurnoWorkforce>> | undefined;
  for (const source of request.sources) {
    const workspace = await getEscala(actor, source.workspaceId);
    if (workspace.revision !== source.revision) return error("TURNO_REVISION_CONFLICT", "O planejamento mudou. Confira a seleção novamente.", 409);
    const saved = workspace.input;
    const payroll = isPayrollPeriod(saved);
    if (turnoExportCompetence(saved) !== month)
      return error("TURNO_MONTH_MISMATCH", "A fonte não corresponde à competência selecionada.", 409);
    const branchCode = canonicalBranchCode(saved.branchCode);
    if (branches.has(branchCode)) return error("TURNO_DUPLICATE_BRANCH", "Selecione somente um planejamento por filial.");
    branches.add(branchCode);
    payrollSources.push(payroll);
    const input = turnoExportPeriodInput(saved);
    const index = indexEmployeeReferenceShifts(input);
    const dates = index.dates;
    const rosterAbsences = turnoExportRosterAbsenceIds(input, today);
    workforce ??= await currentTurnoWorkforce(actor, today);
    for (const employee of input.employees) {
      const employeeKey = key({ workspaceId: workspace.id, employeeId: employee.id });
      rawEmployeeKeys.add(employeeKey);
      if (isAdministrativeEscalaSector(employee.sector)) {
        administrativeKeys.add(employeeKey);
        continue;
      }
      const activeDates = dates.filter(date => date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil));
      if (!activeDates.length) continue;
      const projectedEmployee = { ...employee,
        manualShiftOverrides: employee.manualShiftOverrides?.filter(entry => activeDates.some(date => date >= entry.effectiveFrom && date <= entry.effectiveUntil)) };
      const absent = rosterAbsences.has(employee.id) || workforce.absent.has(employee.registration);
      const currentPerson = workforce.people.get(employee.registration);
      // Do not resend an old draft's link after a newer official import, transfer
      // or removal. Only a person absent from the registry can use a saved source.
      const payroll = !currentPerson ? employee.sourceSchedule
        : currentPerson.branchCode === branchCode && currentPerson.listed !== false
          && (!currentPerson.dismissedFrom || currentPerson.dismissedFrom > today)
          ? currentPerson.employee.sourceSchedule : undefined;
      const work = absent ? [] : index.work(projectedEmployee);
      people.push({ workspaceId: workspace.id, employeeId: employee.id, employee: projectedEmployee, payroll, branchCode, absent,
        workedDates: work.map(day => day.date),
        conflictingWork: hasConflictingWorkedClocks(work, index.shifts),
        references: absent ? [] : referenceChoices(index, projectedEmployee, activeDates, work) });
    }
  }
  return { people, rawEmployeeKeys, administrativeKeys, periodSuffix: turnoPayrollFileSuffix(payrollSources) };
}

async function catalogEntries(people: Person[], explicitCodes: number[], activeOnly: boolean) {
  const tuples = new Map<string, { firstIn: number; firstOut: number; secondIn: number; secondOut: number }>();
  for (const person of people) for (const reference of person.references) if (reference.markings) {
    const [firstIn, firstOut, secondIn, secondOut] = reference.markings.map(value => clockMinutes(value) as number);
    tuples.set(markingKey(reference.markings), { firstIn, firstOut, secondIn, secondOut });
  }
  const entries = new Map<number, TurnoCatalogEntryDto>();
  const predicates = [...tuples.values(), ...explicitCodes.map(code => ({ code }))];
  for (let offset = 0; offset < predicates.length; offset += 250) {
    const rows = await prisma.globalShiftCatalogEntry.findMany({ where: { ...(activeOnly ? { archivedAt: null } : {}), OR: predicates.slice(offset, offset + 250) },
      select: { code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true }, orderBy: { code: "asc" } });
    for (const row of rows) {
      if (row.firstOut <= row.firstIn || ((row.secondIn !== 0 || row.secondOut !== 0)
        && (row.secondIn < row.firstOut || row.secondOut <= row.secondIn))) {
        return error("TURNO_CATALOG_CORRUPT", "O catálogo contém períodos incompletos ou incompatíveis com o arquivo.", 409);
      }
      const marks = [row.firstIn, row.firstOut, row.secondIn, row.secondOut].map(minutesClock);
      if (marks.some(mark => mark === null)) return error("TURNO_CATALOG_CORRUPT", "O catálogo contém uma marcação inválida.", 409);
      const markings = marks as [string, string, string, string];
      entries.set(row.code, { code: row.code, markings, name: markings.join(" ") });
    }
  }
  const byTuple = new Map<string, TurnoCatalogEntryDto>();
  for (const entry of entries.values()) {
    const tuple = markingKey(entry.markings);
    if (byTuple.has(tuple) && byTuple.get(tuple)?.code !== entry.code) return error("TURNO_CATALOG_AMBIGUOUS", "Há códigos ambíguos para a mesma referência.", 409);
    byTuple.set(tuple, entry);
  }
  for (const person of people) for (const reference of person.references) if (reference.markings) {
    reference.code = byTuple.get(markingKey(reference.markings))?.code;
    if (!reference.code) reference.reason = "CATALOG_REQUIRED";
    const manual = person.employee.manualShiftOverrides?.filter(entry => entry.shiftId === reference.id) ?? [];
    const validatorCodes = new Set(manual.flatMap(entry => entry.catalogCode !== null && isValidatorIntegrationCode(entry.catalogCode) ? [entry.catalogCode] : []));
    if (validatorCodes.size > 1 || manual.some(entry => entry.catalogCode !== null && !isValidatorIntegrationCode(entry.catalogCode) && entry.catalogCode !== reference.code
      || markingKey(entry.markings) !== markingKey(reference.markings as TurnoCatalogEntryDto["markings"]))) {
      reference.reason = "STALE_REFERENCE"; reference.code = undefined;
    } else if (validatorCodes.size) {
      reference.assignedValidatorCode = [...validatorCodes][0];
    }
  }
  return entries;
}

function matchesPerson(person: Person, request: TurnoSelectionManifestRequest) {
  const filter = request.filters;
  return (!filter.branchCodes.length || filter.branchCodes.includes(person.branchCode))
    && (!filter.employeeKeys.length || filter.employeeKeys.some(entry => key(entry) === key(person)))
    && (!filter.sectors.length || filter.sectors.some(entry => entry.workspaceId === person.workspaceId && entry.value === person.employee.sector))
    && (!filter.registrations.length || filter.registrations.includes(person.employee.registration));
}
function matchesReference(reference: Reference, request: TurnoSelectionManifestRequest) {
  return !request.filters.catalogCodes.length || (reference.code !== undefined && !reference.reason && request.filters.catalogCodes.includes(reference.code));
}

async function selectionSnapshot(actor: EscalaActor, value: TurnoSelectionManifestRequest) {
  const request = normalize(value);
  await requireEscalaCapability(actor, "export.integration");
  const { people, rawEmployeeKeys, administrativeKeys, periodSuffix } = await sourcePeople(actor, request);
  if (request.mode === "EMPLOYEES") {
    if (request.members.some(member => !rawEmployeeKeys.has(key(member)))) {
      return error("TURNO_SELECTION_OUTSIDE_FILTER", "Uma pessoa não pertence às fontes, vínculos ou filtros conferidos.");
    }
    request.members = request.members.filter(member => !administrativeKeys.has(key(member)));
    if (!request.members.length) return error("TURNO_EXPORT_EMPTY", "Não há linhas válidas nesta seleção.", 409);
  }
  const { employeeKeys, sectors } = request.filters;
  const operationalEmployeeKeys = employeeKeys.filter(person => !administrativeKeys.has(key(person)));
  const operationalSectors = sectors.filter(sector => !isAdministrativeEscalaSector(sector.value));
  if ((employeeKeys.length && !operationalEmployeeKeys.length) || (sectors.length && !operationalSectors.length)) {
    return error("TURNO_SELECTION_OUTSIDE_FILTER", "Nenhuma pessoa do filtro pertence ao recorte operacional.");
  }
  request.filters = { ...request.filters, employeeKeys: operationalEmployeeKeys, sectors: operationalSectors };
  const entries = await catalogEntries(people, request.mode === "CATALOG" ? request.codes : [], request.mode === "CATALOG" && request.scope === "ALL");
  const selectedMemberKeys = new Set(request.mode === "EMPLOYEES" ? request.members.map(key) : []);
  const filtered = people.filter(person => matchesPerson(person, request)
    && (person.absent ? selectedMemberKeys.has(key(person))
      : !request.filters.catalogCodes.length || person.references.some(reference => matchesReference(reference, request))));
  const byKey = new Map(filtered.map(person => [key(person), person]));
  const selectedMarks = request.mode === "CATALOG"
    ? request.codes.flatMap(code => {
      const marks = entries.get(code)?.markings;
      return marks ? [marks] : [];
    })
    : request.members.flatMap(member => {
      const person = byKey.get(key(member));
      const marks = person?.references.find(reference => reference.id === member.localShiftId)?.markings;
      return marks ? [marks] : [];
    });
  const registered = await registeredValidatorClocks(selectedMarks, "EXPORT");
  const omissions: TurnoSelectionOmission[] = [], blockers: TurnoSelectionBlocker[] = [];
  const unchanged: TurnoUnchangedEmployee[] = [];
  const employeeRows: TurnoEmployeeExportLine[] = [], catalogRows: TurnoCatalogEntryDto[] = [];
  const omittedCatalogCodes: number[] = [];
  let found = 0;
  if (request.mode === "CATALOG") {
    const usedCodes = new Set(filtered.flatMap(person => person.references.filter(reference => !reference.reason && reference.code !== undefined && matchesReference(reference, request)).map(reference => reference.code as number)));
    const available = request.scope === "ALL" ? new Set(entries.keys()) : usedCodes;
    for (const selected of request.codes) {
      if (!available.has(selected) || (request.filters.catalogCodes.length && !request.filters.catalogCodes.includes(selected))) return error("TURNO_SELECTION_OUTSIDE_FILTER", "Um código não pertence ao recorte conferido.");
      const entry = entries.get(selected);
      if (!entry) return error("TURNO_NOT_FOUND", "O código não existe no catálogo de horários.", 404);
      if (registered.has(markingKey(entry.markings))) {
        omittedCatalogCodes.push(entry.code);
        continue;
      }
      catalogRows.push(entry);
    }
    if (request.scope === "ALL") found = await prisma.globalShiftCatalogEntry.count({ where: { archivedAt: null,
      ...(request.filters.catalogCodes.length ? { code: { in: request.filters.catalogCodes } } : {}) } });
    else found = usedCodes.size;
  } else {
    found = filtered.length;
    for (const member of request.members) {
      const person = byKey.get(key(member));
      if (!person) return error("TURNO_SELECTION_OUTSIDE_FILTER", "Uma pessoa não pertence às fontes, vínculos ou filtros conferidos.");
      const registration = person.employee.registration;
      if (person.absent) {
        omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, reason: "ABSENT" });
        continue;
      }
      if (/[,"\u2028\u2029\p{Cc}]/u.test(registration)) return error("TURNO_REGISTRATION_UNSUPPORTED", "Corrija a matrícula na origem antes de emitir o arquivo.", 422);
      const mode = effectiveScheduleMode(person.employee);
      const reference = member.localShiftId === null ? undefined : person.references.find(entry => entry.id === member.localShiftId);
      if (member.localShiftId !== null && (!reference || !matchesReference(reference, request))) return error("TURNO_SELECTION_OUTSIDE_FILTER", "A referência escolhida não pertence à pessoa e ao recorte conferido.");
      const validator = reference?.markings && registered.get(markingKey(reference.markings));
      const payrollPerson = { ...person.employee, sourceSchedule: person.payroll };
      const fromValidator = validator?.code !== undefined && reference?.markings !== undefined
        && (reference.assignedValidatorCode === undefined ? matchesImportedClockMarks(payrollPerson, reference.markings, person.workedDates)
          : reference.assignedValidatorCode === validator.code);
      const previous = importedPayrollComparison(payrollPerson, person.workedDates);
      const reason: TurnoSelectionOmission["reason"] | undefined = !registration ? "REGISTRATION_MISSING"
        : mode === "UNTIMED" ? "UNTIMED" : mode === "MISSING" ? "MISSING"
        : person.conflictingWork ? "DIVERGENT_WORK_CLOCKS"
        : reference?.reason === "STALE_REFERENCE" ? "STALE_REFERENCE"
        : validator?.conflict || reference?.assignedValidatorCode !== undefined && !fromValidator ? "VALIDATOR_CODE_CONFLICT"
        : validator ? (fromValidator ? undefined : "ALREADY_IN_JOURNEY_VALIDATOR")
        : reference?.reason === "CATALOG_REQUIRED" && !previous ? "PAYROLL_BASELINE_UNAVAILABLE"
        : reference?.reason === "CATALOG_REQUIRED" && reference.markings && needsReducedClockReview(payrollPerson, reference.markings) ? "REDUCED_CLOCK_REVIEW"
        : reference?.reason ?? (!reference ? (person.references.length > 1 ? "AMBIGUOUS_REFERENCE" : "NO_REFERENCE") : undefined);
      const code = fromValidator ? validator?.code : reference?.code;
      if (reason || !reference?.markings || code === undefined) {
        omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, reason: reason ?? "CATALOG_REQUIRED" });
      } else if (!previous) {
        omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, reason: "PAYROLL_BASELINE_UNAVAILABLE" });
      } else if (Number(previous.code) === code) {
        const selectedClock = markingKey(reference.markings);
        if (previous.clocks.every(clock => markingKey(clock) === selectedClock)) {
          unchanged.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, code: previous.code });
        } else {
          omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, reason: "PAYROLL_BASELINE_CONFLICT" });
        }
      } else employeeRows.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration, branchCode: person.branchCode,
        localShiftId: reference.id, code, markings: reference.markings, previous, ...(fromValidator ? { fromValidator: true as const,
          ...(validator.validatorCodeText ? { validatorCodeText: validator.validatorCodeText } : {}) } : {}) });
    }
    const registrations = new Map<string, TurnoFlowPersonKey[]>();
    for (const member of request.members) {
      const person = byKey.get(key(member));
      const registration = person?.absent ? undefined : person?.employee.registration;
      if (registration) registrations.set(registration, [...(registrations.get(registration) ?? []), { workspaceId: member.workspaceId, employeeId: member.employeeId }]);
    }
    for (const members of registrations.values()) if (members.length > 1) {
      blockers.push({ reason: "DUPLICATE_REGISTRATION", members, message: "Matrícula repetida. Corrija a origem ou retire explicitamente as pessoas da seleção." });
      for (const member of members) {
        const index = employeeRows.findIndex(row => key(row) === key(member));
        if (index >= 0) {
          const [row] = employeeRows.splice(index, 1);
          omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration: row.registration, reason: "DUPLICATE_REGISTRATION" });
        }
        const unchangedIndex = unchanged.findIndex(row => key(row) === key(member));
        if (unchangedIndex >= 0) {
          const [row] = unchanged.splice(unchangedIndex, 1);
          omissions.push({ workspaceId: member.workspaceId, employeeId: member.employeeId, registration: row.registration, reason: "DUPLICATE_REGISTRATION" });
        }
      }
    }
  }
  employeeRows.sort(compareTurnoEmployeeRows);
  omissions.sort((a, b) => key(a).localeCompare(key(b)));
  const rows = request.mode === "CATALOG" ? catalogRows : employeeRows;
  const includedCodes = new Set(rows.map(row => row.code)).size;
  const localRows = employeeRows.filter(row => !row.fromValidator);
  const counts = { found, selected: request.mode === "CATALOG" ? request.codes.length : request.members.length,
    includedEmployees: employeeRows.length, includedCodes, txt1Lines: localRows.length,
    txt2Lines: request.mode === "CATALOG" ? includedCodes : new Set(localRows.map(row => row.code)).size,
    omitted: omissions.length + omittedCatalogCodes.length, blockers: blockers.length };
  const selectedPeople = request.mode === "CATALOG" && request.scope === "USED" ? filtered
    : request.mode === "EMPLOYEES" ? people.filter(person => selectedMemberKeys.has(key(person))) : [];
  const snapshot = { request, rows, omissions, blockers, counts,
    ...(omittedCatalogCodes.length ? { omittedCatalogCodes } : {}),
    ...(request.mode === "EMPLOYEES" ? { unchanged } : {}),
    references: selectedPeople
      .map(person => ({ workspaceId: person.workspaceId, employeeId: person.employeeId, references: person.references })) };
  // Found is a navigation count, not part of the selected file. An unrelated catalog
  // addition must not invalidate an otherwise identical, explicit ALL selection.
  // Existing v2 manifests hash the scope and rows without the display branch.
  const digestRows = rows.map(row => "branchCode" in row ? { ...row, branchCode: undefined } : row);
  const selectionDigest = createHash("sha256").update(stableEscalaJson({ ...snapshot, rows: digestRows, counts: { ...counts, found: undefined } })).digest("hex");
  return { request, rows, unchanged, omissions, omittedCatalogCodes, blockers, counts, selectionDigest, periodSuffix };
}

export async function createTurnoSelectionManifest(actor: EscalaActor, value: TurnoSelectionManifestRequest,
  seal?: { reviewedDigest: string; acceptOmissions: boolean }): Promise<TurnoSelectionManifestDto> {
  const stamp = await turnoCatalogStamp(actor);
  const snapshot = await selectionSnapshot(actor, value);
  const usesGlobalCodes = snapshot.rows.some(row => !("fromValidator" in row));
  await requireEscalaCapability(actor, "export.integration");
  if (seal) {
    if (snapshot.selectionDigest !== seal.reviewedDigest) return error("TURNO_MANIFEST_STALE", "A seleção ou os códigos mudaram. Confira novamente antes de fixar a numeração.", 409);
    if (snapshot.request.mode === "CATALOG" && snapshot.request.scope === "ALL") {
      return error("TURNO_INITIAL_USED_ONLY", "Para a primeira emissão, selecione apenas turnos usados ou prepare o arquivo por colaborador.", 422);
    }
    if (snapshot.rows.length && !usesGlobalCodes) return error("TURNO_CATALOG_NOT_USED", "O arquivo contém apenas códigos da folha. Não há numeração de Escalas para fixar.", 422);
    if (snapshot.blockers.length || !snapshot.rows.length) return error("TURNO_EXPORT_BLOCKED", "Resolva os bloqueios e confira ao menos uma linha válida antes de fixar os códigos.", 409);
    if (snapshot.omissions.length && !seal.acceptOmissions) return error("TURNO_EXPORT_OMISSIONS", "Confira as omissões e confirme o arquivo parcial.", 409);
    if (snapshot.request.mode === "EMPLOYEES" && !supportsTurnoVinculos(snapshot.rows as TurnoEmployeeExportLine[])) {
      return error("TURNO_REGISTRATION_UNSUPPORTED", "Corrija as matrículas com ponto e vírgula antes de fixar os códigos.", 422);
    }
  }
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const manifestId = await storeTurnoManifest(actor, { version: 2, request: snapshot.request, selectionDigest: snapshot.selectionDigest }, expiresAt, stamp, Boolean(seal));
  const catalogPreparation = !seal && usesGlobalCodes && !await isTurnoCatalogSealed();
  await requireEscalaCapability(actor, "export.integration");
  const common = { selectionVersion: 2 as const, manifestId, expiresAt: expiresAt.toISOString(), selectionDigest: snapshot.selectionDigest,
    ...(snapshot.periodSuffix ? { periodSuffix: snapshot.periodSuffix } : {}),
    ...(catalogPreparation ? { catalogPreparation: true as const } : {}),
    counts: snapshot.counts, omissions: snapshot.omissions, blockers: snapshot.blockers };
  return snapshot.request.mode === "CATALOG"
    ? { ...common, mode: "CATALOG", context: snapshot.request, rows: snapshot.rows as TurnoCatalogEntryDto[],
      ...(snapshot.omittedCatalogCodes.length ? { omittedCatalogCodes: snapshot.omittedCatalogCodes } : {}), formats: TURNO_CATALOG_EXPORT_FORMATS }
    : { ...common, mode: "EMPLOYEES", context: snapshot.request, rows: snapshot.rows as TurnoEmployeeExportLine[],
      unchanged: snapshot.unchanged, formats: TURNO_EMPLOYEE_EXPORT_FORMATS };
}

export async function finalizeTurnoSelection(actor: EscalaActor, manifestId: string, acceptOmissions: boolean) {
  await requireEscalaCapability(actor, "export.integration");
  await requireEscalaCapability(actor, "settings.manage");
  const payload = await readTurnoManifest(actor, manifestId);
  if (payload.version !== 2) return error("TURNO_INITIAL_USED_ONLY", "Confira uma seleção atual por colaborador ou de turnos usados.", 422);
  return createTurnoSelectionManifest(actor, payload.request, { reviewedDigest: payload.selectionDigest, acceptOmissions });
}

export async function downloadTurnoSelection(actor: EscalaActor, payload: TurnoSelectionPayload, format: TurnoExportFormat, acceptOmissions: boolean) {
  const snapshot = await selectionSnapshot(actor, payload.request);
  if (snapshot.selectionDigest !== payload.selectionDigest) return error("TURNO_MANIFEST_STALE", "O recorte mudou. Confira a seleção novamente.", 409);
  if (snapshot.request.mode === "CATALOG" && !TURNO_CATALOG_EXPORT_FORMATS.some(allowed => allowed === format)) {
    return error("TURNO_FORMAT_FORBIDDEN", "Selecione os colaboradores no manifesto para preparar este formato.");
  }
  if (snapshot.blockers.length) return error("TURNO_EXPORT_BLOCKED", "Corrija as matrículas repetidas antes de preparar qualquer arquivo.", 409);
  if (!snapshot.rows.length) return error("TURNO_EXPORT_EMPTY", snapshot.unchanged.length && !snapshot.omissions.length
    ? "Os horários selecionados já correspondem à folha. Nenhum arquivo é necessário."
    : "Não há linhas válidas nesta seleção.", 409);
  if (snapshot.omissions.length && !acceptOmissions) return error("TURNO_EXPORT_OMISSIONS", "Confira as pessoas omitidas e confirme o arquivo parcial.", 409);
  const rows = snapshot.rows.map(row => ({ ...row, registration: "registration" in row ? row.registration : "" }));
  if (format === "VINCULOS" && !supportsTurnoVinculos(rows)) {
    return error("TURNO_REGISTRATION_UNSUPPORTED", "Corrija as matrículas com ponto e vírgula antes de preparar os vínculos.", 422);
  }
  const bytes = renderTurnoTxt(format, rows);
  if (!bytes.length) return error("TURNO_EXPORT_EMPTY", "Não há linhas neste formato. Os códigos da folha saem apenas no arquivo de vínculos.", 409);
  await requireEscalaCapability(actor, "export.integration");
  return { bytes, omissions: snapshot.omissions, month: snapshot.request.month, year: snapshot.request.year,
    periodSuffix: snapshot.periodSuffix, usesGlobalCodes: rows.some(row => !("fromValidator" in row)) };
}
