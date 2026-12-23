import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithQueries as renderToStaticMarkup } from "./access-test-support";
import { EscalaAccessProvider } from "./access-context";
import { EscalaCompanyImports, EscalaWorkforcePanel } from "./workforce-panel";
import { applyWorkforceImport, changeWorkforce, previewWorkforceImport, readWorkforce, WorkforceImportFeedbackError, type WorkforceImportPreview } from "./workforce-panel-client";

const ui = vi.hoisted(() => {
  type Control = { type?: string; disabled?: boolean; ref?: { current: { value: string; focus: () => void } | null };
    onChange?: (event: { target: { files: File[] } }) => void; onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
    missing?: string[]; creatable?: string[]; reviewKey?: string; onCancel?: () => void; onClick?: () => void; "aria-label"?: string; children?: unknown };
  const controls: { file?: Control; form?: Control; submit?: Control; journeyBlocker?: Control; create?: Control; confirmCreation?: Control } = {};
  return { active: false, cursor: 0, refCursor: 0, state: [] as unknown[], refs: [] as { current: unknown }[], controls,
    capture(element: unknown, value: unknown, reactKey?: unknown) {
      if (!ui.active || !value || typeof value !== "object") return;
      const props = value as Control;
      if (element === "input" && props.type === "file") controls.file = props;
      if (element === "form") controls.form = props;
      if (element === "button" && props.type === "submit") controls.submit = props;
      if (element === "button" && props["aria-label"]?.startsWith("Criar jornada de 08:24")) controls.create = props;
      if (element === "button" && props.children === "Confirmar cadastro no catálogo") controls.confirmCreation = props;
      if (props.missing && props.creatable && props.onCancel) controls.journeyBlocker = { ...props, reviewKey: String(reactKey) };
    },
  };
});
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial?: T | (() => T)) {
      const real = actual.useState<T | undefined>(ui.active ? undefined : initial);
      if (!ui.active) return real;
      const slot = ui.cursor++;
      if (!(slot in ui.state)) ui.state[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [ui.state[slot] as T, (next: T | ((old: T) => T)) => {
        ui.state[slot] = typeof next === "function" ? (next as (old: T) => T)(ui.state[slot] as T) : next;
      }] as const;
    },
    useRef<T>(initial: T) {
      const real = actual.useRef(initial);
      if (!ui.active) return real;
      const slot = ui.refCursor++;
      ui.refs[slot] ??= { current: initial };
      return ui.refs[slot];
    },
  };
});
// The libraries keep their state in their own copy of React, which the primitives above cannot reach. These stand-ins keep the
// fields and the request between the manual renders; the browser suite drives the real libraries.
vi.mock("react-hook-form", async original => {
  const actual = await original<typeof import("react-hook-form")>();
  const { useRef } = await import("react");
  const useStoredForm = (options: { defaultValues: Record<string, unknown> }) => {
    const values = useRef({ ...options.defaultValues });
    return { control: values, getValues: (name: string) => values.current[name],
      setValue: (name: string, value: unknown) => { values.current = { ...values.current, [name]: value }; },
      handleSubmit: (valid: (input: unknown) => unknown) => (event: { preventDefault: () => void }) => {
        event.preventDefault();
        return valid(values.current);
      } };
  };
  return { ...actual,
    useForm(options: Parameters<typeof useStoredForm>[0]) {
      const real = actual.useForm(options as never);
      const stored = useStoredForm(options);
      return ui.active ? stored : real;
    },
    useWatch(options: { control: { current: Record<string, unknown> }; name: string[] }) {
      // The stored control is not one the library knows, so the real hook only runs outside the interaction renders.
      const real = ui.active ? undefined : actual.useWatch;
      return real ? real(options as never) : options.name.map(name => options.control.current[name]);
    } };
});
vi.mock("@tanstack/react-query", async original => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  const { useState } = await import("react");
  type Options = { mutationFn: (variables: unknown) => Promise<unknown> };
  type State = { isPending: boolean; variables?: unknown; error: unknown };
  const useStoredMutation = ({ mutationFn }: Options) => {
    const [state, setState] = useState<State>({ isPending: false, error: null });
    return { ...state, reset: () => setState({ isPending: false, error: null }), mutateAsync: async (variables: unknown) => {
      setState({ isPending: true, variables, error: null });
      try {
        const result = await mutationFn(variables);
        setState({ isPending: false, variables, error: null });
        return result;
      } catch (error) {
        setState({ isPending: false, variables, error });
        throw error;
      }
    } };
  };
  return { ...actual, useMutation(options: Options) {
    const real = actual.useMutation(options as never);
    const stored = useStoredMutation(options);
    return ui.active ? stored : real;
  } };
});
vi.mock("react/jsx-runtime", async original => {
  const actual = await original<typeof import("react/jsx-runtime")>();
  const capture = (factory: typeof actual.jsx) => (...args: Parameters<typeof actual.jsx>) => {
    ui.capture(args[0], args[1], args[2]);
    return factory(...args);
  };
  return { ...actual, jsx: capture(actual.jsx), jsxs: capture(actual.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const actual = await original<typeof import("react/jsx-dev-runtime")>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    ui.capture(args[0], args[1], args[2]);
    return actual.jsxDEV(...args);
  } };
});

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
    const admin = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] } as const;
    const operator = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador", branches: [] } as const;
    expect(renderToStaticMarkup(<EscalaAccessProvider value={operator}><EscalaCompanyImports purpose="EMPLOYEES" /></EscalaAccessProvider>)).toBe("");
    const html = renderToStaticMarkup(<EscalaAccessProvider value={admin}><EscalaCompanyImports purpose="EMPLOYEES" /></EscalaAccessProvider>);
    expect(html).toContain("com uma ou várias filiais");
    expect(html).toContain("Conferir todas as filiais do arquivo");
    expect(html).toContain("Código da empresa na origem");
    expect(renderToStaticMarkup(<EscalaAccessProvider value={admin}><EscalaCompanyImports purpose="DEMOGRAPHICS" /></EscalaAccessProvider>)).toContain("FPRE129");
    expect(html).not.toContain("Base de pessoal · filial");
    expect(html).not.toContain("Confirmar importação");
  });

  it("preserva na prévia os afastamentos por filial e a contagem separada das faltas ignoradas", async () => {
    const recordsByBranch = [{ branchCode: "02", rowCount: 1, openRowCount: 1 }, { branchCode: "03", rowCount: 1, openRowCount: 0 }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ preview: { ...preview, recordsByBranch, ignoredAttendanceRows: 3 } })));
    await expect(previewWorkforceImport(file, "ABSENCES", [], signal)).resolves.toMatchObject({ rowCount: 2, recordsByBranch, ignoredAttendanceRows: 3 });
  });

  it("permite cancelar a prévia de códigos sem gravar, limpa o arquivo e devolve o foco", async () => {
    const regular = "08:00 12:00 13:00 17:24", partial = "07:00 13:00 00:00 00:00";
    const admin = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] } as const;
    const fetch = vi.fn().mockResolvedValue(Response.json({ preview: { ...preview, changed: false, canApply: false,
      missingJourneyCodes: [regular, partial], creatableJourneyCodes: [regular] } }));
    vi.stubGlobal("fetch", fetch);
    function render() {
      ui.cursor = 0; ui.refCursor = 0; ui.active = true;
      for (const key of Object.keys(ui.controls) as (keyof typeof ui.controls)[]) delete ui.controls[key];
      try { return renderToStaticMarkup(<EscalaAccessProvider value={admin}><EscalaCompanyImports purpose="EMPLOYEES" /></EscalaAccessProvider>); }
      finally { ui.active = false; }
    }
    render();
    const report = new File(["synthetic"], `FPRE136-${"MATRIZEFILIAIS".repeat(10)}.csv`, { type: "text/csv" });
    const input = { value: report.name, focus: vi.fn() };
    const fileControl = ui.controls.file;
    if (!fileControl?.ref || !fileControl.onChange) throw new Error("Campo de arquivo não encontrado");
    fileControl.ref.current = input;
    fileControl.onChange({ target: { files: [report] } });
    expect(render()).toContain(`<bdi>${report.name}</bdi>`);
    expect(ui.controls.submit?.disabled).toBe(false);
    await ui.controls.form?.onSubmit?.({ preventDefault: vi.fn() });
    const blocked = render();
    expect(ui.controls.journeyBlocker).toMatchObject({ missing: [regular, partial], creatable: [regular], disabled: false });
    expect(blocked).not.toContain("Nenhuma alteração encontrada");
    expect(blocked).not.toContain("Importar todas as filiais do arquivo");
    ui.controls.journeyBlocker?.onCancel?.();
    const cancelled = render();
    expect(cancelled).not.toContain("Prévia da importação");
    expect(cancelled).not.toContain(report.name);
    expect(ui.controls.submit?.disabled).toBe(true);
    expect(input.value).toBe("");
    expect(input.focus).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("cadastra as quatro marcações somente após confirmação e não aplica a importação", async () => {
    const regular = "08:00 12:00 13:00 17:24", partial = "07:00 13:00 00:00 00:00";
    const admin = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] } as const;
    const pendingReview = () => Response.json({ preview: { ...preview, changed: false, canApply: false,
      missingJourneyCodes: [regular, partial], creatableJourneyCodes: [regular] } });
    const fetch = vi.fn().mockResolvedValueOnce(pendingReview())
      .mockResolvedValueOnce(Response.json({ code: 1500, markings: regular.split(" ") }, { status: 201 }))
      .mockResolvedValueOnce(pendingReview());
    vi.stubGlobal("fetch", fetch);
    ui.state = []; ui.refs = [];
    function render() {
      ui.cursor = 0; ui.refCursor = 0; ui.active = true;
      for (const key of Object.keys(ui.controls) as (keyof typeof ui.controls)[]) delete ui.controls[key];
      try { return renderToStaticMarkup(<EscalaAccessProvider value={admin}><EscalaCompanyImports purpose="EMPLOYEES" /></EscalaAccessProvider>); }
      finally { ui.active = false; }
    }
    render();
    ui.controls.file?.onChange?.({ target: { files: [file] } });
    render();
    await ui.controls.form?.onSubmit?.({ preventDefault: vi.fn() });
    const blocked = render();
    const firstKey = ui.controls.journeyBlocker?.reviewKey;
    expect(blocked).toContain("07:00–13:00");
    expect(ui.controls.submit?.children).toBe("Conferir arquivo novamente");
    expect(ui.controls.create?.["aria-label"]).toContain("08:00–12:00 / 13:00–17:24");
    ui.controls.create?.onClick?.();
    const confirm = render();
    expect(confirm).toContain("mesmo se você cancelar a importação");
    expect(confirm).toMatch(/<h5[^>]*tabindex="-1"[^>]*>Confirmar cadastro de jornada<\/h5>/);
    expect(fetch).toHaveBeenCalledOnce();
    ui.controls.confirmCreation?.onClick?.();
    await vi.waitFor(() => expect(render()).toContain("Código 1500 cadastrado"));
    expect(render()).toMatch(/role="status">Código 1500 cadastrado\. Confira o arquivo novamente\.<\/span>/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe("/api/escalas/turnos");
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ action: "CREATE_CATALOG", markings: regular.split(" ") });
    await ui.controls.form?.onSubmit?.({ preventDefault: vi.fn() });
    render();
    // Even a fresh response with the same impact hash must remount creation feedback.
    expect(ui.controls.journeyBlocker?.reviewKey).not.toEqual(firstKey);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("preserva as marcações sem código na prévia e nunca envia a confirmação com pendências", async () => {
    const missingJourneyCodes = ["08:00 12:00 13:00 17:24", "07:00 13:00 00:00 00:00"];
    const creatableJourneyCodes = [missingJourneyCodes[0]];
    const fetch = vi.fn().mockResolvedValue(Response.json({ preview: { ...preview, canApply: false, changed: false, missingJourneyCodes, creatableJourneyCodes } }));
    vi.stubGlobal("fetch", fetch);
    const blocked = await previewWorkforceImport(file, "EMPLOYEES", [], signal);
    expect(blocked).toMatchObject({ canApply: false, missingJourneyCodes, creatableJourneyCodes });
    expect(() => applyWorkforceImport(file, "EMPLOYEES", [], { ...blocked, canApply: true, changed: true }, signal))
      .toThrow("Cadastre ou restaure os códigos faltantes");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("recusa um campo de marcações que mistura horário com dados livres", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      preview: { ...preview, missingJourneyCodes: ["08:00 12:00 13:00 registro não autorizado"] },
    })));
    await expect(previewWorkforceImport(file, "EMPLOYEES", [], signal)).rejects.toThrow("A resposta da base de pessoal não pôde ser conferida.");
  });

  it("recusa jornada oferecida para cadastro que não está na lista de pendências", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      preview: { ...preview, missingJourneyCodes: ["08:00 12:00 13:00 17:24"], creatableJourneyCodes: ["08:00 12:00 14:00 18:24"] },
    })));
    await expect(previewWorkforceImport(file, "EMPLOYEES", [], signal)).rejects.toThrow("A resposta da base de pessoal não pôde ser conferida.");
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

  it("sends the adjusted last day of each person missing from the new file and the suggested day for the rest", async () => {
    const removedPeople = [
      { branchCode: "02", registration: "0007", name: "Pessoa A", activeFrom: "2020-01-01", suggestedLastDay: "2026-11-30" },
      { branchCode: "02", registration: "0008", name: "Pessoa B", activeFrom: "2020-01-01", suggestedLastDay: "2026-11-30" },
    ];
    const impact = { ...preview, requiresRemovalConfirmation: true, removedPeople, impactByBranch: [
      { branchCode: "02", added: 0, removed: 2, transferredIn: 0, transferredOut: 0, replacedAbsences: 0 },
    ] };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ preview: impact })).mockResolvedValueOnce(Response.json({ revision: 4, changed: true }));
    vi.stubGlobal("fetch", fetch);
    const approved = await previewWorkforceImport(file, "EMPLOYEES", [], signal, { sourceCompanyCode: "0007" });
    expect(approved.removedPeople).toEqual(removedPeople);
    await applyWorkforceImport(file, "EMPLOYEES", [], approved, signal,
      { sourceCompanyCode: "0007", confirmRemovals: true, dismissals: [{ registration: "0007", lastDay: "2026-12-05" }] });
    expect(JSON.parse(String((fetch.mock.calls[1][1].body as FormData).get("command")))).toMatchObject({
      action: "IMPORT_APPLY", confirmRemovals: true,
      dismissals: [{ registration: "0007", lastDay: "2026-12-05" }, { registration: "0008", lastDay: "2026-11-30" }],
    });
  });
});
