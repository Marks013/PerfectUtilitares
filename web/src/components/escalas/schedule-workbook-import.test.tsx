import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleWorkbookDiagnosticsSchema } from "@/lib/escalas/schedule-workbook-contracts";
import { ScheduleWorkbookImport, WorkbookCoverageNotice, WorkbookError, WorkbookMarkingNotice, WorkbookPreviewPeriod, WorkbookPublicationNotice } from "./schedule-workbook-import";

const ui = vi.hoisted(() => {
  type Change = { target: { value?: string; files?: File[]; checked?: boolean }; currentTarget: { value: string } };
  type Control = { children?: unknown; type?: string; name?: string; disabled?: boolean; min?: string; value?: string;
    onClick?: () => void; onChange?: (event: Change) => void };
  const controls = new Map<string, Control>();
  return { state: [] as unknown[], refs: [] as { current: unknown }[], cursor: 0, refCursor: 0, controls,
    capture(element: unknown, value: unknown) {
      const props = value as Control | undefined;
      if (element === "button" && typeof props?.children === "string") controls.set(props.children, props);
      if ((element === "select" || element === "input") && props?.name) controls.set(props.name, props);
      if (element === "input" && props?.type === "file") controls.set("workbook-file", props);
      if (element === "input" && props?.type === "checkbox") controls.set("workbook-check", props);
    },
  };
});
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useId: () => "workbook-test",
  useEffect: () => undefined,
  useState<T>(initial?: T) {
    const slot = ui.cursor++;
    if (!(slot in ui.state)) ui.state[slot] = initial;
    return [ui.state[slot], (next: T | ((previous: T) => T)) => {
      ui.state[slot] = typeof next === "function" ? (next as (previous: T) => T)(ui.state[slot] as T) : next;
    }];
  },
  useRef<T>(initial: T) {
    const slot = ui.refCursor++;
    ui.refs[slot] ??= { current: initial };
    return ui.refs[slot];
  },
}));
vi.mock("react/jsx-runtime", async original => {
  const actual = await original<typeof import("react/jsx-runtime")>();
  const capture = (factory: typeof actual.jsx) => (...args: Parameters<typeof actual.jsx>) => {
    ui.capture(args[0], args[1]);
    return factory(...args);
  };
  return { ...actual, jsx: capture(actual.jsx), jsxs: capture(actual.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const actual = await original<typeof import("react/jsx-dev-runtime")>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    ui.capture(args[0], args[1]);
    return actual.jsxDEV(...args);
  } };
});

