import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoCatalogEntryDto } from "@/lib/escalas/shift-catalog/contracts";
import * as turnoDomain from "@/lib/escalas/shift-catalog/domain";
import { turnoExportToday } from "@/lib/escalas/shift-catalog/export-period";
import type { TurnoSelectionManifestDto, TurnoSelectionManifestRequest } from "@/lib/escalas/shift-catalog/flow-contracts";
import { TURNO_CATALOG_EXPORT_FORMATS, TURNO_EMPLOYEE_EXPORT_FORMATS } from "@/lib/escalas/shift-catalog/flow-contracts";
import { newEmployee, newInput } from "../workspace-model";
import { ExportPreview } from "./export-preview";
import { appendConsultedCatalogPage, chosenReference, confirmManifest, emptyFilters, expectedBytes, filteredCatalog, filterPeople, flowPeople, hasTurnoFileLines, intentKey, intersectSelection, isCurrentTurnoReview, personKey, selectionRequest } from "./flow-model";

const entries: TurnoCatalogEntryDto[] = [
  { code: 1500, name: "08:00 12:00 14:00 18:24", markings: ["08:00", "12:00", "14:00", "18:24"] },
  { code: 1501, name: "09:00 13:00 15:00 19:24", markings: ["09:00", "13:00", "15:00", "19:24"] },
  { code: 1502, name: "07:00 11:00 13:00 17:24", markings: ["07:00", "11:00", "13:00", "17:24"] },
];
function workspace(id = "a", branchCode = "07"): EscalaWorkspace {
  const input = newInput(branchCode, "Centro", "2026-12", 42);
  input.shifts = [{ id: "s1", name: "Primeiro", segments: [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 840, kind: "BREAK" }, { start: 840, end: 1104, kind: "WORK" }] },
    { id: "s2", name: "Segundo", segments: [{ start: 540, end: 780, kind: "WORK" }, { start: 780, end: 900, kind: "BREAK" }, { start: 900, end: 1164, kind: "WORK" }] }];
  input.employees = [{ ...newEmployee(42, "s1"), id: "alice", name: "Alice", sector: "A", registration: "0007" }, { ...newEmployee(42, "s1"), id: "bob", name: "Bob", sector: "B", registration: "7" }];
  return { id, revision: 3, input, status: "DRAFT", canEdit: true, canPublish: true, updatedAt: "2026-11-14", validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: null } };
}
function catalogManifest(request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }>): TurnoSelectionManifestDto {
  return { selectionVersion: 2, mode: "CATALOG", manifestId: "manifest", selectionDigest: "a".repeat(64), expiresAt: new Date(Date.now() + 60000).toISOString(), context: request, formats: TURNO_CATALOG_EXPORT_FORMATS, rows: entries.filter(entry => request.codes.includes(entry.code)), omissions: [], blockers: [], counts: { found: 3, selected: request.codes.length, includedEmployees: 0, includedCodes: request.codes.length, txt1Lines: 0, txt2Lines: request.codes.length, omitted: 0, blockers: 0 } };
}

