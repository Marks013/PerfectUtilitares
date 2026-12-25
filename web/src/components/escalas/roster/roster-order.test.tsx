import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { readSheet } from "read-excel-file/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CellEditor, Roster } from "./roster";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { exportEscalaPdf, exportEscalaXlsx } from "@/lib/escalas/export/export";
import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";

// Exercise the existing filter/page render states without adding a browser or DOM runtime.
const state = vi.hoisted(() => ({
  filter: "",
  sector: "",
  page: 0,
  textState: 0,
  review: undefined as EscalaRecoveryRequest | undefined,
  reviewEffect: undefined as (() => void) | undefined,
  setPage: vi.fn(),
  focus: null as string | null,
  setFocus: vi.fn(),
  captureBulk: false,
  nullState: 0,
  bulk: null as unknown,
  buttons: new Map<string, { disabled?: boolean; pressed?: boolean; click?: () => void }>(),
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const textIndex = initial === "" ? state.textState++ : -1;
      const value = textIndex === 2 ? state.filter : textIndex === 3 ? state.sector : initial === 0 ? state.page : initial;
      const isBulk = state.captureBulk && initial === null && state.nullState++ === 1;
      const [current, setCurrent] = actual.useState(isBulk ? state.bulk : value);
      const setBulk = (next: unknown) => {
        state.bulk = typeof next === "function" ? next(state.bulk) : next;
      };
      return [current, isBulk ? setBulk : initial === 0 && state.review ? state.setPage : setCurrent];
    },
    useEffect: (effect: Parameters<typeof actual.useEffect>[0], dependencies?: Parameters<typeof actual.useEffect>[1]) => {
      if (state.review && dependencies?.[0] === state.review) state.reviewEffect = effect;
      actual.useEffect(effect, dependencies);
    },
  };
});
vi.mock("react/jsx-dev-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  return {
    ...actual,
    jsxDEV(...args: Parameters<typeof actual.jsxDEV>) {
      if (state.captureBulk && args[0] === "button") {
        const props = args[1] as { "aria-label"?: string; "aria-pressed"?: boolean; children?: string; disabled?: boolean; onClick?: () => void };
        const label = props["aria-label"] ?? (typeof props.children === "string" ? props.children : undefined);
        if (label) state.buttons.set(label, { disabled: props.disabled, pressed: props["aria-pressed"], click: props.onClick });
      }
      return actual.jsxDEV(...args);
    },
  };
});

vi.mock("./roster-focus", () => ({ useRosterFocus: () => [state.focus, state.setFocus] }));

function fixture() {
  const input = newInput("06", "Loja sintética", "2026-12", 42);
  input.shifts = [
    {
      id: "early",
      name: "Primeiro intervalo",
      segments: [
        { start: 480, end: 690, kind: "WORK" },
        { start: 690, end: 810, kind: "BREAK" },
        { start: 810, end: 1104, kind: "WORK" },
      ],
    },
    {
      id: "later-break",
      name: "Outro intervalo",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 840, kind: "BREAK" },
        { start: 840, end: 1104, kind: "WORK" },
      ],
    },
    {
      id: "late",
      name: "Tarde",
      segments: [
        { start: 576, end: 746, kind: "WORK" },
        { start: 746, end: 866, kind: "BREAK" },
        { start: 866, end: 1200, kind: "WORK" },
      ],
    },
  ];
  const person = (id: string, name: string, role: string, shift: string, sector = "Açougue") => ({
    ...newEmployee(42, shift),
    id,
    registration: id,
    name,
    role,
    sector,
  });
  input.employees = [
    person("7", "Ana Tarde", "Operador", "late"),
    person("6", "Aline Outro Intervalo", "Operador", "later-break"),
    person("5", "Zélia Manhã", "Operador", "early"),
    person("4", "Bia Manhã", "Operador", "early"),
    { ...person("3", "Zoe Encarregada", "ENC. SETOR", "early"), scheduleMode: "UNTIMED" as const },
    person("2", "Zoe Auxiliar", "Auxiliar", "late"),
    person("8", "Aline Outro Setor", "Auxiliar", "early", "Padaria"),
    { ...person("1", "Aprendiz Excluído", "Auxiliar", "early"), planningEnabled: false, planningExclusionReason: "Fora da população mensal" },
  ];
  input.assignments = input.employees.flatMap(person => [
    {
      employeeId: person.id,
      date: "2026-12-01",
      kind: person.scheduleMode === "UNTIMED" ? ("DUTY" as const) : ("WORK" as const),
      ...(person.scheduleMode === "UNTIMED" ? {} : { shiftId: person.shiftIds[0] }),
    },
    { employeeId: person.id, date: "2026-12-02", kind: "OFF" as const, locked: true },
    { employeeId: person.id, date: "2026-12-25", kind: "HOLIDAY" as const },
  ]);
  return input;
}