describe("confirmação de afastamentos antes de aplicar o XLSX", () => {
  const workspace = { id: "draft", revision: 5 };
  function render(onApplied: (saved: { id: string; revision: number }) => boolean) {
    ui.cursor = 0;
    ui.refCursor = 0;
    ui.controls.clear();
    return renderToStaticMarkup(ScheduleWorkbookImport({ workspace, disabled: false, onApplied }));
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
  function warnings() {
    return {
      absenceWarnings: { issues: [{ line: 22, message: "Registro mantido.", checks: [{ source: "DRAFT",
        title: "Afastamento salvo", message: "A marcação da planilha diverge do rascunho.", dates: ["2026-12-14"] }] }] },
      missingPeopleWarnings: { issues: [], general: [{ source: "DRAFT", title: "Colaborador ausente do arquivo", message: "Pessoa sintética permanece no rascunho." }] },
    };
  }
  const challenge = () => ({
    absenceRequests: [{ line: 12, startDate: "2026-12-29", lastMarkedDate: "2026-12-31", name: "Pessoa sintética", registration: "0007" }],
    ...warnings(),
  });
  beforeEach(() => { ui.state.length = 0; ui.refs.length = 0; });
  afterEach(() => vi.unstubAllGlobals());

  it("orienta como trocar um arquivo incompatível e associa a mensagem ao campo", () => {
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
    expect(fetch).not.toHaveBeenCalled();
    const longName = `folgas-${"FILIALICARAIMA".repeat(10)}.xlsx`;
    selectFile(longName);
    const accepted = render(onApplied);
    expect(accepted).not.toContain('aria-invalid="true"');
    expect(accepted).toContain(`<bdi>${longName}</bdi>`);
    expect(accepted).toContain('aria-describedby="workbook-test-help"');
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(false);
  });

  it("reconfere os dados editados e aplica apenas o último conjunto confirmado", async () => {
    const onApplied = vi.fn(() => true);
    const commands: unknown[] = [];
    const preview = { previewId: "preview", people: 1, restChanges: 0, clockChanges: 0, preserved: 0,
      fixed: [], newShifts: [], dateRanges: [{ from: "2026-12-29", to: "2026-12-31" }], ...warnings() };
    const fetch = vi.fn(async (_endpoint: string, request: RequestInit) => {
      const command = JSON.parse(String((request.body as FormData).get("command")));
      commands.push(command);
      if (!command.absenceConfirmations) return Response.json(challenge());
      if (command.action === "PREVIEW") return Response.json({ preview: { ...preview, previewId: command.absenceConfirmations[0].returnDate ? "dated" : "open" } });
      return Response.json({ workspace: { ...workspace, revision: 6 } });
    });
    vi.stubGlobal("fetch", fetch);
    render(onApplied);
    selectFile("planilha.xlsx");
    render(onApplied);
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Novos afastamentos na planilha"));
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
    fill("absence-return-date", "2027-01-02");
    render(onApplied);
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Aplicar ao rascunho"));
    expect(commands[1]).toMatchObject({ action: "PREVIEW", absenceConfirmations: [
      { line: 12, markedStartDate: "2026-12-29", startDate: "2026-12-29", returnDate: "2027-01-02", reason: "VACATION" },
    ] });
    expect(render(onApplied)).toContain("Os afastamentos já salvos serão preservados.");

    fill("absence-return-mode", "OPEN");
    expect(render(onApplied)).not.toContain("Aplicar ao rascunho");
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Aplicar ao rascunho"));
    click("Aplicar ao rascunho");
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ id: workspace.id, revision: workspace.revision + 1 }));
    expect(commands[3]).toMatchObject({ action: "APPLY", previewId: "open", expectedRevision: 5, absenceConfirmations: [
      { line: 12, markedStartDate: "2026-12-29", startDate: "2026-12-29", returnDate: null, reason: "VACATION" },
    ] });
    expect(render(onApplied)).toContain("Planilha aplicada ao rascunho.");
  });

  it("limpa os afastamentos pendentes ao selecionar outra planilha", async () => {
    const onApplied = vi.fn(() => true);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(challenge())));
    render(onApplied);
    selectFile("primeira.xlsx");
    render(onApplied);
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Novos afastamentos na planilha"));
    fill("absence-reason", "MEDICAL_CERTIFICATE");
    selectFile("nova.xlsx");
    const html = render(onApplied);
    expect(html).not.toContain("Novos afastamentos na planilha");
    expect(html).not.toContain("Afastamentos para conferir.");
    expect(ui.controls.get("Conferir mudanças")?.disabled).toBe(false);
  });

  it("exige conferir novamente a troca explícita de uma linha e não reaproveita a escolha em outro arquivo", async () => {
    const onApplied = vi.fn(() => true);
    const commands: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_endpoint: string, request: RequestInit) => {
      const command = JSON.parse(String((request.body as FormData).get("command")));
      commands.push(command);
      if (command.action === "APPLY") return Response.json({ workspace: { ...workspace, revision: 6 } });
      const replaced = command.replaceManualClockLines?.includes(54);
      return Response.json({ preview: { previewId: replaced ? "reviewed" : "initial", people: 1, restChanges: 0,
        clockChanges: replaced ? 7 : 0, preserved: 0, fixed: [], newShifts: [],
        manualClockChoices: replaced ? [] : [{ line: 54, days: 7 }], dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }] } });
    }));
    render(onApplied);
    selectFile("origem.xlsx");
    render(onApplied);
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Usar o horário da linha 54 (7 dias de trabalho)"));
    expect(ui.controls.get("workbook-check")?.onChange).toBeTypeOf("function");
    ui.controls.get("workbook-check")?.onChange?.({ target: { checked: true }, currentTarget: { value: "" } });
    expect(render(onApplied)).toContain("novamente");
    expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(true);
    click("Conferir mudanças");
    await vi.waitFor(() => {
      expect(render(onApplied)).toContain("Dias com horário alterado</dt><dd>7</dd>");
      expect(ui.controls.get("Aplicar ao rascunho")?.disabled).toBe(false);
    });
    click("Aplicar ao rascunho");
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(commands[2]).toMatchObject({ action: "APPLY", previewId: "reviewed", replaceManualClockLines: [54] });
    render(onApplied);
    selectFile("nova.xlsx");
    render(onApplied);
    click("Conferir mudanças");
    await vi.waitFor(() => expect(render(onApplied)).toContain("Usar o horário da linha 54"));
    expect(commands[3]).not.toHaveProperty("replaceManualClockLines");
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
      issues: [[7, "2026-12-15"], [9, "2026-12-16"]].map(([line, date]) => ({
        line,
        message: "Marcação não reconhecida.",
        checks: [{ source: "FILE", title: "Marcação não reconhecida", message: "Use uma marcação válida.", action: "Confira a legenda.", column: "Calendário", dates: [date] }],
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

  it("mostra linha sem marcação como aviso de conferência", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [
      { line: 5, source: "FILE", message: "Aline (matrícula 0001) está sem marcações. As marcações do rascunho serão mantidas." },
    ] });
    const html = renderToStaticMarkup(<WorkbookMarkingNotice diagnostics={diagnostics} />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Você pode aplicar a planilha ao rascunho.");
    expect(html).toContain("Linha 5");
    expect(html).toContain("Aline (matrícula 0001)");
    expect(html).not.toContain('role="alert"');
  });

  it("apresenta falta de estimativa como aviso de cobertura, fora das pendências de aprovação", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [],
      general: [{ source: "DRAFT", title: "Falta estimativa de cobertura",
        message: "Setor Caixa: 1 dia sem estimativa.", dates: ["2026-12-28"], action: "Consulte a presença prevista na grade." }],
    });
    const html = renderToStaticMarkup(<WorkbookCoverageNotice diagnostics={diagnostics} />);
    expect(html).toContain("Cobertura para conferência.");
    expect(html).toContain("Você pode aplicar a planilha.");
    expect(html).toContain("As estimativas são calculadas automaticamente");
    expect(html).toContain("mínimos confirmados");
    expect(html).toContain("Setor Caixa");
    expect(html).toContain("Como conferir.");
    expect(html).not.toContain("Como corrigir.");
    expect(html).not.toContain("Pendências antes da aprovação");
  });

  it("mostra pendências com data e setor separadas de erros que bloqueiam a importação", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [{ line: 5, message: "Confira a linha.", checks: [{ source: "DRAFT", title: "Dia sem marcação",
        message: "Dia ainda sem trabalho, folga ou afastamento.", dates: ["2026-12-28"] }] }],
      general: [{ source: "RULE", title: "Mínimo confirmado não atendido",
        message: "Setor Caixa: 1 presente, mínimo 2.", dates: ["2026-12-28"] }],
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
        { line: 26, message: "Distribuição de folgas", checks: [
          { source: "FILE", title: "Folgas na semana", message: "Foram marcadas três folgas." },
          { source: "HISTORY", title: "Domingos seguidos", message: "O domingo anterior já estava trabalhado.", dates: ["2026-12-06", "2026-12-13"] },
          { source: "DRAFT", title: "Dia protegido", message: "O rascunho já tem um afastamento." },
          { source: "RULE", title: "Carga semanal", message: "A semana ficou com 33h36.", action: "Confira as folgas da semana." },
          { source: "RULE", title: "Fechamento", message: "O turno termina às 20:30." },
        ] },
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
      issues: [{ line: 18, message: "Corrija o Horário proposto.", clock: ["08:00", "13:15", "14:15", "17:00"], workMinutes: 480,
        periods: [{ period: "BEFORE", start: "08:00", end: "13:15", minutes: 315, maxMinutes: 300 }] }],
    });
    const legacyHtml = renderToStaticMarkup(<WorkbookError message="Há um trecho acima do limite." diagnostics={legacy} />);
    for (const value of ["Linha 18", "Antes do intervalo", "08:00–13:15", "05:15", "05:00", "terminar até <strong>13:00</strong>"]) {
      expect(legacyHtml).toContain(value);
    }
  });

  it("separa origens diferentes mesmo quando elas apontam para a mesma linha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [
      { line: 19, message: "O horário não cabe na jornada.", source: "RULE" },
      { line: 8, message: "Use T ou F nesta célula.", source: "FILE", checks: [{
        source: "FILE", title: "Marcação desconhecida", message: "Use T ou F nesta célula.", dates: ["2026-12-15"],
      }] },
      { line: 19, message: "Confira a folga fixa desta semana.", source: "DRAFT" },
    ] });
    const html = renderToStaticMarkup(<WorkbookError message="Confira as linhas abaixo." diagnostics={diagnostics} />);

    expect(html).toMatch(/Linha 8[\s\S]*15\/12\/2026[\s\S]*Linha 19[\s\S]*O horário não cabe[\s\S]*Confira a folga fixa/);
    expect(html.match(/Linha 19/g)).toHaveLength(2);
  });
});