describe("materialized turn selection", () => {
  it("checks the accumulated index once per code without changing catalog order or definitions", () => {
    const all = Array.from({ length: 5000 }, (_, i) => ({ ...entries[i % entries.length], code: i + 1500 }));
    const catalogue: TurnoCatalogEntryDto[] = [], seen = new Set<number>();
    const indexLookups = vi.spyOn(seen, "has");
    for (let i = 0; i < all.length; i += 100) appendConsultedCatalogPage(catalogue, seen, all.slice(i, i + 100), i ? all[i - 1].code : 0);
    expect(indexLookups).toHaveBeenCalledTimes(5000);
    expect(catalogue).toEqual(all);
  });

  it("does not extend a previously accepted prefix on repeated or malformed rows", () => {
    const catalogue: TurnoCatalogEntryDto[] = [], seen = new Set<number>();
    appendConsultedCatalogPage(catalogue, seen, [entries[0]], 0);
    expect(() => appendConsultedCatalogPage(catalogue, seen, [entries[1], entries[0]], 1499)).toThrow(/paginação do catálogo mudou/);
    expect(() => appendConsultedCatalogPage(catalogue, seen, [entries[1], entries[1]], 1500)).toThrow(/lista de turnos não foi confirmada/);
    expect(() => appendConsultedCatalogPage(catalogue, seen, [entries[1], { ...entries[2], markings: ["--"] }], 1500)).toThrow(/lista de turnos não foi confirmada/);
    expect(catalogue).toEqual([entries[0]]);
    expect([...seen]).toEqual([1500]);
    appendConsultedCatalogPage(catalogue, seen, entries.slice(1), 1500);
    expect(catalogue).toEqual(entries);
  });

  it("reprojects daily absence on the São Paulo date boundary with unchanged source and catalog", () => {
    const plan = workspace(), sources = [plan];
    plan.input.assignments = [{ employeeId: "alice", date: "2026-12-15", kind: "ABSENCE" }];
    const before = turnoExportToday(new Date("2026-12-15T02:59:59.000Z"));
    const after = turnoExportToday(new Date("2026-12-15T03:00:00.000Z"));
    expect(flowPeople(sources, entries, before).map(person => person.employeeId)).toEqual(["alice", "bob"]);
    expect(flowPeople(sources, entries, after).map(person => person.employeeId)).toEqual(["bob"]);
  });
  it("omits fully absent roster staff and their exclusive used clocks", () => {
    const plan = workspace();
    plan.input.scheduleWorkbookDates = ["2026-12-13", "2026-12-14"];
    plan.input.employees[0].shiftIds = ["s2"];
    plan.input.assignments = plan.input.scheduleWorkbookDates.map(date => ({ employeeId: "alice", date, kind: "ABSENCE" }));
    const people = flowPeople([plan], entries);
    expect(people.map(person => person.employeeId)).toEqual(["bob"]);
    expect(filteredCatalog(entries, people, emptyFilters(), "USED").map(entry => entry.code)).toEqual([1500]);
    expect(filteredCatalog(entries, people, emptyFilters(), "ALL").map(entry => entry.code)).toEqual([1500, 1501, 1502]);
  });
  it("omits administrative staff from people, used clocks and stale selections", () => {
    const plan = workspace();
    const [administrative] = plan.input.employees;
    administrative.sector = " Afástados ";
    administrative.shiftIds = ["s2"];
    const people = flowPeople([plan], entries);
    expect(people.map(person => person.employeeId)).toEqual(["bob"]);
    expect(filteredCatalog(entries, people, emptyFilters(), "USED").map(entry => entry.code)).toEqual([1500]);
    const staleKey = personKey({ workspaceId: plan.id, employeeId: administrative.id });
    expect(() => selectionRequest("EMPLOYEES", "ALL", "2026-12", [plan], entries, emptyFilters(), [staleKey], {}))
      .toThrow("Uma pessoa selecionada não pertence mais ao recorte");
  });
  it("combines OR within a filter and AND on the same person, without borrowing another person's sector", () => {
    const people = flowPeople([workspace()], entries);
    expect(filterPeople(people, { ...emptyFilters(), sectors: [{ workspaceId: "a", value: "A" }, { workspaceId: "a", value: "B" }] })).toHaveLength(2);
    const filters = { ...emptyFilters(), employeeKeys: [{ workspaceId: "a", employeeId: "alice" }], sectors: [{ workspaceId: "a", value: "B" }], catalogCodes: [1500] };
    expect(filterPeople(people, filters)).toEqual([]);
    expect(filteredCatalog(entries, people, filters, "USED")).toEqual([]);
  });
  it("keeps zeros textual and separates identical person/sector identities across source branches", () => {
    const people = flowPeople([workspace(), workspace("b", "08")], entries);
    expect(filterPeople(people, { ...emptyFilters(), registrations: ["0007"] })).toHaveLength(2);
    expect(filterPeople(people, { ...emptyFilters(), registrations: ["7"], branchCodes: ["07"] }).map(person => person.employeeId)).toEqual(["bob"]);
    expect(filterPeople(people, { ...emptyFilters(), sectors: [{ workspaceId: "b", value: "A" }] }).map(person => person.workspaceId)).toEqual(["b"]);
  });
  it("exports an unassigned global definition in ALL and never invents a branch owner in USED", () => {
    const people = flowPeople([workspace()], entries);
    expect(filteredCatalog(entries, people, emptyFilters(), "ALL").map(entry => entry.code)).toEqual([1500, 1501, 1502]);
    expect(filteredCatalog(entries, people, emptyFilters(), "USED").map(entry => entry.code)).toEqual([1500]);
  });
  it("materializes only selected identities, preserving page selection and removing only incompatible members", () => {
    const selected = ["page1", "page2"];
    expect(intersectSelection(selected, ["page2", "other"])).toEqual(["page2"]);
    const people = flowPeople([workspace()], entries);
    const request = selectionRequest("EMPLOYEES", "ALL", "2026-12", [workspace()], entries, emptyFilters(), [people[1].key], {});
    expect(request.mode === "EMPLOYEES" && request.members).toEqual([{ workspaceId: "a", employeeId: "bob", localShiftId: "s1" }]);
    expect(() => selectionRequest("CATALOG", "ALL", "2026-12", [], entries, emptyFilters(), [], {})).toThrow();
    expect(() => selectionRequest("EMPLOYEES", "ALL", "2026-12", [workspace()], entries, emptyFilters(), ["foreign"], {})).toThrow();
  });
  it("never guesses an ambiguous reference, including when the visual turn filter leaves one candidate", () => {
    const plan = workspace(); plan.input.employees[0].shiftIds = ["s1", "s2"];
    const person = flowPeople([plan], entries)[0], filters = { ...emptyFilters(), catalogCodes: [1500] };
    expect(chosenReference(person, {}, filters)).toBeNull();
    expect(chosenReference(person, { [person.key]: "s1" }, filters)).toBe("s1");
    expect(chosenReference(person, { [person.key]: "s2" }, filters)).toBeNull();
  });
  it("keeps divergent worked clocks in the preview as an omission, even with an explicit choice", () => {
    const plan = workspace();
    plan.input.assignments = [
      { employeeId: "alice", date: "2026-12-14", kind: "WORK", shiftId: "s1" },
      { employeeId: "alice", date: "2026-12-15", kind: "WORK", shiftId: "s2" },
    ];
    const person = flowPeople([plan], entries)[0];
    expect(person.conflictingWork).toBe(true);
    const request = selectionRequest("EMPLOYEES", "ALL", "2026-12", [plan], entries, emptyFilters(), [person.key], { [person.key]: "s1" });
    expect(request.mode === "EMPLOYEES" && request.members).toEqual([{ workspaceId: "a", employeeId: "alice", localShiftId: null }]);
  });

  it("offers only references within the export month of a legacy week", () => {
    const plan = workspace();
    delete plan.input.visibleMonth;
    plan.input.startDate = "2026-12-28";
    plan.input.endDate = "2027-01-03";
    plan.input.employees[0].shiftIds = ["s1", "s2"];
    plan.input.assignments = [
      { employeeId: "alice", date: "2026-12-29", kind: "WORK", shiftId: "s1" },
      { employeeId: "alice", date: "2027-01-02", kind: "WORK", shiftId: "s2" },
    ];
    const people = flowPeople([plan], entries);
    expect(people.find(person => person.employeeId === "alice")?.references.map(ref => ref.shiftId)).toEqual(["s1"]);
  });
  it("retains real excluded references, missing data and overnight limitations without inventing marks", () => {
    const plan = workspace(); plan.input.employees[0].planningEnabled = false;
    plan.input.employees[1].scheduleMode = "MISSING";
    let people = flowPeople([plan], entries);
    expect(people[0].references[0].code).toBe(1500); expect(people[1].references).toEqual([]);
    plan.input.shifts[0].segments = [{ start: 1320, end: 1680, kind: "WORK" }];
    people = flowPeople([plan], entries);
    expect(people[0].references[0]).toMatchObject({ code: null, problem: "OVERNIGHT" });
  });
  it("rejects repeated selections and stale local reference choices instead of broadening membership", () => {
    const plan = workspace(), person = flowPeople([plan], entries)[0];
    expect(() => selectionRequest("EMPLOYEES", "ALL", "2026-12", [plan], entries, emptyFilters(), [person.key, person.key], {})).toThrow();
    const request = selectionRequest("EMPLOYEES", "ALL", "2026-12", [plan], entries, emptyFilters(), [person.key], { [person.key]: "obsolete" });
    expect(request.mode === "EMPLOYEES" && request.members[0].localShiftId).toBe("s1");
  });
});

