import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleWorkbookDiagnosticsSchema } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { ScheduleWorkbookImport, WorkbookError, WorkbookMarkingNotice, WorkbookPreviewPeriod, WorkbookPublicationNotice } from "./schedule-workbook-import";

const ui = vi.hoisted(() => {
  type Change = { target: { value?: string; files?: File[]; checked?: boolean }; currentTarget: { value: string } };
  type Control = {
    children?: unknown;
    type?: string;
    name?: string;
    disabled?: boolean;
    min?: string;
    value?: string;
    onClick?: () => void;
    onChange?: (event: Change) => void;
  };
  const controls = new Map<string, Control>();
  const memoSlots: { deps: readonly unknown[]; value: unknown }[] = [];
  return {
    state: [] as unknown[],
    refs: [] as { current: unknown }[],
    cursor: 0,
    refCursor: 0,
    controls,
    effectCursor: 0,
    effects: [] as (() => void)[],
    memoCursor: 0,
    memoSlots,
    effectSlots: [] as { deps?: readonly unknown[]; cleanup?: () => void }[],
    memo<T>(factory: () => T, deps: readonly unknown[]) {
      const index = this.memoCursor++;
      const previous = memoSlots[index];
      if (previous?.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return previous.value as T;
      const value = factory();
      memoSlots[index] = { deps, value };
      return value;
    },
    capture(element: unknown, value: unknown) {
      const props = value as Control | undefined;
      if (element === "button" && typeof props?.children === "string") controls.set(props.children, props);
      if ((element === "select" || element === "input") && props?.name) controls.set(props.name, props);
      if (element === "input" && props?.type === "file") controls.set("workbook-file", props);
      if (element === "input" && props?.type === "checkbox") controls.set("workbook-check", props);
    },
  };
});
vi.mock("react-hook-form", () => import("../shared/form-test-support"));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  useId: () => "workbook-test",
  useMemo: <T,>(factory: () => T, deps: readonly unknown[]) => ui.memo(factory, deps),
  useCallback: <T,>(callback: T, deps: readonly unknown[]) => ui.memo(() => callback, deps),
  useEffect(effect: Parameters<typeof import("react").useEffect>[0], deps?: readonly unknown[]) {
    const index = ui.effectCursor++;
    const previous = ui.effectSlots[index];
    if (deps && previous?.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps?.[i]))) return;
    ui.effects.push(() => {
      previous?.cleanup?.();
      ui.effectSlots[index] = { deps, cleanup: effect() || undefined };
    });
  },
  useState<T>(initial?: T) {
    const slot = ui.cursor++;
    if (!(slot in ui.state)) ui.state[slot] = initial;
    return [
      ui.state[slot],
      (next: T | ((previous: T) => T)) => {
        ui.state[slot] = typeof next === "function" ? (next as (previous: T) => T)(ui.state[slot] as T) : next;
      },
    ];
  },
  useRef<T>(initial: T) {
    const slot = ui.refCursor++;
    ui.refs[slot] ??= { current: initial };
    return ui.refs[slot];
  },
}));
vi.mock("react/jsx-runtime", async original => {
  const actual = await original<typeof import("react/jsx-runtime")>();
  const capture =
    (factory: typeof actual.jsx) =>
    (...args: Parameters<typeof actual.jsx>) => {
      ui.capture(args[0], args[1]);
      return factory(...args);
    };
  return { ...actual, jsx: capture(actual.jsx), jsxs: capture(actual.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const actual = await original<typeof import("react/jsx-dev-runtime")>();
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
      ui.capture(args[0], args[1]);
      return actual.jsxDEV(...args);
    },
  };
});

