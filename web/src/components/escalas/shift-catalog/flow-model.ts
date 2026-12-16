import { isAdministrativeEscalaSector } from "@/lib/escalas/eligibility";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoCatalogEntryDto } from "@/lib/escalas/shift-catalog/contracts";
import type { TurnoFlowFilters, TurnoSelectionManifestDto, TurnoSelectionManifestRequest } from "@/lib/escalas/shift-catalog/flow-contracts";
import { compileTurnoFlowFilters, TURNO_CATALOG_EXPORT_FORMATS, TURNO_EMPLOYEE_EXPORT_FORMATS, turnoSelectionManifestSchema } from "@/lib/escalas/shift-catalog/flow-contracts";
import { effectiveReferenceChoices, indexEmployeeReferenceShifts } from "@/lib/escalas/shift-catalog/reference-choices";
import { turnoExportPeriodInput, turnoExportRosterAbsenceIds, turnoExportToday } from "@/lib/escalas/shift-catalog/export-period";
import { hasConflictingWorkedClocks } from "@/lib/escalas/shift-catalog/export-clock-integrity";
import { clockMinutes, isTurnoCatalogFileRow, isValidatorIntegrationCode, markingKey, markingsFromShift, renderTurnoTxt, supportsTurnoVinculos, type TurnoExportFormat } from "@/lib/escalas/shift-catalog/domain";
import { planPeriod } from "../plan-selector";

export const personKey = (value: { workspaceId: string; employeeId: string }) => JSON.stringify([value.workspaceId, value.employeeId]);
export const sectorKey = (value: { workspaceId: string; value: string }) => JSON.stringify([value.workspaceId, value.value]);
export const emptyFilters = (): TurnoFlowFilters => ({ branchCodes: [], employeeKeys: [], sectors: [], catalogCodes: [], registrations: [] });
function validPayrollCodeText(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4,10}$/.test(value)) return false;
  const code = Number(value);
  return code > 0 && code <= 2_147_483_647 && String(code).padStart(4, "0") === value;
}
function validClockRow(value: unknown): value is Pick<TurnoCatalogEntryDto, "code" | "markings"> {
  return Boolean(value && typeof value === "object" && "code" in value && typeof value.code === "number" && Number.isInteger(value.code)
    && ("fromValidator" in value ? value.fromValidator === true && isValidatorIntegrationCode(value.code) : value.code >= 1500 && value.code <= 2_147_483_647)
    && "markings" in value && Array.isArray(value.markings) && value.markings.length === 4 && value.markings.every((mark: unknown) => typeof mark === "string" && clockMinutes(mark) !== null));
}
export function validCatalogEntry(value: unknown): value is TurnoCatalogEntryDto {
  return validClockRow(value) && !("fromValidator" in value) && "name" in value && typeof value.name === "string";
}

/** Keep the accepted prefix untouched whenever any definition on the next page is invalid. */
export function appendConsultedCatalogPage(catalogue: TurnoCatalogEntryDto[], seen: Set<number>, entries: unknown, cursor: number) {
  const invalidList = () => new Error("A lista de turnos não foi confirmada. Consulte novamente.");
  if (!Array.isArray(entries)) throw invalidList();
  const pageCodes = new Set<number>();
  const validEntries: TurnoCatalogEntryDto[] = [];
  for (const entry of entries) {
    if (!validCatalogEntry(entry) || entry.code <= cursor || pageCodes.has(entry.code)) throw invalidList();
    pageCodes.add(entry.code); validEntries.push(entry);
  }
  if ([...pageCodes].some(code => seen.has(code))) throw new Error("A paginação do catálogo mudou. Consulte novamente.");
  for (const entry of validEntries) { seen.add(entry.code); catalogue.push(entry); }
}

type PersonReference = { shiftId: string; label: string; source: "BASE" | "MANUAL" | "WORK"; code: number | null; problem: string | null };
export type FlowPerson = { key: string; workspaceId: string; employeeId: string; branchCode: string; branchName: string; name: string; registration: string; sector: string; references: PersonReference[]; referenceProblem: "MISSING" | "UNTIMED" | "NO_REFERENCE"; conflictingWork?: boolean };

