import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings";
import { EscalaAccessProvider } from "./access-context";
import { Check, Field } from "./controls";
import { changeMunicipalHoliday, MunicipalHolidaySettingsPanel } from "./municipal-holiday-settings";

const state = vi.hoisted(() => ({ simulated: false, cursor: 0, slots: [] as unknown[], access: null as EscalaClientAccess | null }));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useContext<T>(context: import("react").Context<T>) {
      // biome-ignore lint/correctness/useHookAtTopLevel: Preserve the real hook in SSR; handlers use isolated slots.
      return state.simulated ? state.access as T : react.useContext(context);
    },
    useEffect(effect: import("react").EffectCallback, deps: import("react").DependencyList | undefined) {
      // biome-ignore lint/correctness/useHookAtTopLevel: Preserve the real hook in SSR; handlers use isolated slots.
      if (!state.simulated) react.useEffect(effect, deps);
    },
    useRef<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: Preserve the real hook in SSR; handlers use isolated slots.
      if (!state.simulated) return react.useRef(initial);
      const slot = state.cursor++;
      if (!(slot in state.slots)) state.slots[slot] = { current: initial };
      return state.slots[slot] as { current: T };
    },
    useState<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: Preserve the real hook in SSR; handlers use isolated slots.
      if (!state.simulated) return react.useState(initial);
      const slot = state.cursor++;
      if (!(slot in state.slots)) state.slots[slot] = initial;
      return [state.slots[slot] as T, (value: import("react").SetStateAction<T>) => {
        state.slots[slot] = typeof value === "function" ? Reflect.apply(value, undefined, [state.slots[slot]]) : value;
      }] as const;
    },
  };
});

const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = { channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
  branches: [{ code: "02", label: "Icaraíma", capabilities: ["workspace.read"] }] };
const request = vi.fn<typeof fetch>();
const emptyDenials = { UMUARAMA: [], ICARAIMA: [] };

type Props = { children?: ReactNode; disabled?: boolean; label?: string; onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void };
function panel() {
  state.cursor = 0;
  const editor = MunicipalHolidaySettingsPanel();
  if (!editor || typeof editor.type !== "function") throw new Error("Painel administrativo ausente.");
  return Reflect.apply(editor.type, undefined, [editor.props]) as ReactNode;
}
function nodes(tree: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!isValidElement<Props>(tree)) return [];
  if (tree.type === Field && typeof tree.props.children === "function") {
    return [tree, ...nodes(Reflect.apply(tree.props.children, undefined, ["field-id", {}]) as ReactNode)];
  }
  return [tree, ...nodes(tree.props.children)];
}
function button(label: string) {
  return nodes(panel()).find(node => node.type === "button" && node.props.children === label)?.props;
}
function input(label: string, value: string) {
  const field = nodes(panel()).find(node => node.type === Field && node.props.label === label);
  if (!field || typeof field.props.children !== "function") throw new Error("Campo ausente.");
  const rendered = Reflect.apply(field.props.children, undefined, ["field-id", {}]) as ReactElement<Props>;
  const control = nodes(rendered).find(node => node.type === "input" || node.type === "select");
  if (!control?.props.onChange) throw new Error("Controle ausente.");
  control.props.onChange({ target: { value } });
}