describe("prévia automática antes de aplicar o XLSX", () => {
  const workspace = { id: "draft", revision: 5 };
  function render(
    onApplied: (saved: { id: string; revision: number }) => boolean,
    context?: Pick<Parameters<typeof ScheduleWorkbookImport>[0], "active" | "onImported">,
  ) {
    ui.cursor = 0;
    ui.refCursor = 0;
    ui.effectCursor = 0;
    ui.memoCursor = 0;
    ui.controls.clear();
    const markup = renderToStaticMarkup(ScheduleWorkbookImport({ workspace, disabled: false, onApplied, ...context }));
    for (const effect of ui.effects.splice(0)) effect();
    return markup;
  }
  function selectFile(name: string) {
    ui.controls.get("workbook-file")?.onChange?.({ target: { files: [new File(["synthetic"], name)] }, currentTarget: { value: name } });
  }
  function fill(field: string, value: string) {
    const change = ui.controls.get(field)?.onChange;
    expect(change).toBeTypeOf("function");
    change?.({ target: { value }, currentTarget: { value } });
  }
  function click(label: string) {
    const button = ui.controls.get(label);
    expect(button).toMatchObject({ disabled: false, onClick: expect.any(Function) });
    button?.onClick?.();
  }
  async function advancePreview() {
    await vi.advanceTimersByTimeAsync(500);
  }
  function warnings() {
    return {
      absenceWarnings: {
        issues: [
          {
            line: 22,
            message: "Registro mantido.",
            checks: [{ source: "DRAFT", title: "Afastamento salvo", message: "A marcação da planilha diverge do rascunho.", dates: ["2026-12-14"] }],
          },
        ],
      },
      missingPeopleWarnings: {
        issues: [],
        general: [{ source: "DRAFT", title: "Colaborador ausente do arquivo", message: "Pessoa sintética permanece no rascunho." }],
      },
    };
  }
  const challenge = () => ({
    absenceRequests: [{ line: 12, startDate: "2026-12-29", lastMarkedDate: "2026-12-31", name: "Pessoa sintética", registration: "0007" }],
    ...warnings(),
  });
  beforeEach(() => {
    ui.state.length = 0;
    ui.refs.length = 0;
    ui.memoSlots.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const slot of ui.effectSlots.splice(0)) slot.cleanup?.();
    ui.effects.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retira o aviso da planilha anterior assim que outra conferência começa", async () => {
    const onImported = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 500 })));
    render(() => true, { onImported });
    selectFile("outra.xlsx");
    render(() => true, { onImported });
    expect(onImported).not.toHaveBeenCalled();
    click("Conferir mudanças");
    expect(onImported).toHaveBeenCalledExactlyOnceWith(undefined);
    await advancePreview();
  });

  it("orienta como trocar um arquivo incompatível e associa a mensagem ao campo", async () => {
    const onApplied = vi.fn(() => true);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("folgas.csv");
    const html = render(onApplied);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="workbook-test-help workbook-test-error"');
    expect(html).toContain("Selecione a planilha baixada em Escalas.");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
    await advancePreview();
    expect(fetch).not.toHaveBeenCalled();
    const longName = `folgas-${"FILIALICARAIMA".repeat(10)}.xlsx`;
    selectFile(longName);
    const accepted = render(onApplied);
    expect(accepted).not.toContain('aria-invalid="true"');
    expect(accepted).toContain(`<bdi>${longName}</bdi>`);
    expect(accepted).toContain('aria-describedby="workbook-test-help"');
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(false);
  });

  it("oferece importar só as linhas corretas ou cancelar, e mostra as linhas que ficam de fora", async () => {
    const onApplied = vi.fn(() => true);
    const failure = () =>
      Response.json(
        {
          error: {
            code: "ESCALA_WORKBOOK_CONTENT",
            message: "Importação não concluída. Confira a linha 7 da planilha.",
            details: { issues: [{ line: 7, message: "A marcação de 14/12 não corresponde ao horário proposto." }] },
          },
        },
        { status: 422 },
      );
    const partialPreview = () =>
      Response.json({
        preview: {
          previewId: "parcial",
          people: 3,
          restChanges: 1,
          clockChanges: 0,
          preserved: 0,
          fixed: [],
          newShifts: [],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
          ignoredRows: { issues: [{ line: 7, message: "A marcação de 14/12 não corresponde ao horário proposto." }] },
        },
      });
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => failure())
      .mockImplementationOnce(async () => partialPreview())
      .mockImplementation(async () => failure());
    const commands = () => fetch.mock.calls.map(([, request]) => JSON.parse(String((request.body as FormData).get("command"))));
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();
    const blocked = render(onApplied);
    expect(blocked).toContain("linha 7");
    expect(blocked).toContain("1 linha tem erro");
    expect(ui.controls.get("Cancelar importação")).toBeDefined();
    click("Importar só as linhas corretas");
    render(onApplied);
    await advancePreview();
    const html = render(onApplied);
    expect(commands()).toEqual([expect.not.objectContaining({ allowPartial: true }), expect.objectContaining({ action: "PREVIEW", allowPartial: true })]);
    expect(html).toContain("1 linha não será importada.");
    expect(html).toContain("não corresponde ao horário proposto");
    expect(html).not.toContain("Importar só as linhas corretas");
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(commands()[2]).toMatchObject({ action: "APPLY", previewId: "parcial", allowPartial: true });
  });

  it("avisa que o filtro deixa gente de fora, sem bloquear a aplicação", async () => {
    const fetch = vi.fn<(endpoint: string, request: RequestInit) => Promise<Response>>().mockImplementation(async () =>
      Response.json({
        preview: {
          previewId: "filtrada",
          people: 2,
          restChanges: 1,
          clockChanges: 0,
          preserved: 0,
          fixed: [],
          newShifts: [],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
          ignoredHiddenRows: 5,
          ignoredHiddenSectors: ["Caixa", "Padaria"],
        },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const onApplied = vi.fn(() => true);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();
    const html = render(onApplied);
    expect(html).toContain("5 colaboradores não serão importados.");
    expect(html).toContain("<bdi>Caixa, Padaria</bdi>");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("cancela a importação com erro e limpa o arquivo e a escolha parcial", async () => {
    const onApplied = vi.fn(() => true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "ESCALA_WORKBOOK_CONTENT", message: "Linha 7: erro.", details: { issues: [{ line: 7, message: "erro." }] } } },
          { status: 422 },
        ),
      ),
    );
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();
    render(onApplied);
    click("Cancelar importação");
    const html = render(onApplied);
    expect(html).not.toContain("Cancelar importação");
    expect(html).not.toContain("escala.xlsx");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
  });

  it("reconfere automaticamente os afastamentos válidos e aplica apenas o último conjunto confirmado", async () => {
    const onApplied = vi.fn(() => true);
    const commands: unknown[] = [];
    const preview = {
      previewId: "preview",
      people: 1,
      restChanges: 0,
      clockChanges: 0,
      preserved: 0,
      fixed: [],
      newShifts: [],
      dateRanges: [{ from: "2026-12-29", to: "2026-12-31" }],
      ...warnings(),
    };
    const fetch = vi.fn(async (_endpoint: string, request: RequestInit) => {
      const command = JSON.parse(String((request.body as FormData).get("command")));
      commands.push(command);
      if (!command.absenceConfirmations) return Response.json(challenge());
      if (command.action === "PREVIEW")
        return Response.json({ preview: { ...preview, previewId: command.absenceConfirmations[0].returnDate ? "dated" : "open" } });
      return Response.json({ workspace: { ...workspace, revision: 6 } });
    });
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("planilha.xlsx");
    render(onApplied);
    expect(fetch).not.toHaveBeenCalled();
    await advancePreview();
    expect(commands).toEqual([{ action: "PREVIEW", workspaceId: workspace.id, expectedRevision: 5 }]);
    expect(render(onApplied)).toContain("Novos afastamentos na planilha");
    expect(render(onApplied)).toMatch(/Linha 12 · 0007 - Pessoa sintética/);
    expect(render(onApplied)).toContain("14/12/2026");
    expect(render(onApplied)).toContain("Colaboradores que não vieram na planilha.");
    expect(ui.controls.get("absence-start")?.value).toBe("2026-12-29");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
    expect(render(onApplied)).not.toContain("Aplicar ao rascunho");

    fill("absence-reason", "VACATION");
    fill("absence-return-mode", "DATED");
    render(onApplied);
    expect(ui.controls.get("absence-return-date")?.min).toBe("2027-01-01");
    fill("absence-return-date", "2026-12-31");
    render(onApplied);
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
    await advancePreview();
    expect(commands).toHaveLength(1);

    fill("absence-return-date", "2027-01-02");
    render(onApplied);
    await vi.advanceTimersByTimeAsync(300);
    fill("absence-return-date", "2027-01-03");
    render(onApplied);
    await vi.advanceTimersByTimeAsync(200);
    expect(commands).toHaveLength(1);
    await advancePreview();
    expect(commands).toHaveLength(2);
    expect(render(onApplied)).toContain("Aplicar ao rascunho");
    expect(render(onApplied)).toContain("Nenhum horário será alterado. Se esperava uma mudança, confira a coluna");
    expect(commands[1]).toMatchObject({
      action: "PREVIEW",
      absenceConfirmations: [{ line: 12, markedStartDate: "2026-12-29", startDate: "2026-12-29", returnDate: "2027-01-03", reason: "VACATION" }],
    });
    expect(render(onApplied)).toContain("Os afastamentos já salvos serão preservados.");
    // Quem não veio na planilha aparece na prévia, fora do bloco recolhido, dizendo que as folgas não vêm do arquivo.
    expect(render(onApplied)).toContain("inclusive folgas sugeridas pelo sistema");
    expect(render(onApplied)).toContain("Colaborador ausente do arquivo");

    fill("absence-return-mode", "OPEN");
    render(onApplied);
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);
    await advancePreview();
    render(onApplied);
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    expect(commands).toHaveLength(3);
    expect(commands[2]).toMatchObject({ action: "PREVIEW" });
    expect(onApplied).not.toHaveBeenCalled();
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(onApplied).toHaveBeenCalledOnce();
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ id: workspace.id, revision: workspace.revision + 1 }));
    expect(commands[3]).toMatchObject({
      action: "APPLY",
      previewId: "open",
      expectedRevision: 5,
      absenceConfirmations: [{ line: 12, markedStartDate: "2026-12-29", startDate: "2026-12-29", returnDate: null, reason: "VACATION" }],
    });
    const applied = render(onApplied);
    expect(applied).toContain("Planilha aplicada ao rascunho.");
    // O resultado repete a lista, para a pessoa ausente não ficar oculta depois de aplicar.
    expect(applied).toContain("1 colaborador não veio na planilha.");
    expect(applied).toContain("Colaborador ausente do arquivo");
    await advancePreview();
    expect(commands).toHaveLength(4);
  });

  it("aplica o motivo a todos os afastamentos novos e já sugere a volta no dia seguinte ao último AF", async () => {
    const onApplied = vi.fn(() => true);
    const commands: { action: string; absenceConfirmations?: unknown[] }[] = [];
    const preview = {
      previewId: "batch",
      people: 2,
      restChanges: 0,
      clockChanges: 0,
      preserved: 0,
      fixed: [],
      newShifts: [],
      dateRanges: [{ from: "2026-12-29", to: "2026-12-31" }],
      ...warnings(),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_endpoint: string, request: RequestInit) => {
        const command = JSON.parse(String((request.body as FormData).get("command")));
        commands.push(command);
        if (!command.absenceConfirmations)
          return Response.json({
            ...challenge(),
            absenceRequests: [
              { line: 12, startDate: "2026-12-29", lastMarkedDate: "2026-12-31", name: "Pessoa A", registration: "0007" },
              { line: 13, startDate: "2026-12-30", lastMarkedDate: "2027-01-02", name: "Pessoa B", registration: "0008" },
            ],
          });
        return Response.json({ preview });
      }),
    );
    render(onApplied);
    selectFile("planilha.xlsx");
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Motivo para todos os afastamentos");
    fill("absence-batch-reason", "MEDICAL_CERTIFICATE");
    render(onApplied);
    await advancePreview();
    expect(commands.at(-1)).toMatchObject({
      action: "PREVIEW",
      absenceConfirmations: [
        { line: 12, startDate: "2026-12-29", returnDate: "2027-01-01", reason: "MEDICAL_CERTIFICATE" },
        { line: 13, startDate: "2026-12-30", returnDate: "2027-01-03", reason: "MEDICAL_CERTIFICATE" },
      ],
    });
  });

  it("limpa os afastamentos pendentes ao selecionar outra planilha", async () => {
    const onApplied = vi.fn(() => true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(challenge())),
    );
    render(onApplied);
    selectFile("primeira.xlsx");
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Novos afastamentos na planilha");
    fill("absence-reason", "MEDICAL_CERTIFICATE");
    selectFile("nova.xlsx");
    const html = render(onApplied);
    expect(html).not.toContain("Novos afastamentos na planilha");
    expect(html).not.toContain("Afastamentos para conferir.");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(false);
  });

  it("reconfere automaticamente a troca de horário e descarta a escolha em outra planilha", async () => {
    const onApplied = vi.fn(() => true);
    const commands: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_endpoint: string, request: RequestInit) => {
        const command = JSON.parse(String((request.body as FormData).get("command")));
        commands.push(command);
        if (command.action === "APPLY") return Response.json({ workspace: { ...workspace, revision: 6 } });
        const replaced = command.replaceManualClockLines?.includes(54);
        return Response.json({
          preview: {
            previewId: replaced ? "reviewed" : "initial",
            people: 1,
            restChanges: 0,
            clockChanges: replaced ? 7 : 0,
            preserved: 0,
            fixed: [],
            newShifts: [],
            manualClockChoices: replaced ? [] : [{ line: 54, days: 7 }],
            dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
          },
        });
      }),
    );
    render(onApplied);
    selectFile("origem.xlsx");
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Usar o horário da linha 54 (7 dias de trabalho)");
    expect(ui.controls.get("workbook-check")?.onChange).toBeTypeOf("function");
    ui.controls.get("workbook-check")?.onChange?.({ target: { checked: true }, currentTarget: { value: "" } });
    render(onApplied);
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);
    await advancePreview();
    expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>7</dd>");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toMatchObject({ action: "PREVIEW", replaceManualClockLines: [54] });
    expect(onApplied).not.toHaveBeenCalled();
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(onApplied).toHaveBeenCalledOnce();
    expect(commands[2]).toMatchObject({ action: "APPLY", previewId: "reviewed", replaceManualClockLines: [54] });
    render(onApplied);
    selectFile("nova.xlsx");
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Usar o horário da linha 54");
    expect(commands[3]).toMatchObject({ action: "PREVIEW" });
    expect(commands[3]).not.toHaveProperty("replaceManualClockLines");
  });

  it("pede a data da mudança de horário e reconfere a planilha com a data escolhida", async () => {
    const onApplied = vi.fn(() => true);
    const commands: { action: string; clockChangeFrom?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_endpoint: string, request: RequestInit) => {
        const command = JSON.parse(String((request.body as FormData).get("command")));
        commands.push(command);
        if (command.action === "APPLY") return Response.json({ workspace: { ...workspace, revision: 6 } });
        return Response.json({
          preview: {
            previewId: command.clockChangeFrom ? "dated" : "open",
            people: 1,
            restChanges: 0,
            clockChanges: 4,
            preserved: 0,
            fixed: [],
            newShifts: [],
            dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
          },
        });
      }),
    );
    render(onApplied);
    selectFile("origem.xlsx");
    render(onApplied);
    await advancePreview();
    const html = render(onApplied);
    expect(html).toContain("Data da mudança de horário");
    expect(html).toContain("Remover os horários já salvos na grade");
    ui.controls.get("clock-change-from")?.onChange?.({ target: { value: "2026-12-13" }, currentTarget: { value: "2026-12-13" } });
    render(onApplied);
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);
    await advancePreview();
    render(onApplied);
    expect(commands.at(-1)).toMatchObject({ action: "PREVIEW", clockChangeFrom: "2026-12-13" });
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.at(-1)).toMatchObject({ action: "APPLY", previewId: "dated", clockChangeFrom: "2026-12-13" });
  });

  it("ignora a resposta de horário que ficou pendente quando a escolha mudou", async () => {
    const onApplied = vi.fn(() => true);
    const preview = (clockChanges: number) =>
      Response.json({
        preview: {
          previewId: clockChanges ? "antiga" : "atual",
          people: 1,
          restChanges: 0,
          clockChanges,
          preserved: 0,
          fixed: [],
          newShifts: [],
          manualClockChoices: [{ line: 54, days: 7 }],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
        },
      });
    let finishOldPreview!: (response: Response) => void;
    const oldPreview = new Promise<Response>(resolve => {
      finishOldPreview = resolve;
    });
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => preview(0))
      .mockReturnValueOnce(oldPreview)
      .mockImplementationOnce(async () => preview(0));
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();

    const chooseClock = (checked: boolean) => {
      const checkbox = ui.controls.get("workbook-check");
      expect(checkbox).toMatchObject({ disabled: false, onChange: expect.any(Function) });
      checkbox?.onChange?.({ target: { checked }, currentTarget: { value: "" } });
    };
    render(onApplied);
    chooseClock(true);
    render(onApplied);
    await advancePreview();
    expect(fetch).toHaveBeenCalledTimes(2);

    render(onApplied);
    chooseClock(false);
    render(onApplied);
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);
    finishOldPreview(preview(7));
    await vi.advanceTimersByTimeAsync(0);
    expect(render(onApplied)).not.toContain("Dias com horário alterado</dt><dd>7</dd>");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);

    await advancePreview();
    expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>0</dd>");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    expect(fetch.mock.calls.map(([, request]) => JSON.parse(String((request.body as FormData).get("command"))))).toEqual([
      expect.objectContaining({ action: "PREVIEW" }),
      expect.objectContaining({ action: "PREVIEW", replaceManualClockLines: [54] }),
      { action: "PREVIEW", workspaceId: workspace.id, expectedRevision: workspace.revision },
    ]);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("renova uma vez a prévia após um conflito na aplicação e exige outro clique para aplicar", async () => {
    const onApplied = vi.fn(() => true);
    const preview = (previewId: string) =>
      Response.json({
        preview: {
          previewId,
          people: 1,
          restChanges: 0,
          clockChanges: 0,
          preserved: 0,
          fixed: [],
          newShifts: [],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
        },
      });
    const stale = () =>
      Response.json(
        {
          error: {
            code: "ESCALA_WORKBOOK_STALE",
            message: "A prévia expirou.",
          },
        },
        { status: 409 },
      );
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(preview("original"))
      .mockImplementationOnce(async () => stale())
      .mockResolvedValueOnce(preview("renovada"))
      .mockImplementationOnce(async () => stale())
      .mockImplementation(async () => stale());
    const commands = () => fetch.mock.calls.map(([, request]) => JSON.parse(String((request.body as FormData).get("command"))));
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();

    render(onApplied);
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    render(onApplied);
    await advancePreview();
    render(onApplied);
    await advancePreview();
    expect(commands()).toEqual([
      expect.objectContaining({ action: "PREVIEW" }),
      expect.objectContaining({ action: "APPLY", previewId: "original" }),
      expect.objectContaining({ action: "PREVIEW" }),
    ]);
    expect(onApplied).not.toHaveBeenCalled();

    render(onApplied);
    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    render(onApplied);
    await advancePreview();
    expect(commands().slice(3)).toEqual([expect.objectContaining({ action: "APPLY", previewId: "renovada" }), expect.objectContaining({ action: "PREVIEW" })]);
    for (let i = 0; i < 2; i++) {
      render(onApplied);
      await advancePreview();
    }
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("espera o Retry-After sem conferir automaticamente e mantém arquivo e decisões para a próxima tentativa", async () => {
    const onApplied = vi.fn(() => true);
    const preview = {
      previewId: "renovada",
      people: 1,
      restChanges: 0,
      clockChanges: 0,
      preserved: 0,
      fixed: [],
      newShifts: [],
      dateRanges: [{ from: "2026-12-29", to: "2026-12-31" }],
    };
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => Response.json(challenge()))
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Limite de tentativas atingido." } },
          {
            status: 429,
            headers: { "Retry-After": "3" },
          },
        ),
      )
      .mockImplementation(async () => Response.json({ preview }));
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();
    render(onApplied);
    fill("absence-reason", "VACATION");
    fill("absence-return-mode", "DATED");
    render(onApplied);
    fill("absence-return-date", "2027-01-02");
    render(onApplied);
    click("Conferir mudanças");
    await vi.advanceTimersByTimeAsync(0);

    const waiting = render(onApplied);
    expect(waiting).toContain("3 segundos");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
    expect(ui.controls.get("absence-reason")?.value).toBe("VACATION");
    expect(ui.controls.get("absence-return-date")?.value).toBe("2027-01-02");
    fill("absence-return-date", "2027-01-03");
    render(onApplied);
    await vi.advanceTimersByTimeAsync(2_999);
    render(onApplied);
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    render(onApplied);
    click("Conferir mudanças");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    const body = fetch.mock.calls[2][1].body as FormData;
    expect(body.get("file")).toMatchObject({ name: "escala.xlsx" });
    expect(JSON.parse(String(body.get("command")))).toMatchObject({
      action: "PREVIEW",
      absenceConfirmations: [{ line: 12, startDate: "2026-12-29", returnDate: "2027-01-03", reason: "VACATION" }],
    });
    render(onApplied);
    await advancePreview();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("reapresenta uma substituição de horário desmarcada após descartar a prévia por falha de aplicação", async () => {
    const onApplied = vi.fn(() => true);
    const fetch = vi.fn(async (_endpoint: string, request: RequestInit) => {
      const command = JSON.parse(String((request.body as FormData).get("command")));
      if (command.action === "APPLY") return Response.json({ error: { message: "Não foi possível aplicar." } }, { status: 422 });
      const replaced = command.replaceManualClockLines?.includes(54);
      return Response.json({
        preview: {
          previewId: replaced ? "substituicao" : "conferencia",
          people: 1,
          restChanges: 0,
          clockChanges: replaced ? 7 : 0,
          preserved: 0,
          fixed: [],
          newShifts: [],
          manualClockChoices: replaced ? [] : [{ line: 54, days: 7 }],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
        },
      });
    });
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Usar o horário da linha 54");
    ui.controls.get("workbook-check")?.onChange?.({ target: { checked: true }, currentTarget: { value: "" } });
    render(onApplied);
    await advancePreview();
    expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>7</dd>");

    click("Aplicar ao rascunho");
    await vi.advanceTimersByTimeAsync(0);
    expect(render(onApplied)).toContain("Não foi possível aplicar.");
    click("Conferir mudanças");
    await vi.advanceTimersByTimeAsync(0);

    expect(render(onApplied)).toContain("Usar o horário da linha 54");
    expect(ui.controls.get("workbook-check")).toMatchObject({ checked: false });
    expect(fetch.mock.calls.map(([, request]) => JSON.parse(String((request.body as FormData).get("command"))))).toEqual([
      expect.objectContaining({ action: "PREVIEW" }),
      expect.objectContaining({ action: "PREVIEW", replaceManualClockLines: [54] }),
      expect.objectContaining({ action: "APPLY", previewId: "substituicao", replaceManualClockLines: [54] }),
      { action: "PREVIEW", workspaceId: workspace.id, expectedRevision: workspace.revision },
    ]);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("consegue conferir outro arquivo enquanto a resposta da primeira prévia está pendente", async () => {
    const onApplied = vi.fn(() => true);
    const preview = (clockChanges: number) =>
      Response.json({
        preview: {
          previewId: String(clockChanges),
          people: 1,
          restChanges: 0,
          clockChanges,
          preserved: 0,
          fixed: [],
          newShifts: [],
          dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
        },
      });
    let finishPrevious!: (response: Response) => void;
    const previous = new Promise<Response>(resolve => {
      finishPrevious = resolve;
    });
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockReturnValueOnce(previous)
      .mockImplementationOnce(async () => preview(7));
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("anterior.xlsx");
    render(onApplied);
    await advancePreview();
    expect(fetch).toHaveBeenCalledOnce();

    render(onApplied);
    expect(ui.controls.get("workbook-file")?.disabled).toBe(false);
    selectFile("atual.xlsx");
    render(onApplied);
    await advancePreview();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((fetch.mock.calls[1][1].body as FormData).get("file")).toMatchObject({ name: "atual.xlsx" });
    expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>7</dd>");

    finishPrevious(preview(19));
    await vi.advanceTimersByTimeAsync(0);
    expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>7</dd>");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("interrompe a prévia pendente após 30 segundos e permite conferir o mesmo arquivo", async () => {
    const onApplied = vi.fn(() => true);
    const fetch = vi
      .fn<(endpoint: string, request: RequestInit) => Promise<Response>>()
      .mockReturnValueOnce(new Promise<Response>(() => {}))
      .mockImplementationOnce(async () =>
        Response.json({
          preview: {
            previewId: "nova",
            people: 1,
            restChanges: 0,
            clockChanges: 0,
            preserved: 0,
            fixed: [],
            newShifts: [],
            dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
          },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("escala.xlsx");
    render(onApplied);
    click("Conferir mudanças");
    expect(fetch).toHaveBeenCalledOnce();
    const signal = fetch.mock.calls[0][1].signal;

    await vi.advanceTimersByTimeAsync(29_999);
    render(onApplied);
    expect(signal?.aborted).toBe(false);
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    const html = render(onApplied);
    expect(signal?.aborted).toBe(true);
    expect(html).toContain("A conferência demorou a responder.");
    expect(html).toContain("<bdi>escala.xlsx</bdi>");
    expect(fetch).toHaveBeenCalledOnce();

    click("Conferir mudanças");
    await vi.advanceTimersByTimeAsync(0);
    const requests = fetch.mock.calls.map(([, request]) => request.body as FormData);
    expect(requests.map(body => JSON.parse(String(body.get("command"))).action)).toEqual(["PREVIEW", "PREVIEW"]);
    expect(requests[1].get("file")).toMatchObject({ name: "escala.xlsx" });
    expect(onApplied).not.toHaveBeenCalled();
  });
});

describe("período na prévia da importação de escala", () => {
  const dateRanges = [{ from: "2026-12-13", to: "2026-12-31" }];

  it("avisa sobre a limpeza e mostra os totais antes de aplicar o recorte de dezembro", () => {
    const html = renderToStaticMarkup(<WorkbookPreviewPeriod dateRanges={dateRanges} legacyPrefix={{ cleared: 3, protected: 4, untouched: 2 }} />);
    expect(html).toContain("13/12/2026 a 31/12/2026");
    expect(html).toContain("A grade e os arquivos da filial mostrarão este recorte.");
    expect(html).toContain("somente das pessoas importadas. Quem não está na planilha mantém suas marcações.");
    expect(html).toContain("Marcações a retirar <strong>3</strong>. Registros protegidos a manter <strong>4</strong>.");
    expect(html).toContain("Marcações de pessoas fora da planilha a manter <strong>2</strong>.");
    expect(html).not.toContain("Os demais dias ficam no histórico.");
  });

  it("mostra a orientação usual quando a planilha não pede limpeza", () => {
    const html = renderToStaticMarkup(<WorkbookPreviewPeriod dateRanges={dateRanges} />);
    expect(html).toContain("Os demais dias ficam no histórico.");
    expect(html).not.toContain("Transição de dezembro");
  });
});

describe("diagnósticos da importação de escala", () => {
  it("mostra um erro de linha uma única vez e mantém o alerta acessível", () => {
    const message = "Matrícula repetida. Mantenha uma linha por pessoa.";
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [{ line: 7, message }] });
    const html = renderToStaticMarkup(<WorkbookError message={`Linha 7: ${message}`} diagnostics={diagnostics} />);
    expect(html).toContain(`role="alert" tabindex="-1">Linha 7: ${message}`);
    expect(html.match(/Matrícula repetida/g)).toHaveLength(1);
    expect(html).not.toContain("Linhas para conferir");
  });

  it("agrupa lista longa sem perder o número e a orientação de cada linha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: Array.from({ length: 5 }, (_, index) => ({ line: index + 7, message: "Preencha o horário proposto." })),
    });
    const html = renderToStaticMarkup(<WorkbookError message="5 linhas precisam de ajuste antes de importar." diagnostics={diagnostics} />);
    expect(html).toMatch(/<details[^>]*open=""[^>]*><summary[^>]*>Dados da planilha · 5 linhas/);
    expect(html).toContain("Linhas 7 a 11");
    expect(html.match(/Preencha o horário proposto/g)).toHaveLength(1);
  });

  it("recolhe ocorrências individuais longas sem ocultar a categoria e sua contagem", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: Array.from({ length: 6 }, (_, index) => ({ line: index + 7, message: `Ajuste o horário ${index + 1}.` })),
    });
    const html = renderToStaticMarkup(<WorkbookError message="Confira a planilha." diagnostics={diagnostics} />);
    expect(html).toMatch(/<details[^>]*open=""[^>]*><summary[^>]*>Dados da planilha · 6 linhas/);
    expect(html).toMatch(/<details class="[^"]+"><summary[^>]*>Ver 6 linhas com ocorrências individuais/);
    expect(html).toContain("Ajuste o horário 6.");
  });

  it("mostra uma orientação por problema sem misturar as datas de linhas diferentes", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [
        [7, "2026-12-15"],
        [9, "2026-12-16"],
      ].map(([line, date]) => ({
        line,
        message: "Marcação não reconhecida.",
        checks: [
          {
            source: "FILE",
            title: "Marcação não reconhecida",
            message: "Use uma marcação válida.",
            action: "Confira a legenda.",
            column: "Calendário",
            dates: [date],
          },
        ],
      })),
    });
    const html = renderToStaticMarkup(<WorkbookError message="A planilha precisa de correção." diagnostics={diagnostics} />);
    expect(html).toContain("<strong>Linha 7</strong> · 15/12/2026");
    expect(html).toContain("<strong>Linha 9</strong> · 16/12/2026");
    expect(html).toContain("Coluna: Calendário");
    expect(html.match(/Confira a legenda\./g)).toHaveLength(1);
  });

  it("agrupa duas ocorrências da mesma correção em uma linha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: ["2026-12-15", "2026-12-19"].map(date => ({
        line: 7,
        message: "Marcação não reconhecida.",
        checks: [{ source: "FILE", title: "Marcação não reconhecida", message: "Use uma marcação válida.", dates: [date] }],
      })),
    });
    const html = renderToStaticMarkup(<WorkbookError message="Confira a linha 7." diagnostics={diagnostics} />);
    expect(html).toContain("<strong>Linha 7</strong> · 15/12/2026, 19/12/2026");
    expect(html.match(/Use uma marcação válida\./g)).toHaveLength(1);
  });

  it("mostra matrícula e nome nas linhas com problema, isoladas ou agrupadas", () => {
    const check = { source: "FILE", title: "Marcação não reconhecida", message: "Use uma marcação válida.", dates: ["2026-12-15"] };
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [
        { line: 7, message: "Marcação não reconhecida.", checks: [check], registration: "0001", name: "Pessoa Um" },
        { line: 9, message: "Marcação não reconhecida.", checks: [check], registration: "0002", name: "Pessoa Dois" },
        { line: 11, message: "Preencha o horário proposto.", registration: "0003" },
      ],
    });
    const html = renderToStaticMarkup(<WorkbookError message="3 linhas precisam de ajuste antes de importar." diagnostics={diagnostics} />);
    expect(html).toContain("Linha 7 · 0001 · Pessoa Um");
    expect(html).toContain("Linha 9 · 0002 · Pessoa Dois");
    expect(html).toContain("<strong>Linha 11 · 0003</strong>");
  });

  it("mostra linha sem marcação como aviso de conferência", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [{ line: 5, source: "FILE", message: "Aline (matrícula 0001) está sem marcações. As marcações do rascunho serão mantidas." }],
    });
    const html = renderToStaticMarkup(<WorkbookMarkingNotice diagnostics={diagnostics} />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Você pode aplicar a planilha ao rascunho.");
    expect(html).toContain("Linha 5");
    expect(html).toContain("Aline (matrícula 0001)");
    expect(html).not.toContain('role="alert"');
  });

  it("mostra pendências com data e setor separadas de erros que bloqueiam a importação", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [
        {
          line: 5,
          message: "Confira a linha.",
          checks: [{ source: "DRAFT", title: "Dia sem marcação", message: "Dia ainda sem trabalho, folga ou afastamento.", dates: ["2026-12-28"] }],
        },
      ],
      general: [{ source: "RULE", title: "Mínimo confirmado não atendido", message: "Setor Caixa: 1 presente, mínimo 2.", dates: ["2026-12-28"] }],
    });
    const html = renderToStaticMarkup(<WorkbookPublicationNotice diagnostics={diagnostics} />);
    expect(html).toContain("Pendências antes da aprovação interna.");
    expect(html).toContain("Você pode aplicar a planilha ao rascunho.");
    expect(html).toContain("Linha 5");
    expect(html).toContain("28/12/2026");
    expect(html).toContain("Setor Caixa");
    expect(html).not.toContain('role="alert"');
  });

  it("conserva o alerta do servidor e separa as causas com origem, datas e ação", () => {
    const message = "Confira uma linha e a cobertura da filial.";
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      general: [{ source: "RULE", title: "Cobertura", message: "Falta um caixa na abertura.", action: "Confira a equipe da manhã." }],
      issues: [
        {
          line: 26,
          message: "Distribuição de folgas",
          checks: [
            { source: "FILE", title: "Folgas na semana", message: "Foram marcadas três folgas." },
            { source: "HISTORY", title: "Domingos seguidos", message: "O domingo anterior já estava trabalhado.", dates: ["2026-12-06", "2026-12-13"] },
            { source: "DRAFT", title: "Dia protegido", message: "O rascunho já tem um afastamento." },
            { source: "RULE", title: "Carga semanal", message: "A semana ficou com 33h36.", action: "Confira as folgas da semana." },
            { source: "RULE", title: "Fechamento", message: "O turno termina às 20:30." },
          ],
        },
        { line: 26, message: "Confira o intervalo desta jornada." },
      ],
    });
    const html = renderToStaticMarkup(<WorkbookError message={message} diagnostics={diagnostics} />);

    expect(html).toMatch(/role="alert" tabindex="-1">Confira uma linha e a cobertura da filial/);
    expect(html.match(/Linha 26/g)).toHaveLength(3);
    expect(html.match(/<details\b[^>]* open=""/g)).toHaveLength(1);
    expect(html).toMatch(/Dados da planilha · 1 linha[\s\S]*Regras da escala · 1 linha[\s\S]*Marcações já salvas · 1 linha/);
    expect(html).toContain("Histórico do rascunho · 06/12/2026, 13/12/2026");
    expect(html).toContain("Regra da escala");
    expect(html).toContain("Planilha");
    expect(html).toContain("Rascunho");
    expect(html).toContain("Confira as folgas da semana.");
    expect(html).toContain("Confira a equipe da manhã.");
    expect(html).toContain("O turno termina às 20:30.");
    expect(html).toContain("Confira o intervalo desta jornada.");
  });

  it("exibe alertas gerais sem linha e mantém os detalhes do limite por período dos erros legados", () => {
    const general = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [],
      general: [{ source: "DRAFT", title: "Afastamento existente", message: "Confira os registros do rascunho." }],
    });
    const html = renderToStaticMarkup(<WorkbookError message="Confira o rascunho." diagnostics={general} />);
    expect(html).toContain("Confira os registros do rascunho.");
    expect(html).not.toContain("Linhas para conferir");

    const legacy = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [
        {
          line: 18,
          message: "Corrija o Horário proposto.",
          clock: ["08:00", "13:15", "14:15", "17:00"],
          workMinutes: 480,
          periods: [{ period: "BEFORE", start: "08:00", end: "13:15", minutes: 315, maxMinutes: 300 }],
        },
      ],
    });
    const legacyHtml = renderToStaticMarkup(<WorkbookError message="Há um trecho acima do limite." diagnostics={legacy} />);
    for (const value of ["Linha 18", "Antes do intervalo", "08:00–13:15", "05:15", "05:00", "terminar até <strong>13:00</strong>"]) {
      expect(legacyHtml).toContain(value);
    }
  });

  it("separa origens diferentes mesmo quando elas apontam para a mesma linha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [
        { line: 19, message: "O horário não cabe na jornada.", source: "RULE" },
        {
          line: 8,
          message: "Use T ou F nesta célula.",
          source: "FILE",
          checks: [
            {
              source: "FILE",
              title: "Marcação desconhecida",
              message: "Use T ou F nesta célula.",
              dates: ["2026-12-15"],
            },
          ],
        },
        { line: 19, message: "Confira a folga fixa desta semana.", source: "DRAFT" },
      ],
    });
    const html = renderToStaticMarkup(<WorkbookError message="Confira as linhas abaixo." diagnostics={diagnostics} />);

    expect(html).toMatch(/Linha 8[\s\S]*15\/12\/2026[\s\S]*Linha 19[\s\S]*O horário não cabe[\s\S]*Confira a folga fixa/);
    expect(html.match(/Linha 19/g)).toHaveLength(2);
  });
});
