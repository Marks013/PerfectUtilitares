import { isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { Field } from "./controls";
import { EscalaWorkforcePanel } from "./workforce-panel";
import { type BaseTeam, WorkforceRecord } from "./workforce-record";
import { changeWorkforce, readWorkforce, type WorkforceMutation, type WorkforceSnapshot } from "./workforce-panel-client";
import { renderWithQueries as renderToStaticMarkup } from "./access-test-support";
import { WorkforceNewBranchShift, WorkforceShifts } from "./workforce-shifts";

const state = vi.hoisted(() => ({ rendering: false, cursor: 0, slots: [] as unknown[], scope: null as EscalaClientAccess | null }));
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial: T) {
      // Telas renderizadas pelo React usam o estado de verdade (formulários); só a chamada direta é simulada.
      // biome-ignore lint/correctness/useHookAtTopLevel: substituto de teste; a chamada direta não tem React para atender o hook.
      if (state.rendering) return actual.useState(initial);
      const slot = state.cursor++;
      if (!(slot in state.slots)) state.slots[slot] = initial;
      return [state.slots[slot] as T, (value: T) => { state.slots[slot] = value; }] as const;
    },
  };
});
vi.mock("./access-context", async original => ({
  ...await original<typeof import("./access-context")>(), useEscalaClientAccess: () => state.scope,
}));
vi.mock("./shift-catalog/use-catalog-task", () => ({
  useCatalogTask: () => ({ busy: "", error: "", errorRef: { current: null }, async run<T>(
    _label: string, send: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void,
  ) { accept(await send(new AbortController().signal)); } }),
}));

const admin: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
const operator: EscalaClientAccess = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador",
  branches: [{ code: "07", label: "Hiper", capabilities: ["employee.manage", "shift.manage"] }] };
const snapshot: WorkforceSnapshot = { revision: 9, absences: [], catalogs: [{ branchCode: "07", shifts: [{
  id: "interno-horario-123", name: "importado", segments: [{ start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 840, kind: "BREAK" }, { start: 840, end: 1104, kind: "WORK" }],
}] }], people: [
  { branchCode: "07", employee: { registration: "042", name: "Pessoa A", sector: "Caixa", role: "Operador", shiftIds: [], scheduleMode: "MISSING" } },
  { branchCode: "07", employee: { registration: "043", name: "Pessoa B", sector: "Caixa", role: "Gestor", shiftIds: [], scheduleMode: "UNTIMED" } },
  { branchCode: "07", employee: { registration: "044", name: "Pessoa C", sector: "Afastados", role: "Operador" } },
] };
const signal = new AbortController().signal;
const mutate = vi.fn(async () => true);
const render = (canEdit = true, person = snapshot.people[0], registeredClock?: WorkforceMutation["catalogEntry"]) => {
  state.cursor = 0;
  return WorkforceShifts({ branchCode: "07", canEdit, disabled: false, person, shifts: snapshot.catalogs[0].shifts ?? [], absences: [], mutate, registeredClock });
};
type Props = { children?: ReactNode | ((id: string) => ReactNode); disabled?: boolean; onChange?: (event: { target: { value: string } }) => void;
  type?: string; value?: string | number;
  onClick?: () => void; onSubmit?: (event: { preventDefault: () => void }) => void; canChangeShift?: boolean; canAddBranchShifts?: boolean };
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  const children = node.type === Field && typeof node.props.children === "function" ? node.props.children("synthetic-id") : node.props.children;
  return [node, ...nodes(typeof children === "function" ? null : children)];
}
/** Renderização pelo React: usa o estado de verdade, não o simulado das chamadas diretas. */
function renderScreen(element: ReactElement, client?: QueryClient) {
  state.rendering = true;
  try { return renderToStaticMarkup(element, client); }
  finally { state.rendering = false; }
}
beforeEach(() => { state.slots = []; state.cursor = 0; state.scope = null; mutate.mockClear(); });
afterEach(() => vi.unstubAllGlobals());