export function flowPeople(workspaces: readonly EscalaWorkspace[], entries: readonly TurnoCatalogEntryDto[], today = turnoExportToday()): FlowPerson[] {
  const codes = new Map(entries.map(entry => [markingKey(entry.markings), entry.code]));
  return workspaces.flatMap(workspace => {
    const input = turnoExportPeriodInput(workspace.input);
    const index = indexEmployeeReferenceShifts(input);
    const absent = turnoExportRosterAbsenceIds(input, today);
    const { branch } = planPeriod(workspace);
    return input.employees.flatMap(person => {
      if (isAdministrativeEscalaSector(person.sector) || absent.has(person.id)) return [];
      const dates = index.activeDates(person);
      if (!dates.length) return [];
      const work = index.work(person);
      const references = effectiveReferenceChoices(person, dates, work, index.shifts).map(choice => {
        const shift = index.shifts.get(choice.shiftId);
        const marks = shift && markingsFromShift(shift);
        return { ...choice, code: marks?.ok ? codes.get(markingKey(marks.markings)) ?? null : null, problem: marks?.ok ? null : marks?.reason ?? "STALE_REFERENCE" };
      });
      return [{ key: personKey({ workspaceId: workspace.id, employeeId: person.id }), workspaceId: workspace.id, employeeId: person.id,
        branchCode: branch, branchName: workspace.input.branchName, name: person.name, registration: person.registration, sector: person.sector, references,
        conflictingWork: hasConflictingWorkedClocks(work, index.shifts),
        referenceProblem: person.scheduleMode === "MISSING" ? "MISSING" as const : person.scheduleMode === "UNTIMED" ? "UNTIMED" as const : "NO_REFERENCE" as const }];
    });
  }).sort((a, b) => a.branchCode.localeCompare(b.branchCode) || a.name.localeCompare(b.name, "pt-BR") || a.key.localeCompare(b.key));
}

export function filterPeople(people: readonly FlowPerson[], filters: TurnoFlowFilters): FlowPerson[] {
  const filter = compileTurnoFlowFilters(filters);
  return people.filter(person => filter.matchesPerson(person, person.branchCode, person.sector, person.registration)
    && (!filter.hasCodeFilter || person.references.some(reference => filter.matchesCode(reference.code))));
}

export function filteredCatalog(entries: readonly TurnoCatalogEntryDto[], people: readonly FlowPerson[], filters: TurnoFlowFilters, scope: "ALL" | "USED"): TurnoCatalogEntryDto[] {
  const catalogCodes = new Set(filters.catalogCodes);
  const used = scope === "USED" ? new Set(filterPeople(people, filters).flatMap(person =>
    person.references.flatMap(ref => ref.code === null ? [] : [ref.code]))) : undefined;
  return entries.filter(entry => (used ? used.has(entry.code) : !entry.archived) && (!catalogCodes.size || catalogCodes.has(entry.code)));
}

export function intersectSelection(selected: readonly string[], available: readonly string[]): string[] {
  const known = new Set(available); return selected.filter(key => known.has(key));
}

export function chosenReference(person: FlowPerson, choices: Readonly<Record<string, string>>, filters: TurnoFlowFilters): string | null {
  if (person.conflictingWork) return null;
  const id = person.references.length === 1 ? person.references[0].shiftId : choices[person.key];
  const ref = person.references.find(item => item.shiftId === id);
  return ref && (!filters.catalogCodes.length || ref.code !== null && filters.catalogCodes.includes(ref.code)) ? ref.shiftId : null;
}