function render(input: EscalaInput, mode: "rest" | "hours" | "both" = "rest", order?: EscalaDisplayOrder, hoursDate?: string) {
  state.textState = 0;
  const html = renderToStaticMarkup(
    <Roster
      input={input}
      validation={null}
      disabled={false}
      onChange={vi.fn()}
      permissions={{ canUnlock: true }}
      display={{ mode, order, hoursDate, onOrderChange: vi.fn(), review: state.review }}
    />,
  );
  const monthly = html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>"));
  const names = [...monthly.matchAll(/<th scope="row"[^>]*><span[^>]*>[^<]+? - ([^<]+)<\/span>/g)].map(match => match[1]);
  return { html, monthly, names };
}

beforeEach(() => {
  state.filter = "";
  state.sector = "";
  state.page = 0;
  state.textState = 0;
  state.review = undefined;
  state.reviewEffect = undefined;
  state.setPage.mockClear();
  state.captureBulk = false;
  state.nullState = 0;
  state.bulk = null;
  state.buttons.clear();
  state.focus = null;
  state.setFocus.mockClear();
});

function multiPageFixture() {
  const input = fixture();
  input.employees = Array.from({ length: 21 }, (_, index) => ({
    ...newEmployee(42, "early"),
    id: `p${index}`,
    registration: String(index + 1),
    name: `Pessoa ${String(21 - index).padStart(2, "0")}`,
    sector: "Loja",
    role: "Operador",
  }));
  input.assignments = input.employees.map(person => ({ employeeId: person.id, date: "2026-12-01", kind: "WORK", shiftId: "early" }));
  return input;
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("monthly roster presentation order", { timeout: 30_000 }, () => {
  it("offers distinct holiday entries for ENC and the team only to an authorized branch editor", () => {
    const input = fixture();
    input.policy.closedDates = ["2026-12-25"];
    input.policy.holidayDates = ["2026-12-25"];
    const operator: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read", "workspace.save", "schedule.apply"] }],
    };
    const grade = (access: EscalaClientAccess, published = false) =>
      renderToStaticMarkup(
        <EscalaAccessProvider value={access}>
          <Roster
            input={input}
            validation={null}
            disabled={false}
            onChange={vi.fn()}
            holidays={{ workspaceId: "grade-06", revision: 2 }}
            permissions={{ published, canUnlock: false }}
            display={{ mode: "rest" }}
          />
        </EscalaAccessProvider>,
      );
    const editable = grade(operator);
    expect(editable).toContain("Zoe Encarregada, 25/12/2026: feriado fechado. Lançar trabalho no feriado · ENC");
    expect(editable).toContain("Bia Manhã, 25/12/2026: feriado fechado. Lançar trabalho no feriado · colaborador");
    expect(grade({ ...operator, branches: [{ ...operator.branches[0], code: "07" }] })).not.toContain("Lançar trabalho no feriado");
    expect(grade(operator, true)).not.toContain("Lançar trabalho no feriado");
  });

  it("shows an outbound training day instead of a local work shift, without hiding the adjacent rest", () => {
    const input = fixture();
    input.trainingTransfers = [
      {
        id: "training",
        direction: "OUTBOUND",
        employeeId: "4",
        employeeName: "Bia Manhã",
        registration: "4",
        peerBranchCode: "07",
        peerWorkspaceId: "peer",
        startDate: "2026-12-01",
        endDate: "2026-12-02",
        days: [
          { date: "2026-12-01", kind: "WORK", clockLabel: "08:00–18:24", paidMinutes: 504 },
          { date: "2026-12-02", kind: "OFF" },
        ],
      },
    ];
    const row = (date: string) =>
      render(input, "hours", undefined, date)
        .monthly.split("<tr")
        .find(line => line.includes('title="Bia Manhã"'));
    const away = row("2026-12-01");
    expect(away).toContain("Em treinamento na filial 07");
    expect(away).not.toContain("08:00");
    expect(away).not.toContain("<button");
    const off = row("2026-12-02");
    expect(off).toContain("Folga");
    expect(off).not.toContain("<button");
  });

  it("does not build shift summary rows before the disclosure is opened", () => {
    const { html } = render(fixture());
    expect(html).toContain(">Turnos utilizados na escala</summary>");
    expect(html).not.toContain('aria-label="Turnos utilizados na escala"');
    expect(html).not.toContain("Intervalos não contam como atendimento.");
  });

  it("previews multiple days for one employee without enabling folgas or writing before confirmation", () => {
    const input = fixture();
    const onChange = vi.fn(),
      changeAbsence = vi.fn(async () => true);
    const editor: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read", "workspace.save", "schedule.apply", "employee.manage"] }],
    };
    const view = () => {
      state.textState = 0;
      state.nullState = 0;
      state.buttons.clear();
      return renderWithQueries(
        <EscalaAccessProvider value={editor}>
          <Roster
            input={input}
            validation={null}
            disabled={false}
            onChange={onChange}
            permissions={{ canUnlock: false }}
            display={{ mode: "rest" }}
            absences={{ change: changeAbsence, editDisabled: false }}
          />
        </EscalaAccessProvider>,
      );
    };
    const cell = (name: string, date: string) => [...state.buttons].find(([label]) => label.startsWith(`${name}, ${date}:`))?.[1];
    const click = (label: string) => {
      const button = state.buttons.get(label);
      expect(button).toBeDefined();
      expect(button?.disabled).not.toBe(true);
      button?.click?.();
    };
    state.captureBulk = true;
    vi.stubGlobal("window", { cancelAnimationFrame: vi.fn(), requestAnimationFrame: vi.fn() });
    try {
      view();
      click("Selecionar dias de trabalho");
      view();
      expect(cell("Bia Manhã", "02/12/2026")?.disabled).toBe(true);
      cell("Bia Manhã", "03/12/2026")?.click?.();
      expect(view()).toContain("Bia Manhã · 1 dia selecionado");
      expect(cell("Bia Manhã", "03/12/2026")?.pressed).toBe(true);
      expect(cell("Ana Tarde", "03/12/2026")?.disabled).toBe(true);
      click("Limpar dias selecionados");
      expect(view()).not.toContain("Bia Manhã · 1 dia selecionado");
      expect(state.buttons.get("Selecionar dias de trabalho")?.pressed).toBe(true);
      expect(cell("Ana Tarde", "03/12/2026")?.disabled).toBe(false);
      expect(onChange).not.toHaveBeenCalled();
      cell("Bia Manhã", "03/12/2026")?.click?.();
      view();
      cell("Bia Manhã", "04/12/2026")?.click?.();
      view();
      click("Conferir dias selecionados");
      const review = view();
      expect(review).toContain("Confira os dias antes de aplicar");
      expect(review).toContain("Aplicar trabalho nos dias selecionados");
      expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
      click("Voltar à seleção");
      expect(view()).toContain("Bia Manhã · 2 dias selecionados");
      expect(window.requestAnimationFrame).toHaveBeenCalledTimes(2);
      click("Conferir dias selecionados");
      view();
      expect(onChange).not.toHaveBeenCalled();
      click("Aplicar trabalho nos dias selecionados");
      expect(onChange).toHaveBeenCalledOnce();
      expect(onChange.mock.calls[0][0].assignments).toEqual([
        ...input.assignments,
        { employeeId: "4", date: "2026-12-03", kind: "WORK", shiftId: "early", locked: false },
        { employeeId: "4", date: "2026-12-04", kind: "WORK", shiftId: "early", locked: false },
      ]);
      view();
      click("Selecionar dias de afastamento");
      view();
      cell("Bia Manhã", "03/12/2026")?.click?.();
      view();
      cell("Bia Manhã", "05/12/2026")?.click?.();
      view();
      expect(view()).toContain("Bia Manhã · 3 dias selecionados: 03/12/2026, 04/12/2026, 05/12/2026");
      click("Conferir dias selecionados");
      expect(view()).toContain('aria-label="Confirmar afastamento em lote"');
      expect(changeAbsence).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers closed-holiday completion only in an editable draft with missing cells", () => {
    const input = fixture();
    input.policy = { ...input.policy, holidayDates: ["2026-12-25"], closedDates: ["2026-12-25"], paidHolidayDates: ["2026-12-25"] };
    input.assignments = input.assignments.filter(day => day.date !== "2026-12-25" || day.employeeId !== "7");
    const render = (access: EscalaClientAccess, published = false) => {
      state.textState = 0;
      return renderToStaticMarkup(
        <EscalaAccessProvider value={access}>
          <Roster
            input={input}
            validation={null}
            disabled={false}
            onChange={vi.fn()}
            permissions={{ published, canUnlock: false }}
            display={{ mode: "rest" }}
          />
        </EscalaAccessProvider>,
      );
    };
    const viewer: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read"] }],
    };
    const editor: EscalaClientAccess = {
      ...viewer,
      branches: [{ ...viewer.branches[0], capabilities: ["workspace.read", "workspace.save", "schedule.apply"] }],
    };
    expect(render(editor)).toContain("Há 1 célula vazia em feriado fechado.");
    expect(render(editor)).toContain("Preencher feriados fechados");
    expect(render(viewer)).not.toContain("Preencher feriados fechados");
    expect(render(editor, true)).not.toContain("Preencher feriados fechados");
    input.assignments.push({ employeeId: "7", date: "2026-12-25", kind: "HOLIDAY" });
    expect(render(editor)).not.toContain("Preencher feriados fechados");
  });

  it("lets a read-only branch operator consult vacations from the rest roster", () => {
    const input = fixture();
    const viewer: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read"] }],
    };
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={viewer}>
        <Roster input={input} validation={null} disabled={true} onChange={vi.fn()} permissions={{ canUnlock: false }} display={{ mode: "rest" }} />
      </EscalaAccessProvider>,
    );
    expect(html).toMatch(/<button type="button"[^>]* aria-label="Consultar início de férias de Ana Tarde">Consultar início de férias<\/button>/);
    expect(html).not.toContain("Consultar início de férias de Aprendiz Excluído");
    expect(render(input, "hours").html).not.toContain("Consultar início de férias");
    const otherBranch = { ...viewer, branches: [{ ...viewer.branches[0], code: "10" }] };
    const foreign = renderToStaticMarkup(
      <EscalaAccessProvider value={otherBranch}>
        <Roster input={input} validation={null} disabled={true} onChange={vi.fn()} permissions={{ canUnlock: false }} display={{ mode: "rest" }} />
      </EscalaAccessProvider>,
    );
    expect(foreign).not.toContain("Consultar início de férias");
  });

  it.each(["schedule", "name"] as const)("keeps a reconciled reduced-hours day consultable or editable in %s order", order => {
    const input = fixture();
    const employee = input.employees[0];
    employee.planningEnabled = false;
    employee.planningExclusionReason =
      "Jornada principal importada de até 6h, inclusive: fora da geração, sem ampliar horários. Cadastro e registros protegidos permanecem guardados.";
    input.assignments = input.assignments.map(day => (day.employeeId === employee.id && day.date === "2026-12-01" ? { ...day, locked: false } : day));
    const before = structuredClone(input);
    const branch = { code: "06", label: "Filial 06", capabilities: ["workspace.read"] as const };
    const viewer: EscalaClientAccess = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador", branches: [branch] };
    const editor: EscalaClientAccess = { ...viewer, branches: [{ ...branch, capabilities: ["workspace.read", "workspace.save", "schedule.apply"] }] };
    const roster = (access: EscalaClientAccess, mode: "rest" | "hours" = "rest", published = false) => {
      state.textState = 0;
      const html = renderToStaticMarkup(
        <EscalaAccessProvider value={access}>
          <Roster
            input={input}
            validation={null}
            disabled={published}
            onChange={vi.fn()}
            permissions={{ canUnlock: false, published }}
            display={{ mode, order }}
            absences={{ openEnded: ["2"] }}
          />
        </EscalaAccessProvider>,
      );
      return html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>"));
    };
    const consult = roster(viewer);
    expect(consult).toMatch(/<button[^>]*aria-label="Ana Tarde, 01\/12\/2026: Turno planejado T03\. Consultar dia"/);
    expect(roster(editor)).toMatch(/<button[^>]*aria-label="Ana Tarde, 01\/12\/2026: Turno planejado T03\. Editar dia"/);
    expect(consult).not.toMatch(/Aprendiz Excluído|Zoe Auxiliar|Não incluído/);
    expect(roster(viewer, "rest", true)).not.toContain("Ana Tarde");
    expect(roster(viewer, "hours", true)).not.toContain("Ana Tarde");
    expect(input).toEqual(before);
  });

  it("displays and searches the original registration, preserving leading zeros", () => {
    const input = fixture();
    input.employees[0].registration = "0007";
    for (const mode of ["rest", "hours"] as const) {
      const { monthly } = render(input, mode);
      expect(monthly).toContain("0007 - Ana Tarde");
    }
    state.filter = "0007";
    expect(render(input).names).toEqual(["Ana Tarde"]);
  });

  it("lets Atacado mark a weekday rest without hiding dated clock changes", () => {
    const input = { ...fixture(), branchCode: "10", branchName: "Atacado" };
    const employee = input.employees[0];
    const assignment = { employeeId: employee.id, date: "2026-12-01", kind: "WORK", shiftId: employee.shiftIds[0], locked: false } as const;
    const admin: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
    const onApply = vi.fn();
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={admin}>
        <CellEditor
          input={input}
          employee={employee}
          date={assignment.date}
          assignment={assignment}
          canSetFixedRest
          canUnlock
          onEditSchedule={vi.fn()}
          onApply={onApply}
          onCancel={vi.fn()}
        />
      </EscalaAccessProvider>,
    );
    expect(html).not.toContain("folgas fixas aos sábados e domingos");
    expect(html).toContain("Alterar horário a partir deste dia");
    expect(html).toContain("Marcar folga");
    expect(html).toContain("Marcar trabalho");
    expect(onApply).not.toHaveBeenCalled();
    expect(assignment.kind).toBe("WORK");
  });

  it("oferece folga semanal no dia da grade para administração e operador autorizado", () => {
    const input = fixture();
    const employee = { ...input.employees[0], activeFrom: "2026-12-01" };
    const branch = { code: "06", label: "Filial 06", capabilities: ["workspace.save", "schedule.apply", "employee.manage"] as const };
    const operator: EscalaClientAccess = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador", branches: [branch] };
    const admin: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
    const editor = (access: EscalaClientAccess, date = "2026-12-01") =>
      renderToStaticMarkup(
        <EscalaAccessProvider value={access}>
          <CellEditor
            input={input}
            employee={employee}
            date={date}
            canSetFixedRest
            canUnlock={false}
            assignment={input.assignments.find(day => day.employeeId === employee.id && day.date === date)}
            onApply={vi.fn()}
            onCancel={vi.fn()}
          />
        </EscalaAccessProvider>,
      );
    const saturday = "2026-12-19";
    input.restRulesVersion = 3;
    input.scheduleWorkbookDates = ["2026-12-01", saturday];
    input.assignments = input.assignments.map(day => (day.employeeId === employee.id && day.date === "2026-12-01" ? { ...day, locked: false } : day));
    input.assignments.push({ employeeId: employee.id, date: saturday, kind: "WORK", shiftId: employee.shiftIds[0], locked: false });
    expect(editor(operator)).toContain("Marcar folga fixa às terças-feiras");
    expect(editor(admin)).toContain("Marcar folga fixa às terças-feiras");
    expect(editor({ ...operator, branches: [{ ...branch, capabilities: ["workspace.save", "schedule.apply"] }] })).not.toContain("Marcar folga fixa");
    expect(editor({ ...operator, branches: [{ ...branch, code: "07" }] })).not.toContain("Marcar folga fixa");
    expect(editor(admin, "2026-12-25")).not.toContain("Marcar folga fixa");
    for (const access of [operator, admin]) {
      const html = editor(access, saturday);
      expect(html).toContain(">Marcar folga</button>");
      expect(html).toContain("Marcar folga fixa aos sábados");
      expect(html).toContain("A proposta automática mantém as folgas de sábado já fixas ou bloqueadas");
    }
    expect(editor({ ...operator, branches: [{ ...branch, code: "07" }] }, saturday)).not.toContain("Marcar folga");
  });

  it("não esconde a folga fixa no dia de trabalho quando duas folgas já estão marcadas", () => {
    const input = fixture(),
      employee = input.employees[0];
    const date = "2026-12-08",
      assignment = { employeeId: employee.id, date, kind: "WORK", shiftId: employee.shiftIds[0], locked: false } as const;
    input.assignments.push(
      assignment,
      { employeeId: employee.id, date: "2026-12-09", kind: "OFF", locked: false },
      { employeeId: employee.id, date: "2026-12-10", kind: "OFF", locked: true },
    );
    const operator: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.save", "schedule.apply", "employee.manage"] }],
    };
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={operator}>
        <CellEditor
          input={input}
          employee={employee}
          date={date}
          assignment={assignment}
          canSetFixedRest
          canUnlock={false}
          onApply={vi.fn()}
          onCancel={vi.fn()}
        />
      </EscalaAccessProvider>,
    );
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>Marcar folga fixa às terças-feiras/);
    expect(html).toContain(">Marcar folga</button>");
    expect(html).not.toContain("Folga móvel que será substituída");
  });

  it("keeps read-only cells and hours rows consultable without rendering day mutations", () => {
    const input = fixture();
    const employee = input.employees[0];
    const day = input.assignments.find(assignment => assignment.employeeId === employee.id && assignment.date === "2026-12-01");
    const viewer: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read"] }],
    };
    const onApply = vi.fn();
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={viewer}>
        <Roster input={input} validation={null} disabled={true} onChange={onApply} permissions={{ canUnlock: false }} display={{ mode: "both" }} />
      </EscalaAccessProvider>,
    );
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*aria-label="Ana Tarde, 01\/12\/2026: [^"]+Consultar dia"/);
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>Consultar dia<span[^>]*> · Ana Tarde, 01\/12\/2026/);
    const consult = renderToStaticMarkup(
      <EscalaAccessProvider value={viewer}>
        <CellEditor input={input} employee={employee} date="2026-12-01" assignment={day} canUnlock={false} onApply={onApply} onCancel={vi.fn()} />
      </EscalaAccessProvider>,
    );
    expect(consult).toContain("Na escala:");
    expect(consult).toContain("Fechar consulta");
    expect(consult).not.toMatch(/Marcar folga|Marcar trabalho|Conferir alteração|Alterar horário/);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("informa por extenso a duração dos turnos mistos nas células de folgas", () => {
    const input = fixture();
    const employee = { ...input.employees[0], shiftIds: ["short", "long"] };
    input.employees = [employee];
    input.mixed42Sectors = [employee.sector];
    input.shifts = [
      {
        id: "short",
        name: "Curto",
        segments: [
          { kind: "WORK", start: 480, end: 720 },
          { kind: "BREAK", start: 720, end: 780 },
          { kind: "WORK", start: 780, end: 1020 },
        ],
      },
      {
        id: "long",
        name: "Longo",
        segments: [
          { kind: "WORK", start: 480, end: 750 },
          { kind: "BREAK", start: 750, end: 930 },
          { kind: "WORK", start: 930, end: 1200 },
        ],
      },
    ];
    input.assignments = [
      { employeeId: employee.id, date: "2026-12-01", kind: "WORK", shiftId: "short" },
      { employeeId: employee.id, date: "2026-12-02", kind: "WORK", shiftId: "long", locked: true },
      { employeeId: employee.id, date: "2026-12-03", kind: "OFF" },
    ];
    const { monthly } = render(input);
    expect(monthly).toMatch(
      /title="Turno planejado T\d+, 8 horas de trabalho"[^>]*aria-label="Ana Tarde, 01\/12\/2026: Turno planejado T\d+, 8 horas de trabalho\. Consultar dia"><span>T8h<\/span>/,
    );
    expect(monthly).toMatch(
      /title="Turno planejado T\d+, 9 horas de trabalho"[^>]*aria-label="Ana Tarde, 02\/12\/2026: Turno planejado T\d+, 9 horas de trabalho, bloqueado\. Consultar dia"><span>T9h<\/span>/,
    );
    expect(monthly).toContain('aria-label="Ana Tarde, 03/12/2026: Folga. Consultar dia"');
  });

  it("routes managed absences to the branch team without removing legacy admin editing", () => {
    const input = fixture();
    const employee = input.employees[0];
    const admin: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
    const absence = { employeeId: employee.id, date: "2026-12-01", kind: "ABSENCE", locked: false } as const;
    const editor = (managedTeam: boolean, assignment?: typeof absence, readOnly?: boolean) =>
      renderToStaticMarkup(
        <EscalaAccessProvider value={admin}>
          <CellEditor
            input={input}
            employee={employee}
            date={absence.date}
            assignment={assignment}
            managedTeam={managedTeam}
            readOnly={readOnly}
            canSetFixedRest
            canUnlock
            onApply={vi.fn()}
            onCancel={vi.fn()}
            onEditSchedule={vi.fn()}
          />
        </EscalaAccessProvider>,
      );
    expect(editor(false)).toContain("Marcar afastamento");
    expect(editor(true)).not.toContain("Marcar afastamento");
    expect(editor(true)).toContain("Marcar folga fixa");
    expect(editor(true, absence)).toContain("use a área de equipe e afastamentos da filial");
    expect(editor(true, absence)).toContain("Fechar consulta");
    expect(editor(true, absence)).not.toContain("Conferir alteração");
    expect(editor(false, undefined, true)).not.toMatch(/Marcar folga|Conferir alteração/);
    expect(editor(false, undefined, true)).toContain("Alterar horário a partir deste dia");
  });

  it("exibe somente as datas do arquivo, tanto nas folgas como na seleção de horários", () => {
    const input: EscalaInput = { ...fixture(), scheduleWorkbookDates: ["2026-12-13", "2026-12-14", "2026-12-31"] };
    const { html } = render(input, "both");
    expect(html).toContain('value="2026-12-13"');
    expect(html).toContain('value="2026-12-31"');
    expect(html).not.toContain('value="2026-12-01"');
    expect(html).not.toContain('value="2026-12-12"');
    expect(input.assignments.some(day => day.date === "2026-12-01")).toBe(true);
  });

  it("keeps the rest grid visible and collapses only the daily hours controls by default", () => {
    const input = fixture();
    const { html } = render(input, "both");
    const hours = html.match(
      /<details(?![^>]*\bopen=)[^>]*aria-labelledby="escala-hours-title"[^>]*><summary[^>]*>Escala de horários<\/summary>([\s\S]*?)<\/details>/,
    );
    expect(hours?.[1]).toContain("Dia para consultar horários");
    expect(hours?.[1]).toContain("Horários da equipe, com rolagem horizontal");
    expect(html.slice(0, hours?.index)).toContain(">Escala de folgas</h3>");
    expect(render(input, "rest").html).not.toContain('id="escala-hours-title"');
  });

  it.each([
    ["rest", "Semana"],
    ["hours", "Dia para consultar horários"],
  ] as const)("groups search, sector, sort and active date controls in the %s roster", (mode, dateLabel) => {
    const { html } = render(fixture(), mode, "schedule");
    const toolbar = html.match(/<fieldset[^>]*><legend[^>]*>Filtros da grade<\/legend>([\s\S]*?)<p role="status"/)?.[1];
    expect(toolbar).toMatch(
      new RegExp(`>Buscar nome, matrícula ou cargo</label>[\\s\\S]*>Filtrar setor</label>[\\s\\S]*>Ordenar por</label>[\\s\\S]*>${dateLabel}</label>`),
    );
    expect(toolbar).not.toContain(">Visualização da escala</label>");
  });

  it("ordena os horários pelo período importado, sem usar o turno do histórico oculto", () => {
    const input = fixture(),
      date = "2026-12-13";
    input.employees = input.employees.filter(person => person.id === "4" || person.id === "6");
    input.scheduleWorkbookDates = [date];
    input.assignments = [
      { employeeId: "4", date: "2026-12-01", kind: "WORK", shiftId: "early" },
      { employeeId: "4", date, kind: "WORK", shiftId: "late" },
      { employeeId: "6", date, kind: "WORK", shiftId: "later-break" },
    ];
    expect(render(input, "hours", "schedule").names).toEqual(["Aline Outro Intervalo", "Bia Manhã"]);
  });

  it.each(["rest", "hours", "both"] as const)("keeps six-hour AM/PM employees visible in active %s tables", mode => {
    const input = fixture();
    const reference = input.employees.find(person => person.id === "4");
    const excludedReference = input.employees.find(person => person.id === "1");
    if (!reference || !excludedReference) throw new Error("Missing required synthetic roster fixtures");
    const originalSixHour = (id: string, name: string, weekday: string) => ({
      ...reference,
      id,
      registration: id,
      name,
      planningEnabled: true,
      scheduleMode: "TIMED" as const,
      weeklyHoursMode: "BRANCH" as const,
      sourceSchedule: { report: "FPRE136" as const, code: id, description: "Original de seis horas", weekday, saturday: weekday },
    });
    const short = [originalSixHour("six-am", "Pessoa Sintética AM", "06:00-12:00"), originalSixHour("six-pm", "Pessoa Sintética PM", "12:00-18:00")];
    input.employees = [reference, ...short, excludedReference];
    input.assignments = [{ employeeId: reference.id, date: "2026-12-01", kind: "WORK", shiftId: "early" }];
    const before = structuredClone(input);
    const { html } = render(input, mode);
    const activeHtml = html.split("Turnos utilizados na escala")[0];
    const activeTables = [...activeHtml.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)].map(match => match[1]);
    expect(activeTables).toHaveLength(mode === "both" ? 2 : 1);
    for (const table of activeTables) {
      expect(table).toContain(reference.name);
      expect(table).not.toContain("Aprendiz Excluído");
      for (const person of short) expect(table).toContain(person.name);
    }
    const excluded = html.slice(html.indexOf("colaborador(es) não incluído(s) — relação separada"));
    expect(excluded).toContain("colaborador(es) não incluído(s) — relação separada");
    for (const person of short) {
      const row = [...excluded.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].find(match => match[1].includes(person.name))?.[1];
      expect(row).toBeUndefined();
    }
    expect(input).toEqual(before);
  });

  it("orders both grids by sector, role and complete clock when the workspace uses its default order", () => {
    const input = fixture(),
      before = structuredClone(input);
    const { html, monthly, names } = render(input, "rest", "schedule");
    const expected = ["Zoe Auxiliar", "Zoe Encarregada", "Bia Manhã", "Zélia Manhã", "Aline Outro Intervalo", "Ana Tarde", "Aline Outro Setor"];
    expect(names).toEqual(expected);
    expect(monthly).not.toContain("Aprendiz Excluído");
    expect(monthly).toContain('data-kind="DUTY" data-code="ENC"');
    expect(monthly).toContain('data-kind="OFF" data-code="F" data-locked="true"');
    expect(monthly).toContain('<span aria-hidden="true">FE</span>');
    expect(html).toContain('<option value="schedule" selected="">Setor, cargo, horário, nome</option>');
    expect(html).toContain('<option value="name">Setor, nome</option>');
    expect(render(input, "hours", "schedule").names).toEqual(expected);
    expect(input).toEqual(before);
  });

  it("keeps alphabetical rest rows in the screen, PDF and XLSX even when their clocks rank in reverse", async () => {
    const input = fixture();
    input.employees = [
      { ...newEmployee(42, "late"), id: "c", registration: "9103", name: "Pessoa Alfa", role: "Operador", sector: "Setor 02" },
      { ...newEmployee(42, "later-break"), id: "b", registration: "9102", name: "Pessoa Central", role: "Operador", sector: "Setor 2" },
      { ...newEmployee(42, "early"), id: "a", registration: "9101", name: "Pessoa Zeta", role: "Operador", sector: "Setor 02" },
    ];
    input.assignments = input.employees.map(person => ({ employeeId: person.id, date: "2026-12-01", kind: "WORK", shiftId: person.shiftIds[0] }));
    const workspace: EscalaWorkspace = {
      id: "rest-sector-order",
      revision: 1,
      status: "DRAFT",
      input,
      canEdit: true,
      canPublish: false,
      updatedAt: "2026-12-01",
      validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    };
    const { names } = render(input, "rest", "name");
    const expected = ["Pessoa Alfa", "Pessoa Zeta", "Pessoa Central"];
    expect(names).toEqual(expected);
    const sheet = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "rest")), "Escala");
    expect(sheet.filter(row => typeof row[2] === "string" && row[2].startsWith("Pessoa ")).map(row => row[2])).toEqual(expected);

    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(workspace, "rest", { separateSectors: true })));
    try {
      const document = await task.promise;
      const pdfNames: string[] = [];
      for (let page = 1; page <= document.numPages; page++) {
        const content = await (await document.getPage(page)).getTextContent();
        const text = content.items
          .filter(item => "str" in item)
          .map(item => item.str)
          .join(" ")
          .replace(/\s+/g, " ");
        pdfNames.push(...[...text.matchAll(/\b910[1-3] - (Pessoa (?:Alfa|Central|Zeta))\b/g)].map(match => match[1]));
      }
      expect(pdfNames).toEqual(expected);
    } finally {
      await task.destroy();
    }
  });

  it("marks the inherited rest on a closed holiday without making the day editable", () => {
    const input = fixture();
    input.assignments = input.assignments.map(assignment =>
      assignment.employeeId === "4" && assignment.date === "2026-12-25" ? { ...assignment, carriedHolidayRest: true as const } : assignment,
    );
    const { html, monthly } = render(input, "both");
    expect(monthly).toContain('<span aria-hidden="true">FE*</span>');
    expect(monthly).toContain('<span aria-hidden="true">FE</span>');
    expect(monthly).toMatch(/<span class="sr-only">Bia Manhã, [^<]+: Feriado — loja fechada; coincide com folga mensal herdada<\/span>/);
    expect(monthly).not.toContain('data-kind="HOLIDAY"');
    expect(html).toContain("* na célula: feriado que coincide com folga mensal herdada");
  });

  it("keeps combined sector and case-insensitive name/role/registration filtering on the same eligible population", () => {
    const input = fixture(),
      before = structuredClone(input);
    state.sector = "Açougue";
    state.filter = "OPERADOR";
    expect(render(input).names).toEqual(["Aline Outro Intervalo", "Ana Tarde", "Bia Manhã", "Zélia Manhã"]);
    state.filter = "manhã";
    expect(render(input).names).toEqual(["Bia Manhã", "Zélia Manhã"]);
    state.filter = "7";
    expect(render(input).names).toEqual(["Ana Tarde"]);
    state.filter = "OPERADOR   Bia";
    expect(render(input).names).toEqual(["Bia Manhã"]);
    state.filter = "Aprendiz";
    expect(render(input).names).toEqual([]);
    expect(input).toEqual(before);
  });

  it("retains the twenty-person page boundary after applying the display order", () => {
    const input = multiPageFixture();
    const before = structuredClone(input);
    expect(render(input).names).toEqual(Array.from({ length: 20 }, (_, index) => `Pessoa ${String(index + 1).padStart(2, "0")}`));
    state.page = 1;
    expect(render(input).names).toEqual(["Pessoa 21"]);
    expect(input).toEqual(before);
  });

  it("places page navigation before the grid and identifies the current page", () => {
    const input = multiPageFixture();
    const { html } = render(input);
    const pager = (markup: string) => markup.match(/<nav[^>]*aria-label="Páginas da grade"[^>]*>[\s\S]*?<\/nav>/)?.[0];
    expect(pager(html)).toMatch(/role="status"[^>]*>Página 1 de 2/);
    expect(pager(html)).toMatch(/<button[^>]*disabled=""[^>]*>Anterior/);
    expect(html.indexOf('aria-label="Páginas da grade"')).toBeLessThan(html.indexOf("<table"));
    state.page = 1;
    const lastPage = pager(render(input).html);
    expect(lastPage).toMatch(/role="status"[^>]*>Página 2 de 2/);
    expect(lastPage).toMatch(/<button[^>]*disabled=""[^>]*>Próxima/);
    expect(render(fixture()).html).not.toContain('aria-label="Páginas da grade"');
  });

  it.each(["rest", "hours"] as const)("filtra a grade de %s no colaborador pedido, mesmo com filtros escondendo a linha", mode => {
    const input = multiPageFixture();
    state.filter = "Pessoa 01";
    state.sector = "Padaria";
    state.review = { target: "roster", request: 1, employeeId: "p0", date: "2026-12-01" };
    render(input, mode, "name");
    expect(state.reviewEffect).toBeTypeOf("function");
    state.reviewEffect?.();
    expect(state.setFocus).toHaveBeenCalledWith("p0");
    expect(state.setPage).toHaveBeenCalledWith(0);
  });

  it("filtra no colaborador mesmo quando a data pedida está fora do período visível", () => {
    const input = multiPageFixture();
    input.scheduleWorkbookDates = Array.from({ length: 19 }, (_, index) => `2026-12-${13 + index}`);
    state.review = { target: "roster", request: 1, employeeId: "p0", date: "2026-12-12" };
    render(input);
    state.reviewEffect?.();
    expect(state.setFocus).toHaveBeenCalledWith("p0");
  });

  it.each(["rest", "hours", "both"] as const)("mostra só o colaborador focado na visão %s, com o filtro no campo de busca", mode => {
    state.focus = "p0";
    const { html } = render(multiPageFixture(), mode);
    expect(html).toContain('value="1 Pessoa 21"');
    expect(html).toContain("Limpar filtros");
    expect(html).toContain("1 colaborador encontrado");
    expect(html).not.toContain("Pessoa 01");
  });
});