describe("manifest and byte identity", () => {
  it("explica em português a omissão de colaborador afastado na prévia", () => {
    const plan = workspace(), people = flowPeople([plan], entries);
    const context = selectionRequest("EMPLOYEES", "ALL", "2026-12", [plan], entries, emptyFilters(), [people[0].key], {});
    if (context.mode !== "EMPLOYEES") throw new Error("Seleção esperada por colaborador.");
    const manifest = confirmManifest({
      selectionVersion: 2, mode: "EMPLOYEES", manifestId: "absence", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      selectionDigest: "a".repeat(64), context, formats: TURNO_EMPLOYEE_EXPORT_FORMATS, rows: [], blockers: [],
      omissions: [{ workspaceId: plan.id, employeeId: people[0].employeeId, registration: people[0].registration, reason: "ABSENT" }],
      counts: { found: 1, selected: 1, includedEmployees: 0, includedCodes: 0, txt1Lines: 0, txt2Lines: 0, omitted: 1, blockers: 0 },
    }, context);
    const html = renderToStaticMarkup(createElement(ExportPreview, { disabled: false, canDefine: false, flow: {
      manifest, period: "2026-12", people, confirmSync: false, setConfirmSync: () => {}, task: { busy: "" },
      syncMissing: async () => {}, acceptOmissions: false, setAcceptOmissions: () => {}, prepareFile: async () => {}, canActivateFile: () => true, finalizeCodes: async () => {}, files: {},
    } }));
    expect(html).toContain("Colaborador afastado");
    expect(html).toContain("Seleção parcial");
    expect(html).toMatch(/Pendências: pessoas que não entrarão no arquivo · 1 pessoa/);
    expect(html).toMatch(/<li[^>]*>[^<]*Colaborador afastado<\/li>/);
    expect(html).not.toContain("ABSENT");
  });
  it("exibe Cadastro como formato principal e mantém TXT2 e seu download sob compatibilidade", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "ALL", month: 12, year: 2026, sources: [], filters: emptyFilters(), codes: [1500] };
    const manifest = confirmManifest(catalogManifest(request), request);
    const html = renderToStaticMarkup(createElement(ExportPreview, { disabled: false, canDefine: false, flow: {
      manifest, period: "2026-12", people: [], confirmSync: false, setConfirmSync: () => {}, task: { busy: "" },
      syncMissing: async () => {}, acceptOmissions: false, setAcceptOmissions: () => {}, prepareFile: async () => {}, canActivateFile: () => true, finalizeCodes: async () => {},
      files: { TXT2: "blob:http://127.0.0.1/legacy", CADASTRO: "blob:http://127.0.0.1/primary" },
    } }));
    const [primary, compatibility] = html.split("<details");
    expect(primary).toContain('download="turnos-2026-12-CADASTRO.txt"');
    expect(primary).not.toContain("Preparar definições de turnos (TXT2)");
    expect(compatibility).toContain("Formatos anteriores (TXT1 e TXT2)");
    expect(compatibility).toContain("Preparar definições de turnos (TXT2)");
    expect(compatibility).toContain('download="turnos-2026-12-TXT2.txt"');
    expect(compatibility).not.toContain("Preparar arquivo de colaboradores");
  });

  it("oferece confirmação para turnos usados, sem antecipar download no período de preparação", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "USED",
      month: 12, year: 2026, sources: [{ workspaceId: "w1", revision: 1 }], filters: emptyFilters(), codes: [1500] };
    const manifest = { ...catalogManifest(request), catalogPreparation: true as const };
    const preview = (value: typeof manifest) => renderToStaticMarkup(createElement(ExportPreview, { disabled: false, canDefine: false, flow: {
      manifest: value, period: "2026-12", people: [], confirmSync: false, setConfirmSync: () => {}, task: { busy: "" },
      syncMissing: async () => {}, acceptOmissions: false, setAcceptOmissions: () => {}, prepareFile: async () => {}, canActivateFile: () => true, finalizeCodes: async () => {}, files: {},
    } }));
    expect(preview(manifest)).toMatch(/<button[^>]+disabled[^>]*>Fixar códigos e liberar arquivos/);
    expect(preview(manifest)).toMatch(/<button[^>]+disabled[^>]*>Preparar cadastro em massa/);
    const whole = { ...catalogManifest({ ...request, scope: "ALL", sources: [] }), catalogPreparation: true as const };
    expect(preview(whole)).not.toContain("Fixar códigos e liberar arquivos");
    expect(preview(whole)).toContain("A primeira emissão precisa usar");
  });

  it("accepts the same normalized explicit selection and emits exact TXT2 bytes without a fictitious registration", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "ALL", month: 12, year: 2026, sources: [], filters: emptyFilters(), codes: [1500] };
    const manifest = confirmManifest(catalogManifest(request), request);
    expect(confirmManifest({ ...manifest, selectionDigest: "opaque-contract-value" }, request).selectionDigest).toBe("opaque-contract-value");
    expect(new TextDecoder().decode(expectedBytes(manifest, "TXT2"))).toBe("1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    expect(new TextDecoder().decode(expectedBytes(manifest, "CADASTRO"))).toBe("1500;08:00 12:00 14:00 18:24;08:00;12:00;14:00;18:24\r\n");
    expect(() => expectedBytes(manifest, "TXT1")).toThrow();
    expect(intentKey({ ...request, codes: [1501, 1500] })).toBe(intentKey({ ...request, codes: [1500, 1501] }));
  });
  it("rejects another set, mode, expired result, row count or code even if HTTP succeeded", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "ALL", month: 12, year: 2026, sources: [], filters: emptyFilters(), codes: [1500] };
    const manifest = catalogManifest(request);
    expect(() => confirmManifest(manifest, { ...request, codes: [1501] })).toThrow();
    expect(() => confirmManifest({ ...manifest, expiresAt: "2000-01-01" }, request)).toThrow();
    expect(() => confirmManifest({ ...manifest, counts: { ...manifest.counts, txt2Lines: 2 } }, request)).toThrow();
    if (manifest.mode === "CATALOG") expect(() => confirmManifest({ ...manifest, rows: [entries[1]] }, request)).toThrow();
    if (manifest.mode === "CATALOG") expect(() => confirmManifest({ ...manifest, rows: [{ ...entries[0], markings: ["25:00", "12:00", "14:00", "18:24"] }] }, request)).toThrow();
    expect(() => confirmManifest(manifest, request, [{ ...entries[0], markings: entries[1].markings }])).toThrow(/marcações consultadas/);
  });
  it("keeps blockers separate and refuses arbitrary winners for duplicate registration", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "EMPLOYEES" }> = { selectionVersion: 2, mode: "EMPLOYEES", month: 12, year: 2026, sources: [{ workspaceId: "a", revision: 3 }], filters: emptyFilters(), members: [{ workspaceId: "a", employeeId: "alice", localShiftId: "s1" }, { workspaceId: "a", employeeId: "bob", localShiftId: "s1" }] };
    const manifest: TurnoSelectionManifestDto = { selectionVersion: 2, mode: "EMPLOYEES", manifestId: "duplicate", selectionDigest: "a".repeat(64), expiresAt: new Date(Date.now()+60000).toISOString(), context: request, formats: TURNO_EMPLOYEE_EXPORT_FORMATS, rows: [], omissions: [], blockers: [{ reason: "DUPLICATE_REGISTRATION", members: request.members, message: "Corrija as duas pessoas." }], counts: { found: 2, selected: 2, includedEmployees: 0, includedCodes: 0, txt1Lines: 0, txt2Lines: 0, omitted: 0, blockers: 1 } };
    expect(confirmManifest(manifest, request).blockers).toHaveLength(1);
    const rows = request.members.map(member => ({ ...member, registration: "0007", localShiftId: "s1", branchCode: "01", code: 1500, markings: entries[0].markings }));
    expect(() => confirmManifest({ ...manifest, rows, blockers: [], counts: { ...manifest.counts, includedEmployees: 2, includedCodes: 1, txt1Lines: 2, txt2Lines: 1, blockers: 0 } }, request)).toThrow(/duplicada/);
  });

  it("does not require acknowledgment for unchanged rows and refuses an incomplete or overlapping partition", () => {
    const member = { workspaceId: "a", employeeId: "alice", localShiftId: "s1" };
    const unchanged = [{ workspaceId: "a", employeeId: "alice", registration: "0007", code: "0003" }];
    const request: Extract<TurnoSelectionManifestRequest, { mode: "EMPLOYEES" }> = { selectionVersion: 2, mode: "EMPLOYEES",
      year: 2026, month: 12, filters: emptyFilters(), sources: [{ workspaceId: "a", revision: 3 }], members: [member] };
    const manifest: TurnoSelectionManifestDto = { selectionVersion: 2, mode: "EMPLOYEES", manifestId: "unchanged", selectionDigest: "a".repeat(64),
      expiresAt: new Date(Date.now() + 60000).toISOString(), context: request, formats: TURNO_EMPLOYEE_EXPORT_FORMATS,
      rows: [], omissions: [], blockers: [], unchanged,
      counts: { found: 1, selected: 1, includedEmployees: 0, includedCodes: 0, txt1Lines: 0, txt2Lines: 0, omitted: 0, blockers: 0 } };
    expect(expectedBytes(confirmManifest(manifest, request), "VINCULOS")).toHaveLength(0);
    expect(() => confirmManifest({ ...manifest, unchanged: [] }, request)).toThrow();
    expect(() => confirmManifest({ ...manifest, unchanged: [...unchanged, ...unchanged] }, request)).toThrow();
    expect(() => confirmManifest({ ...manifest, unchanged: [{ ...unchanged[0], employeeId: "bob" }] }, request)).toThrow();
  });

  it("renders file actions without building TXT bytes and only enables links for payroll-only rows", () => {
    const member = { workspaceId: "a", employeeId: "alice", localShiftId: "s1" };
    const request: Extract<TurnoSelectionManifestRequest, { mode: "EMPLOYEES" }> = { selectionVersion: 2, mode: "EMPLOYEES",
      year: 2026, month: 12, filters: emptyFilters(), sources: [{ workspaceId: "a", revision: 3 }], members: [member] };
    const row = { ...member, registration: "0007", branchCode: "07", code: 3, fromValidator: true as const, validatorCodeText: "0003",
      markings: ["13:00", "19:00", "00:00", "00:00"] as TurnoCatalogEntryDto["markings"] };
    const manifest: TurnoSelectionManifestDto = { selectionVersion: 2, mode: "EMPLOYEES", manifestId: "payroll", selectionDigest: "a".repeat(64),
      expiresAt: new Date(Date.now() + 60000).toISOString(), context: request, formats: TURNO_EMPLOYEE_EXPORT_FORMATS,
      rows: [row], omissions: [], blockers: [],
      counts: { found: 1, selected: 1, includedEmployees: 1, includedCodes: 1, txt1Lines: 0, txt2Lines: 0, omitted: 0, blockers: 0 } };
    const confirmed = confirmManifest(manifest, request);
    const buildBytes = vi.spyOn(turnoDomain, "renderTurnoTxt");
    try {
      const html = renderToStaticMarkup(createElement(ExportPreview, { disabled: false, canDefine: false, flow: {
        manifest: confirmed, period: "2026-12", people: [], confirmSync: false, setConfirmSync: () => {}, task: { busy: "" },
        syncMissing: async () => {}, acceptOmissions: false, setAcceptOmissions: () => {}, prepareFile: async () => {}, canActivateFile: () => true, finalizeCodes: async () => {}, files: {},
      } }));
      expect(html).toMatch(/<button[^>]+disabled[^>]*>Preparar cadastro em massa/);
      expect(html).not.toMatch(/<button[^>]+disabled[^>]*>Preparar alteração de jornadas/);
      expect(buildBytes).not.toHaveBeenCalled();
      for (const format of confirmed.formats) expect(hasTurnoFileLines(confirmed, format)).toBe(expectedBytes(confirmed, format).length > 0);
      expect(hasTurnoFileLines({ ...manifest, rows: [{ ...row, registration: "0;007" }] }, "VINCULOS")).toBe(false);
      expect(new TextDecoder().decode(expectedBytes(confirmed, "VINCULOS"))).toBe("0007;0003\r\n");
    } finally { buildBytes.mockRestore(); }
  });

  it("does not expose ready links or allow preparation after the exact deadline", () => {
    const request: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2,
      mode: "CATALOG", scope: "ALL", month: 12, year: 2026, sources: [], filters: emptyFilters(), codes: [1500] };
    const manifest = catalogManifest(request);
    const html = (expiresAt: string) => renderToStaticMarkup(createElement(ExportPreview, { disabled: false, canDefine: false, flow: {
      manifest: { ...manifest, expiresAt }, period: "2026-12", people: [], confirmSync: false, setConfirmSync: () => {}, task: { busy: "" },
      syncMissing: async () => {}, acceptOmissions: false, setAcceptOmissions: () => {}, prepareFile: async () => {},
      canActivateFile: () => true, finalizeCodes: async () => {}, files: { CADASTRO: "blob:old" },
    } }));
    const expiry = Date.parse(manifest.expiresAt);
    expect(isCurrentTurnoReview(manifest, expiry - 1)).toBe(true);
    expect(isCurrentTurnoReview(manifest, expiry)).toBe(false);
    expect(isCurrentTurnoReview({ expiresAt: "inválida" })).toBe(false);
    expect(html(manifest.expiresAt)).toContain('href="blob:old"');
    const expired = html(new Date(Date.now() - 1).toISOString());
    expect(expired).not.toContain('href="blob:old"');
    expect(expired).toMatch(/<button[^>]+disabled[^>]*>Preparar cadastro em massa/);
  });
});