export function selectionRequest(mode: "CATALOG" | "EMPLOYEES", scope: "ALL" | "USED", period: string, workspaces: readonly EscalaWorkspace[], entries: readonly TurnoCatalogEntryDto[], filters: TurnoFlowFilters, selected: readonly string[], choices: Readonly<Record<string, string>>): TurnoSelectionManifestRequest {
  const sources = mode === "CATALOG" && scope === "ALL" ? [] : workspaces.map(item => ({ workspaceId: item.id, revision: item.revision }));
  const base = { selectionVersion: 2 as const, year: Number(period.slice(0, 4)), month: Number(period.slice(5)), filters, sources };
  let request: TurnoSelectionManifestRequest;
  if (mode === "CATALOG") {
    const people = scope === "USED" ? flowPeople(workspaces, entries) : [];
    const valid = new Set(filteredCatalog(entries, people, filters, scope).map(item => String(item.code)));
    if (selected.some(key => !valid.has(key))) throw new Error("A seleção de turnos mudou. Confira os filtros novamente.");
    request = { ...base, mode, scope, codes: selected.map(Number) };
  } else {
    const people = new Map(filterPeople(flowPeople(workspaces, entries), filters).map(person => [person.key, person]));
    const selectedPeople = selected.map(key => people.get(key));
    if (selectedPeople.some(person => !person)) throw new Error("Uma pessoa selecionada não pertence mais ao recorte. Confira novamente.");
    request = { ...base, mode, members: selectedPeople.flatMap(person => person ? [{ workspaceId: person.workspaceId, employeeId: person.employeeId, localShiftId: chosenReference(person, choices, filters) }] : []) };
  }
  const parsed = turnoSelectionManifestSchema.safeParse(request);
  if (!parsed.success) throw new Error("Selecione itens válidos e respeite os limites: até 50 fontes, 250 pessoas por fonte, 1.000 pessoas ou 5.000 códigos por arquivo.");
  if (new TextEncoder().encode(JSON.stringify(parsed.data)).length > 512 * 1024) throw new Error("A seleção excede o tamanho aceito para uma conferência. Reduza o recorte e tente novamente.");
  return parsed.data;
}