describe("horário padrão da base global", () => {
  it("autoriza edição a administrador ou a operador com os dois privilégios na filial selecionada", () => {
    function mayEdit(access: EscalaClientAccess, branchCode: string) {
      state.scope = access;
      return nodes(EscalaWorkforcePanel({ branchCode }))[0].props.canChangeShift;
    }
    expect(mayEdit(admin, "08")).toBe(true);
    expect(mayEdit(operator, "07")).toBe(true);
    expect(mayEdit(operator, "08")).toBe(false);
    expect(mayEdit({ ...operator, branches: [{ ...operator.branches[0], capabilities: ["employee.manage"] }] }, "07")).toBe(false);
  });

  it("só permite disponibilizar definições administrativas com a opção habilitada", () => {
    state.scope = operator;
    expect(nodes(EscalaWorkforcePanel({ branchCode: "07", canAddBranchShifts: true }))[0].props.canAddBranchShifts).toBe(false);
    state.scope = admin;
    expect(nodes(EscalaWorkforcePanel({ branchCode: "07", canAddBranchShifts: true }))[0].props.canAddBranchShifts).toBe(true);
    expect(nodes(EscalaWorkforcePanel({ branchCode: "07" }))[0].props.canAddBranchShifts).toBe(false);
  });

  it("busca no catálogo global e salva apenas depois de confirmar o código para o colaborador", async () => {
    const marks = ["09:20", "13:20", "15:20", "19:44"];
    const fetcher = vi.fn().mockResolvedValue(Response.json({ entries: [
      { code: 1590, name: "Ativo", markings: marks },
      { code: 1511, name: "Arquivado", markings: marks, archived: true },
    ], pageSize: 20, nextCursor: null }));
    vi.stubGlobal("fetch", fetcher);
    const html = renderToStaticMarkup(render());
    expect(html).toContain("Nenhum horário definido");
    expect(html).toContain("Sincronize os rascunhos");
    nodes(render()).find(item => item.type === "input")?.props.onChange?.({ target: { value: "1590" } });
    nodes(render()).find(item => item.type === "form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(nodes(render()).filter(item => item.props.type === "radio")).toHaveLength(1));
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/escalas/turnos?branchCode=07&search=1590&limit=100",
      expect.objectContaining({ cache: "no-store" }));
    expect(renderToStaticMarkup(render())).toContain("1590 · 09:20–13:20 / 15:20–19:44 · 08:24 de trabalho");
    nodes(render()).find(item => item.props.type === "radio" && item.props.value === 1590)?.props.onChange?.({ target: { value: "1590" } });
    nodes(render()).find(item => item.type === "button" && item.props.children === "Conferir horário padrão")?.props.onClick?.();
    expect(mutate).not.toHaveBeenCalled();
    const confirmation = nodes(render()).find(item => item.type === "button" && item.props.children === "Confirmar horário padrão");
    expect(confirmation?.props.disabled).toBe(false);
    confirmation?.props.onClick?.();
    expect(mutate).toHaveBeenCalledExactlyOnceWith({ action: "SET_PERSON_SHIFT", registration: "042", catalogCode: 1590, expectedMarkings: marks });
  });

  it("não oferece atribuição para quem não tem controle, está no setor Afastados ou pode só consultar", () => {
    expect(renderToStaticMarkup(render(true, snapshot.people[1]))).toContain("Colaborador sem controle de horário");
    expect(nodes(render(true, snapshot.people[1])).filter(item => item.props.type === "radio")).toHaveLength(0);
    expect(renderToStaticMarkup(render(true, snapshot.people[2]))).toContain("Colaborador fora do planejamento");
    expect(nodes(render(true, snapshot.people[2])).filter(item => item.props.type === "radio")).toHaveLength(0);
    expect(nodes(render(false)).filter(item => item.props.type === "radio")).toHaveLength(0);
    expect(mutate).not.toHaveBeenCalled();
  });

  it("explica fora do seletor por que um horário ampliaria a jornada reduzida importada", () => {
    const person = { ...snapshot.people[0], employee: { ...snapshot.people[0].employee, weeklyHours: 42 as const,
      sourceSchedule: { report: "FPRE136" as const, code: "004", description: "Jornada reduzida",
        weekday: "07:00-11:00", saturday: "" },
    } };
    const clock: NonNullable<WorkforceMutation["catalogEntry"]> = {
      code: 1510, name: "Horário de 8h", markings: ["08:00", "12:00", "13:00", "17:00"],
    };
    const html = renderToStaticMarkup(render(true, person, clock));
    expect(html).toContain("O novo horário precisa manter a duração da jornada reduzida já cadastrada.");
    expect(html).toContain("Ver horários incompatíveis (1)");
    expect(html).not.toContain('type="radio"');
    expect(mutate).not.toHaveBeenCalled();
  });

  it("mantém a seleção ao carregar outros horários e disponibiliza o código recém-conferido sem substituir a escolha", async () => {
    const entry = (code: number) => ({ code, name: String(code), markings: ["08:00", "12:00", "14:00", "18:24"] as [string, string, string, string] });
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ entries: [entry(1510)], pageSize: 20, nextCursor: "1510" }))
      .mockResolvedValueOnce(Response.json({ entries: [entry(1512)], pageSize: 20, nextCursor: null }));
    vi.stubGlobal("fetch", fetcher);
    nodes(render()).find(item => item.type === "form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(nodes(render()).filter(item => item.props.type === "radio")).toHaveLength(1));
    nodes(render()).find(item => item.props.type === "radio" && item.props.value === 1510)?.props.onChange?.({ target: { value: "1510" } });

    const registered = entry(1600);
    nodes(render(true, snapshot.people[0], registered)).find(item => item.type === "button" && item.props.children === "Carregar mais horários")?.props.onClick?.();
    await vi.waitFor(() => expect(nodes(render(true, snapshot.people[0], registered)).filter(item => item.props.type === "radio")).toHaveLength(3));
    const html = renderToStaticMarkup(render(true, snapshot.people[0], registered));
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="1510"|<input[^>]*value="1510"[^>]*checked=""/);
    expect(html).toContain('value="1512"');
    expect(html).toContain('value="1600"');
    expect(mutate).not.toHaveBeenCalled();
  });

  it("reúne os dados e os horários na ficha da pessoa selecionada", () => {
    state.scope = operator;
    const selected = { ...snapshot.people[0], employee: { ...snapshot.people[0].employee,
      scheduleMode: "TIMED" as const, shiftIds: ["interno-horario-123"], fixedImportedShiftId: "interno-horario-123",
      sourceSchedule: { report: "FPRE136" as const, code: "010", description: "RH",
        weekday: "07:30-12:00 / 14:00-17:30", saturday: "00:00-00:00 / 00:00-00:00" },
    } };
    const base: BaseTeam = { snapshot: { ...snapshot, people: [selected] }, loading: false, busy: false, error: "", notice: "",
      setNotice: vi.fn(), registeredClock: undefined, refresh: vi.fn(), mutate, disabled: false,
      branchCode: "07", canChangeShift: true, canAddShifts: false, canEditSex: false };
    const record = (section: "record" | "clock") => {
      state.cursor = 0;
      state.slots = [];
      return renderScreen(<WorkforceRecord base={base} registration={selected.employee.registration} section={section} />);
    };
    expect(record("record")).toMatch(/Ficha de Pessoa A.*Salvar dados do colaborador/);
    const html = record("clock");
    expect(html).toContain("Horários do colaborador");
    expect(html).toContain("Referência do RH (FPRE136)");
    expect(html).toContain("07:30-12:00 / 14:00-17:30");
    expect(html).toContain("Sábado · Sem expediente");
    expect(html).toContain("Horário padrão do colaborador");
    expect(html).toContain("08:00–12:00 / 14:00–18:24");
    expect(html).toContain("Confira a proposta do mês em Montar escala.");
    expect(html).toContain("Alterar horário padrão");
    expect(html).not.toContain("Editar cadastro de Pessoa A");

    const client = new QueryClient();
    client.setQueryData(["escalas", "workforce", "07"], { ...snapshot, people: [selected] });
    const list = renderScreen(<EscalaWorkforcePanel branchCode="07" />, client);
    expect(list).toMatch(/Pessoa A.*08:00–12:00.*14:00–18:24.*Ativo/);
    for (const label of ["Editar", "Horário", "Afastar", "Demitir"]) expect(list).toContain(`aria-label="${label} Pessoa A"`);
    expect(list).toContain("Incluir pessoa");
  });

  it("confere marcações, mostra o almoço e cadastra só após confirmação", () => {
    const entry = () => { state.cursor = 0; return WorkforceNewBranchShift({ disabled: false, mutate }); };
    nodes(entry()).find(item => item.type === "input")?.props.onChange?.({ target: { value: "08:00 12:00 14:00 18:24" } });
    nodes(entry()).find(item => item.type === "form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    expect(renderToStaticMarkup(entry())).toContain("Cadastrar 08:00–12:00 / 14:00–18:24 · 08:24 de trabalho?");
    expect(mutate).not.toHaveBeenCalled();
    nodes(entry()).find(item => item.type === "button" && item.props.children === "Confirmar cadastro do horário")?.props.onClick?.();
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      action: "CREATE_BRANCH_SHIFT", markings: ["08:00", "12:00", "14:00", "18:24"], confirm: true,
    });
  });

  it("decodifica horários da mesma filial e envia matrícula textual e revisão no comando", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json({ revision: 10, changed: true }))
      .mockResolvedValueOnce(Response.json({ ...snapshot, catalogs: [{ ...snapshot.catalogs[0], branchCode: "08" }] }));
    vi.stubGlobal("fetch", fetch);
    await expect(readWorkforce("07", signal)).resolves.toEqual(snapshot);
    await expect(changeWorkforce("07", 9, { action: "SET_PERSON_SHIFT", registration: "042", shiftId: "interno-horario-123" }, signal))
      .resolves.toEqual({ revision: 10, changed: true });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ action: "SET_PERSON_SHIFT", branchCode: "07", expectedRevision: 9, registration: "042", shiftId: "interno-horario-123" });
    await expect(readWorkforce("07", signal)).rejects.toThrow("filial selecionada");
  });

  it("exibe a identidade do código canônico retornado quando o horário já existe", async () => {
    const catalogEntry = { code: 1510, name: "Horário existente", markings: ["08:00", "12:00", "14:00", "18:24"] as const };
    const unchanged = { revision: 9, changed: false, clockRegistration: "ALREADY_AVAILABLE", catalogEntry };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(unchanged)));
    await expect(changeWorkforce("07", 9, { action: "CREATE_BRANCH_SHIFT", confirm: true, markings: catalogEntry.markings }, signal)).resolves.toEqual(unchanged);
  });

});
