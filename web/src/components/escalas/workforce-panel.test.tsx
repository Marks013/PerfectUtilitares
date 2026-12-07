import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EscalaAccessProvider } from "./access-context";
import { EscalaCompanyImports, EscalaWorkforcePanel } from "./workforce-panel";
import { applyWorkforceImport, changeWorkforce, previewWorkforceImport, readWorkforce, WorkforceImportFeedbackError, type WorkforceImportPreview } from "./workforce-panel-client";

const signal = new AbortController().signal;
const employee = { registration: "0007", name: "Pessoa A", sector: "Caixa", role: "Operador", activeFrom: "2026-12-01" };
const person = { branchCode: "02", employee, dismissedFrom: null };
const absence = { registration: "0007", startDate: "2026-12-02", endDate: null, source: "FPHI105" };
const snapshot = { revision: 3, people: [person], catalogs: [{ branchCode: "02" }], absences: [absence] };
const file = new File(["synthetic"], "FPRE136.CSV", { type: "text/csv" });
const preview = { revision: 3, impactHash: "c".repeat(64), branchCodes: ["02", "03"], rowCount: 2, canApply: true, changed: true };

afterEach(() => vi.unstubAllGlobals());

describe("workforce panel", () => {
  it("identifies the selected branch and loading state without presenting stored people on the initial render", () => {
    expect(renderToStaticMarkup(<EscalaWorkforcePanel branchCode="" />)).toBe("");
    const html = renderToStaticMarkup(<EscalaWorkforcePanel branchCode="02" />);
    expect(html).toContain("Base de pessoal · filial 02");
    expect(html).toContain('role="status"');
    expect(html).toContain("Carregando a base de pessoal");
    expect(html).not.toContain("Confirmar importação");
  });

  it("separa a importação global da filial e só a apresenta para administrador", () => {
    const onChanged = vi.fn();
    const admin = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] } as const;
    const operator = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador", branches: [] } as const;
    expect(renderToStaticMarkup(<EscalaAccessProvider value={operator}><EscalaCompanyImports onChanged={onChanged} /></EscalaAccessProvider>)).toBe("");
    const html = renderToStaticMarkup(<EscalaAccessProvider value={admin}><EscalaCompanyImports onChanged={onChanged} /></EscalaAccessProvider>);
    expect(html).toContain("Importações da empresa");
    expect(html).toContain("todas as filiais");
    expect(html).toContain("com uma ou várias filiais");
    expect(html).toContain("independentemente da filial aberta");
    expect(html).toContain("Conferir todas as filiais do arquivo");
    expect(html).toContain("Sexo cadastral da equipe");
    expect(html).not.toContain("Base de pessoal · filial");
    expect(html).not.toContain("Confirmar importação");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("preserva na prévia os afastamentos por filial e a contagem separada das faltas ignoradas", async () => {
    const recordsByBranch = [{ branchCode: "02", rowCount: 1, openRowCount: 1 }, { branchCode: "03", rowCount: 1, openRowCount: 0 }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ preview: { ...preview, recordsByBranch, ignoredAttendanceRows: 3 } })));
    await expect(previewWorkforceImport(file, "ABSENCES", [], signal)).resolves.toMatchObject({ rowCount: 2, recordsByBranch, ignoredAttendanceRows: 3 });
  });

  it("recebe as linhas e causas de um CSV recusado, descartando dados não usados pela interface", async () => {
    const issues = [{ line: 4, branchCode: "03", message: "Confira a data de início na origem." }, { line: 8, message: "Confira o término." }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "Relatório recusado.", details: {
      issues: issues.map(issue => ({ ...issue, raw: "conteúdo privado" })),
    } } }, { status: 422 })));
    await expect(previewWorkforceImport(file, "ABSENCES", [], signal)).rejects.toMatchObject({
      name: WorkforceImportFeedbackError.name, message: "Relatório recusado.", issues,
    });
  });

  it("reads only the selected branch and discards free-text reasons", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ...snapshot, absences: [{ ...absence, reason: "privado" }] }));
    vi.stubGlobal("fetch", fetch);
    await expect(readWorkforce("2", signal)).resolves.toEqual(snapshot);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/escalas/workforce?branchCode=02", { signal, cache: "no-store" });
  });

  it("keeps a known absence category from the workbook", async () => {
    const record = { ...absence, reason: "MEDICAL_CERTIFICATE", diagnosis: "privado" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...snapshot, absences: [record] })));
    await expect(readWorkforce("02", signal)).resolves.toEqual({
      ...snapshot, absences: [{ ...absence, reason: "MEDICAL_CERTIFICATE" }],
    });
  });

  it("reads the sex and admission date for manual editing and sends those fields when creating or updating a person", async () => {
    const professional = { ...employee, sex: "F" as const };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...snapshot, people: [{ ...person, employee: professional }] }))
      .mockImplementation(async () => Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(readWorkforce("02", signal)).resolves.toMatchObject({ people: [{ employee: professional }] });
    await changeWorkforce("02", 3, { action: "CREATE_PERSON", ...professional }, signal);
    await changeWorkforce("02", 4, { action: "UPDATE_PERSON", registration: employee.registration, sex: "M", activeFrom: "2026-12-02" }, signal);
    const payloads = fetch.mock.calls.slice(1).map(([, request]) => JSON.parse(request.body));
    expect(payloads).toEqual([
      { action: "CREATE_PERSON", branchCode: "02", expectedRevision: 3, ...professional },
      { action: "UPDATE_PERSON", branchCode: "02", expectedRevision: 4, registration: employee.registration, sex: "M", activeFrom: "2026-12-02" },
    ]);
  });

  it.each([
    { ...snapshot, people: [{ ...person, branchCode: "03" }] },
    { ...snapshot, catalogs: [{ branchCode: "03" }] },
    { ...snapshot, absences: [{ ...absence, registration: "0008" }] },
  ])("rejects workforce data outside the selected branch", async outside => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(outside)));
    await expect(readWorkforce("02", signal)).rejects.toThrow("filial selecionada");
  });

  it("preserves the textual registration, expected revision and indefinite absence in a branch edit", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(changeWorkforce("02", 3, {
      action: "SET_ABSENCE", registration: "0007", startDate: "2026-12-02", endDate: null, previousStartDate: "2026-12-01",
    }, signal)).resolves.toEqual({ revision: 4, changed: true });
    const [, request] = fetch.mock.calls[0];
    expect(request).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" }, signal });
    expect(JSON.parse(request.body)).toEqual({
      action: "SET_ABSENCE", branchCode: "02", expectedRevision: 3, registration: "0007",
      startDate: "2026-12-02", endDate: null, previousStartDate: "2026-12-01",
    });
  });

  it("posts the same file, revisions, corrections and impact hash from preview to confirmation", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ preview: { ...preview, missingRegistrations: [{ line: 10, branchCode: "03", resolved: true }] } }))
      .mockResolvedValueOnce(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    const corrections = [{ line: 10, registration: "0008" }];
    const report = await previewWorkforceImport(file, "EMPLOYEES", corrections, signal);
    expect(report.branchCodes).toEqual(["02", "03"]);
    await expect(applyWorkforceImport(file, "EMPLOYEES", corrections, report, signal)).resolves.toEqual({ revision: 4, changed: true });
    for (const [i, payload] of [
      { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", registrationCorrections: corrections },
      { action: "IMPORT_APPLY", purpose: "EMPLOYEES", registrationCorrections: corrections, expectedRevision: 3, impactHash: preview.impactHash },
    ].entries()) {
      const [url, request] = fetch.mock.calls[i];
      expect(url).toBe("/api/escalas/workforce");
      expect(request).toMatchObject({ method: "POST", signal });
      const form = request.body as FormData;
      expect(form.get("file")).toBe(file);
      expect(JSON.parse(String(form.get("command")))).toEqual(payload);
    }
  });

  it.each([
    [{ ...preview, canApply: false }, "A prévia ainda não permite importar"],
    [{ ...preview, changed: false }, "O arquivo não traz mudanças"],
    [{ ...preview, missingRegistrations: [{ line: 10, resolved: false }] }, "Preencha as matrículas indicadas"],
    [{ ...preview, missingEmployeeDetails: [{ branchCode: "02", registration: "0007", name: "Pessoa A", needsSex: true, needsAdmission: true }] }, "Preencha os dados pendentes"],
  ] satisfies [WorkforceImportPreview, string][])("does not send a blocked, unchanged or incomplete import", (blocked, message) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(() => applyWorkforceImport(file, "EMPLOYEES", [], blocked, signal)).toThrow(message);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires a fresh preview of the filled employee details and binds them to the import confirmation", async () => {
    const missingEmployeeDetails = [{ branchCode: "02", registration: "0007", name: "Pessoa A", needsSex: true, needsAdmission: true }];
    const initial = { ...preview, canApply: false, missingEmployeeDetails };
    const checked = { ...preview, impactHash: "d".repeat(64), missingEmployeeDetails: [] };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ preview: initial }))
      .mockResolvedValueOnce(Response.json({ preview: checked }))
      .mockResolvedValueOnce(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    const pending = await previewWorkforceImport(file, "EMPLOYEES", [], signal);
    expect(pending.missingEmployeeDetails).toEqual(missingEmployeeDetails);
    const employeeDetails = [{ branchCode: "02", registration: "0007", sex: "F" as const, activeFrom: "2026-12-01" }];
    expect(() => applyWorkforceImport(file, "EMPLOYEES", [], pending, signal, { employeeDetails })).toThrow("dados pendentes");
    const ready = await previewWorkforceImport(file, "EMPLOYEES", [], signal, { employeeDetails });
    expect(fetch).toHaveBeenCalledTimes(2);
    await applyWorkforceImport(file, "EMPLOYEES", [], ready, signal, { employeeDetails });
    const commands = fetch.mock.calls.map(([, request]) => JSON.parse(String((request.body as FormData).get("command"))));
    expect(commands).toEqual([
      { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES" },
      { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", employeeDetails },
      { action: "IMPORT_APPLY", purpose: "EMPLOYEES", employeeDetails, expectedRevision: 3, impactHash: checked.impactHash },
    ]);
  });

  it("preserves aggregate FPRE129 preview counters through explicit confirmation", async () => {
    const result = { ...preview, matchedCount: 3, unmatchedCount: 1, updatedCount: 2 };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ preview: result })).mockResolvedValueOnce(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    const checked = await previewWorkforceImport(file, "DEMOGRAPHICS", [], signal);
    expect(checked).toEqual(result);
    await applyWorkforceImport(file, "DEMOGRAPHICS", [], checked, signal);
    expect(JSON.parse(String((fetch.mock.calls[1][1].body as FormData).get("command")))).toEqual({
      action: "IMPORT_APPLY", purpose: "DEMOGRAPHICS", expectedRevision: 3, impactHash: checked.impactHash,
    });
  });

  it("keeps a revision conflict visible to the user instead of retrying the write", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: { message: "Confira uma nova prévia." } }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(applyWorkforceImport(file, "ABSENCES", [], preview, signal)).rejects.toThrow("Confira uma nova prévia.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("binds the manually confirmed source company and explicit removal confirmation to the approved preview", async () => {
    const impact = { ...preview, requiresRemovalConfirmation: true, impactByBranch: [
      { branchCode: "02", added: 0, removed: 2, transferredIn: 0, transferredOut: 1, replacedAbsences: 0 },
    ] };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ preview: impact })).mockResolvedValueOnce(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    const approved = await previewWorkforceImport(file, "EMPLOYEES", [], signal, { sourceCompanyCode: "0007" });
    expect(approved.impactByBranch).toEqual(impact.impactByBranch);
    expect(() => applyWorkforceImport(file, "EMPLOYEES", [], approved, signal, { sourceCompanyCode: "0007" })).toThrow("marque a confirmação das saídas");
    expect(() => applyWorkforceImport(file, "EMPLOYEES", [], { ...approved, impactByBranch: [] }, signal, { confirmRemovals: true })).toThrow("A prévia não listou as saídas por filial");
    expect(fetch).toHaveBeenCalledTimes(1);
    await applyWorkforceImport(file, "EMPLOYEES", [], approved, signal, { sourceCompanyCode: "0007", confirmRemovals: true });
    const first = fetch.mock.calls[0][1].body as FormData;
    const second = fetch.mock.calls[1][1].body as FormData;
    expect(JSON.parse(String(first.get("command")))).toMatchObject({ sourceCompanyCode: "0007", action: "IMPORT_PREVIEW" });
    expect(JSON.parse(String(second.get("command")))).toMatchObject({ sourceCompanyCode: "0007", action: "IMPORT_APPLY",
      confirmRemovals: true, expectedRevision: 3, impactHash: preview.impactHash });
  });
});