beforeEach(() => {
  state.simulated = false; state.slots = []; state.access = admin; request.mockReset();
  vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("configuração administrativa dos feriados globais", () => {
  it("fica disponível apenas para o administrador e não busca nem edita durante a renderização", () => {
    const render = (access: EscalaClientAccess) => renderToStaticMarkup(<EscalaAccessProvider value={access}><MunicipalHolidaySettingsPanel /></EscalaAccessProvider>);
    expect(render(admin)).toContain("Feriados e fechamentos");
    expect(render(admin)).toContain("Consultar calendários");
    expect(render(admin)).not.toContain("Salvar calendários da empresa");
    expect(render(operator)).toBe("");
    expect(request).not.toHaveBeenCalled();
  });

  it("confere o impacto e só então salva a edição de Icaraíma sem alterar Umuarama", async () => {
    state.simulated = true;
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-06-26");
    request.mockResolvedValueOnce(Response.json({ revision: 8, settings, writesEnabled: true, holidayWorkDenials: emptyDenials }));
    button("Consultar calendários")?.onClick?.();
    await vi.waitFor(() => expect(button("Conferir impacto")).toBeDefined());
    const html = renderToStaticMarkup(panel());
    expect(html).toContain("Todas as filiais, exceto a filial 02.");
    expect(html).toContain(">Icaraíma-PR</option>");
    input("Município do calendário", "ICARAIMA");
    expect(renderToStaticMarkup(panel())).toContain("Apenas a filial 02.");
    input("Data do ajuste", "2027-07-24");
    button("Adicionar data")?.onClick?.();
    expect(request).toHaveBeenCalledTimes(1);
    const updated = { ...settings, ICARAIMA: { holidayDates: ["2027-07-24"], closedDates: [] } };
    const plan = { branchCode: "02", branchName: "Icaraíma", startDate: "2027-07-01", endDate: "2027-07-31", dates: ["2027-07-24"] };
    request.mockResolvedValueOnce(Response.json({ revision: 8, drafts: [plan], publications: [plan], changes: [
      { municipality: "ICARAIMA", date: "2027-07-24", name: "Feriado cadastrado", before: "NO_HOLIDAY", after: "OPEN_HOLIDAY" },
    ] }));
    expect(button("Salvar calendários da empresa")).toBeUndefined();
    button("Conferir impacto")?.onClick?.();
    await vi.waitFor(() => expect(button("Salvar calendários da empresa")).toBeDefined());
    const impact = renderToStaticMarkup(panel());
    expect(impact).toContain("Impacto das alterações");
    expect(impact).toContain("Publicações preservadas");
    expect(impact).toContain("Rascunhos a conferir");
    request.mockResolvedValueOnce(Response.json({ revision: 9, settings: updated, writesEnabled: true, holidayWorkDenials: emptyDenials }));
    const save = button("Salvar calendários da empresa")?.onClick;
    save?.(); save?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("Calendários atualizados."));
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[1]?.[0]).toBe("/api/escalas/feriados");
    expect(request.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({ expectedRevision: 8, settings: updated });
    expect(request.mock.calls[2]?.[1]?.method).toBe("PUT");
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({ expectedRevision: 8, settings: updated });
  });

  it("consulta os dois municípios em modo de somente leitura, sem ações de edição", async () => {
    state.simulated = true;
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    settings.ICARAIMA.closedDates.push("2027-07-25");
    request.mockResolvedValueOnce(Response.json({ revision: 3, settings, writesEnabled: false, holidayWorkDenials: emptyDenials }));
    button("Consultar calendários")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("Somente consulta"));
    input("Município do calendário", "ICARAIMA");
    input("Ano do calendário", "2027");
    const html = renderToStaticMarkup(panel());
    expect(html).toContain("25/07/2027");
    expect(html).toContain("Fundação de Icaraíma");
    expect(html).toContain("Loja fechada");
    for (const label of ["Adicionar data", "Remover ajuste", "Conferir impacto", "Salvar calendários da empresa"]) expect(button(label)).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

  it("preserva a edição local e bloqueia repetição cega se a revisão mudou", async () => {
    state.simulated = true;
    const settings = emptyMunicipalHolidaySettings();
    request.mockResolvedValueOnce(Response.json({ revision: 1, settings, writesEnabled: true, holidayWorkDenials: emptyDenials }));
    button("Consultar calendários")?.onClick?.();
    await vi.waitFor(() => expect(button("Conferir impacto")).toBeDefined());
    input("Data do ajuste", "2027-06-26");
    button("Adicionar data")?.onClick?.();
    request.mockResolvedValueOnce(Response.json({ error: { message: "A revisão mudou." } }, { status: 409 }));
    button("Conferir impacto")?.onClick?.();
    await vi.waitFor(() => expect(button("Recarregar configuração e descartar edição local")).toBeDefined());
    expect(renderToStaticMarkup(panel())).toContain("26/06/2027");
    expect(renderToStaticMarkup(panel())).toContain("A revisão mudou.");
    button("Salvar calendários da empresa")?.onClick?.();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("exige nova conferência após editar os dias de uma prévia aprovada", async () => {
    state.simulated = true;
    const settings = emptyMunicipalHolidaySettings();
    request.mockResolvedValueOnce(Response.json({ revision: 2, settings, writesEnabled: true, holidayWorkDenials: emptyDenials }));
    button("Consultar calendários")?.onClick?.();
    await vi.waitFor(() => expect(button("Conferir impacto")).toBeDefined());
    input("Data do ajuste", "2027-06-28");
    button("Adicionar data")?.onClick?.();
    request.mockResolvedValueOnce(Response.json({ revision: 2, changes: [], drafts: [], publications: [] }));
    button("Conferir impacto")?.onClick?.();
    await vi.waitFor(() => expect(button("Salvar calendários da empresa")).toBeDefined());
    input("Data do ajuste", "2027-06-29");
    button("Adicionar data")?.onClick?.();
    expect(button("Salvar calendários da empresa")).toBeUndefined();
    expect(button("Conferir impacto")?.disabled).toBe(false);
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
  });

  it("remove somente um ajuste local e seu fechamento, preservando a outra cidade", () => {
    const settings = { UMUARAMA: { holidayDates: ["2027-04-21"], closedDates: ["2027-04-21"] },
      ICARAIMA: { holidayDates: ["2027-04-21"], closedDates: [] } };
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-21", "remove")).toEqual({
      settings: { UMUARAMA: { holidayDates: [], closedDates: [] }, ICARAIMA: settings.ICARAIMA },
    });
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-21", "add")).toHaveProperty("error");
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-22", "close")).toHaveProperty("error");
  });

  it("exibe a permissão ligada só no feriado fechado e confirma bloqueio por município antes de gravar", async () => {
    state.simulated = true;
    const settings = emptyMunicipalHolidaySettings();
    request.mockResolvedValueOnce(Response.json({ revision: 1, settings, writesEnabled: true, holidayWorkDenials: emptyDenials }));
    button("Consultar calendários")?.onClick?.();
    await vi.waitFor(() => expect(button("Conferir impacto")).toBeDefined());
    input("Município do calendário", "ICARAIMA");
    input("Ano do calendário", "2027");
    const label = "Permitir lançar trabalho em 25/12/2027";
    const controls = () => nodes(panel()).filter(node => node.type === Check);
    const days = () => controls().find(node => node.props.label === label);
    expect(controls().some(node => node.props.label === "Permitir lançar trabalho em 21/04/2027")).toBe(false);
    expect(days()?.props).toMatchObject({ checked: true });
    const toggle = days()?.props.onChange;
    if (!toggle) throw new Error("Permissão de lançamento ausente.");
    Reflect.apply(toggle, undefined, [false]);
    expect(days()?.props).toMatchObject({ checked: false });
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(Response.json({ revision: 1, changes: [], drafts: [], publications: [] }));
    button("Conferir impacto")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("bloquear lançamento de trabalho"));
    request.mockResolvedValueOnce(Response.json({ revision: 1, settings, writesEnabled: true,
      holidayWorkDenials: { ...emptyDenials, ICARAIMA: ["2027-12-25"] } }));
    button("Salvar calendários da empresa")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("Calendários atualizados."));
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({ expectedRevision: 1, settings,
      holidayWorkChanges: [{ municipality: "ICARAIMA", date: "2027-12-25", allowed: false }] });
    input("Município do calendário", "UMUARAMA");
    expect(days()?.props).toMatchObject({ checked: true });
  });
});