export function intentKey(request: TurnoSelectionManifestRequest): string {
  const sorted = <T>(values: readonly T[]) => [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const filters = { branchCodes: sorted(request.filters.branchCodes), employeeKeys: sorted(request.filters.employeeKeys.map(({ workspaceId, employeeId }) => ({ workspaceId, employeeId }))), sectors: sorted(request.filters.sectors.map(({ workspaceId, value }) => ({ workspaceId, value }))), catalogCodes: sorted(request.filters.catalogCodes), registrations: sorted(request.filters.registrations) };
  return JSON.stringify({ selectionVersion: 2, mode: request.mode, scope: request.mode === "CATALOG" ? request.scope : null, year: request.year, month: request.month, sources: sorted(request.sources.map(({ workspaceId, revision }) => ({ workspaceId, revision }))), filters,
    selection: request.mode === "CATALOG" ? sorted(request.codes) : sorted(request.members.map(({ workspaceId, employeeId, localShiftId }) => ({ workspaceId, employeeId, localShiftId }))) });
}

export function isCurrentTurnoReview(manifest: Pick<TurnoSelectionManifestDto, "expiresAt">, now = Date.now()): boolean {
  return Date.parse(manifest.expiresAt) > now;
}

export function confirmManifest(manifest: TurnoSelectionManifestDto, request: TurnoSelectionManifestRequest, catalogue?: readonly TurnoCatalogEntryDto[]): TurnoSelectionManifestDto {
  const context = turnoSelectionManifestSchema.safeParse(manifest?.context);
  if (!context.success || manifest.selectionVersion !== 2 || manifest.mode !== request.mode || intentKey(context.data) !== intentKey(request)
    || typeof manifest.manifestId !== "string" || !manifest.manifestId || typeof manifest.selectionDigest !== "string" || !manifest.selectionDigest.trim() || !isCurrentTurnoReview(manifest)
    || !Array.isArray(manifest.rows) || !Array.isArray(manifest.omissions) || !Array.isArray(manifest.blockers) || !Array.isArray(manifest.formats)
    || manifest.counts?.selected !== (request.mode === "CATALOG" ? request.codes.length : request.members.length)) throw new Error("A conferência recebida não corresponde à seleção atual. Confira novamente.");
  const expectedFormats = request.mode === "CATALOG" ? TURNO_CATALOG_EXPORT_FORMATS : TURNO_EMPLOYEE_EXPORT_FORMATS;
  if (JSON.stringify(manifest.formats) !== JSON.stringify(expectedFormats)) throw new Error("Os formatos da conferência não foram confirmados.");
  const countKeys = ["found", "selected", "includedEmployees", "includedCodes", "txt1Lines", "txt2Lines", "omitted", "blockers"] as const;
  if (countKeys.some(key => !Number.isInteger(manifest.counts[key]) || manifest.counts[key] < 0) || manifest.counts.found < manifest.counts.selected
    || manifest.omissions.some(item => !item || typeof item.workspaceId !== "string" || typeof item.employeeId !== "string" || typeof item.registration !== "string" || !Object.hasOwn(omissionLabels, item.reason))
    || manifest.blockers.some(item => item?.reason !== "DUPLICATE_REGISTRATION" || !Array.isArray(item.members) || !item.members.length || typeof item.message !== "string" || item.members.some(member => typeof member?.workspaceId !== "string" || typeof member.employeeId !== "string"))) throw new Error("As pendências e quantidades da conferência não foram confirmadas.");
  const tupleByCode = new Map<number, string>();
  const catalogueByCode = new Map<number, TurnoCatalogEntryDto>();
  for (const entry of catalogue ?? []) if (!catalogueByCode.has(entry.code)) catalogueByCode.set(entry.code, entry);
  for (const row of manifest.rows) {
    if (!validClockRow(row) || manifest.mode === "CATALOG" && !validCatalogEntry(row)) throw new Error("A conferência contém uma linha de turno inválida.");
    if ("previous" in row && row.previous !== undefined) {
      const previous = row.previous;
      if (!previous || !validPayrollCodeText(previous.code) || !Array.isArray(previous.clocks)
        || previous.clocks.length < 1 || previous.clocks.length > 2
        || previous.clocks.some(clock => !Array.isArray(clock) || clock.length !== 4
          || clock.some(mark => typeof mark !== "string" || clockMinutes(mark) === null))) {
        throw new Error("Não foi possível confirmar o horário anterior da folha.");
      }
    }
    const tuple = markingKey(row.markings), known = catalogueByCode.get(row.code);
    if (tupleByCode.has(row.code) && tupleByCode.get(row.code) !== tuple
      || catalogue && !("fromValidator" in row) && (!known || markingKey(known.markings) !== tuple)) throw new Error("Um código da conferência não corresponde às marcações consultadas. Atualize e confira novamente.");
    tupleByCode.set(row.code, tuple);
  }
  const codes = new Set(manifest.rows.map(row => row.code));
  const localRows = manifest.rows.filter(row => !("fromValidator" in row));
  const definitions = manifest.mode === "CATALOG" ? manifest.rows : manifest.rows.filter(isTurnoCatalogFileRow);
  const omittedCodes = manifest.mode === "CATALOG" ? manifest.omittedCatalogCodes ?? [] : [];
  if (!Array.isArray(omittedCodes) || manifest.counts.includedCodes !== codes.size || manifest.counts.txt2Lines !== new Set(definitions.map(row => row.code)).size
    || manifest.counts.omitted !== manifest.omissions.length + omittedCodes.length || manifest.counts.blockers !== manifest.blockers.length) throw new Error("As quantidades da conferência não foram confirmadas.");
  if (manifest.mode === "CATALOG") {
    const represented = [...codes, ...omittedCodes];
    const requestedCodes = new Set(request.mode === "CATALOG" ? request.codes : []);
    if (request.mode !== "CATALOG" || manifest.counts.txt1Lines !== 0 || manifest.counts.includedEmployees !== 0
      || codes.size !== manifest.rows.length || new Set(represented).size !== represented.length
      || represented.length !== requestedCodes.size || represented.some(code => !requestedCodes.has(code))) throw new Error("As definições da conferência não correspondem à seleção.");
  } else {
    if (request.mode !== "EMPLOYEES" || manifest.counts.txt1Lines !== localRows.length || manifest.counts.includedEmployees !== manifest.rows.length) throw new Error("As pessoas da conferência não foram confirmadas.");
    const members = new Map(request.members.map(member => [personKey(member), member]));
    const unchanged = manifest.unchanged ?? [];
    if (!Array.isArray(unchanged) || unchanged.some(item => typeof item?.workspaceId !== "string"
      || typeof item.employeeId !== "string" || typeof item.registration !== "string" || !item.registration
      || !validPayrollCodeText(item.code))) {
      throw new Error("Não foi possível confirmar os horários sem mudança.");
    }
    const rowKeys = manifest.rows.map(personKey), otherKeys = new Set(manifest.omissions.map(personKey));
    const unchangedKeys = unchanged.map(personKey), unchangedSet = new Set(unchangedKeys);
    for (const blocker of manifest.blockers) for (const member of blocker.members) otherKeys.add(personKey(member));
    const represented = new Set([...rowKeys, ...otherKeys, ...unchangedKeys]);
    if (represented.size !== members.size || [...represented].some(key => !members.has(key)) || new Set(rowKeys).size !== rowKeys.length
      || unchangedSet.size !== unchanged.length || [...unchangedSet].some(key => otherKeys.has(key))
      || rowKeys.some(key => otherKeys.has(key) || unchangedSet.has(key))
      || new Set(manifest.rows.map(row => row.registration)).size !== manifest.rows.length || manifest.rows.some(row => !row.registration || typeof row.branchCode !== "string" || !row.branchCode.trim()
        || members.get(personKey(row))?.localShiftId !== row.localShiftId)) throw new Error("A conferência incluiu ou retirou pessoas fora da seleção ou contém matrícula duplicada.");
  }
  return manifest;
}

export function expectedBytes(manifest: TurnoSelectionManifestDto, format: TurnoExportFormat): Uint8Array {
  if (!manifest.formats.some(value => value === format)) throw new Error("Este formato não pertence à conferência.");
  return renderTurnoTxt(format, manifest.mode === "EMPLOYEES" ? manifest.rows : manifest.rows.map(row => ({ ...row, registration: "" })));
}

/** The confirmed counts decide availability; render bytes only when preparing a file. */
export function hasTurnoFileLines(manifest: TurnoSelectionManifestDto, format: TurnoExportFormat): boolean {
  if (!manifest.formats.some(value => value === format)) return false;
  if (format === "VINCULOS") return manifest.mode === "EMPLOYEES" && manifest.rows.length > 0 && supportsTurnoVinculos(manifest.rows);
  return (format === "TXT1" ? manifest.counts.txt1Lines : manifest.counts.txt2Lines) > 0;
}

export const omissionLabels: Record<string, string> = { NO_REFERENCE: "Sem referência selecionada", MISSING: "Horário não informado", UNTIMED: "Sem horário fixo", ABSENT: "Colaborador afastado", CATALOG_REQUIRED: "Turno ainda não cadastrado", ALREADY_IN_JOURNEY_VALIDATOR: "Horário reduzido já cadastrado no Validador de Jornadas", ZERO_MARKINGS: "Marcações zeradas", PARTIAL: "Horário incompleto", OVERNIGHT: "Horário no dia seguinte: formato não comporta", PAID_BREAK: "Pausa remunerada: formato não comporta", TOO_MANY_PERIODS: "Mais períodos que o formato aceita", DUPLICATE_REGISTRATION: "Matrícula duplicada", REGISTRATION_MISSING: "Matrícula não informada", STALE_REFERENCE: "Referência indisponível nesta revisão", AMBIGUOUS_REFERENCE: "Escolha uma das referências",
  DIVERGENT_WORK_CLOCKS: "Foram usados horários diferentes no período. O arquivo não tem datas para indicar quando cada horário vale.",
  REDUCED_CLOCK_REVIEW: "Jornada parcial da equipe importada. Confira o código da folha em Escalas antes de exportar.",
  PAYROLL_BASELINE_UNAVAILABLE: "Sem referência anterior confiável. Confira o horário e o código no FPRE136 atualizado.",
  PAYROLL_BASELINE_CONFLICT: "O mesmo código tem marcações diferentes na folha e na escala. Confira o cadastro antes de exportar.",
  VALIDATOR_CODE_CONFLICT: "O código da folha não corresponde ao horário salvo em Escalas. Confira a referência antes de exportar." };
