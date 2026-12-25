import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { Check, Field } from "../controls";
import { PeriodReport } from "./period-report";
import { periodReportCandidates, periodReportPreview } from "./period-report-model";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";

const isButton = (type: unknown) => type === "button" || type === Button;

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  effects: [] as { deps: readonly unknown[]; cleanup?: () => void }[],
  pending: [] as (() => void)[],
  cursor: 0,
}));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useMemo<T>(compute: () => T) {
      return compute();
    },
    useState<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = initial;
      return [
        hooks.values[index],
        (next: T | ((previous: T) => T)) => {
          hooks.values[index] = typeof next === "function" ? (next as (previous: T) => T)(hooks.values[index] as T) : next;
        },
      ];
    },
    useRef<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = { current: initial };
      return hooks.values[index];
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const index = hooks.cursor++,
        previous = hooks.effects[index];
      if (previous?.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      hooks.pending.push(() => {
        previous?.cleanup?.();
        hooks.effects[index] = { deps, cleanup: effect() };
      });
    },
  };
});
vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));
let access: EscalaClientAccess | null;
vi.mock("../access-context", async original => ({
  ...(await original<typeof import("../access-context")>()),
  useEscalaClientAccess: () => access,
}));

function fixture(id: string, month: string, status: EscalaWorkspace["status"], revision: number, branch = "07"): EscalaWorkspace {
  const input = newInput(branch, "Filial de teste", month, 42);
  const worker = {
    ...newEmployee(42, input.shifts[0].id),
    id: `${id}-a`,
    registration: "0001",
    name: "Ana",
    sector: "Padaria",
    role: "Atendente",
    activeFrom: "2024-01-01",
  };
  const untimed = {
    ...newEmployee(42),
    id: `${id}-b`,
    registration: "0002",
    name: "Álvaro",
    sector: "Açougue",
    role: "Atendente",
    scheduleMode: "UNTIMED" as const,
    activeFrom: "2024-01-01",
  };
  input.employees = [worker, untimed];
  input.assignments = [
    { employeeId: worker.id, date: `${month}-10`, kind: "WORK", shiftId: input.shifts[0].id },
    { employeeId: untimed.id, date: `${month}-22`, kind: "OFF" },
  ];
  return {
    id,
    revision,
    status,
    input,
    canEdit: false,
    canPublish: false,
    updatedAt: `${month}-01T00:00:00Z`,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

const december = () => fixture("dec", "2026-12", "PUBLISHED", 3);
const january = () => fixture("jan", "2027-01", "DRAFT", 7);
const reader = {
  channel: "ACCOUNT",
  roleLabel: "Consulta",
  administrator: false,
  allBranches: false,
  branches: [{ code: "07", label: "Filial 07", capabilities: ["workspace.read", "export.schedule.pdf", "export.schedule.xlsx"] }],
} satisfies EscalaClientAccess;
const withOperational: EscalaClientAccess = {
  ...reader,
  branches: [
    {
      ...reader.branches[0],
      capabilities: [...reader.branches[0].capabilities, "schedule.generate"],
    },
  ],
};

type NodeProps = {
  label?: string;
  role?: string;
  value?: string;
  children?: ReactNode | ((id: string, accessibility: object) => ReactNode);
  checked?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};
function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<NodeProps>(node)) return [];
  const content = node.type === Field && typeof node.props.children === "function" ? node.props.children("field", {}) : node.props.children;
  return [node, ...nodes(typeof content === "function" ? null : content)];
}

function render(workspace: EscalaWorkspace, plans: EscalaWorkspace[], disabled = false) {
  hooks.cursor = 0;
  const rendered = nodes(PeriodReport({ workspace, plans, disabled }));
  for (const effect of hooks.pending.splice(0)) effect();
  return rendered;
}

function select(tree: ReactElement<NodeProps>[], label: string, value: string) {
  const field = tree.find(node => node.type === Field && node.props.label === label);
  if (!field || typeof field.props.children !== "function") throw new Error(`Campo ausente: ${label}`);
  const control = field.props.children("field", {});
  if (!isValidElement<NodeProps>(control) || !control.props.onChange) throw new Error(`Seletor ausente: ${label}`);
  control.props.onChange({ target: { value } });
}

function button(tree: ReactElement<NodeProps>[], label: string) {
  return tree.find(node => isButton(node.type) && node.props.children === label)?.props;
}

function check(tree: ReactElement<NodeProps>[], label: string, checked = true) {
  const found = tree.find(node => node.type === Check && node.props.label === label);
  if (!isValidElement<Parameters<typeof Check>[0]>(found)) throw new Error(`Opção ausente: ${label}`);
  found.props.onChange?.(checked);
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

function downloadMock() {
  const click = vi.fn();
  const anchor = { href: "", download: "", click, remove: vi.fn() };
  vi.stubGlobal("document", { createElement: () => anchor, body: { appendChild: vi.fn() } });
  vi.stubGlobal("window", { setTimeout: vi.fn(), dispatchEvent: vi.fn() });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:period-report");
  return anchor;
}

function file() {
  return new Response("%PDF-1.7\n%%EOF", {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="escala-07-2026-12-21-2027-01-20-r3-r7.pdf"',
    },
  });
}

beforeEach(() => {
  access = reader;
});
afterEach(() => {
  for (const effect of hooks.effects) effect?.cleanup?.();
  hooks.values = [];
  hooks.effects = [];
  hooks.pending = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("relatório de 21 a 20", () => {
  it("encontra meses adjacentes da filial e preserva a ordem do recorte na virada do ano", () => {
    const first = december(),
      second = january();
    const foreign = fixture("foreign", "2027-01", "PUBLISHED", 2, "08");
    const later = fixture("later", "2027-02", "DRAFT", 2);
    expect(periodReportCandidates(first, [second, first, foreign, later]).map(({ plan }) => plan.id)).toEqual(["jan"]);
    const preview = periodReportPreview(second, first, false);
    expect(preview).toMatchObject({ startDate: "2026-12-21", endDate: "2027-01-20", sectors: ["Açougue", "Padaria"] });
    expect(preview?.sources.map(({ source }) => source.status)).toEqual(["PUBLISHED", "DRAFT"]);
    expect(periodReportPreview(first, second, true)?.sectors).toEqual(["Açougue"]);
  });

  it("oferece somente setores de vínculos ou demandas presentes no recorte, incluindo as duas bordas", () => {
    const first = december(),
      second = january();
    const origin = first.input.employees[0];
    first.input.employees.push(
      { ...origin, id: "old", sector: "Fora A", activeUntil: "2026-12-20" },
      { ...origin, id: "last", sector: "Limite A", activeUntil: "2026-12-21" },
    );
    second.input.employees.push({ ...origin, id: "after", sector: "Fora B", activeFrom: "2027-01-21" });
    const demand = { id: "boundary", date: "2027-01-20", sector: "Limite B", start: 480, end: 540, minimum: 1, estimated: false };
    second.input.demands.push(demand, { ...demand, id: "future", date: "2027-01-21", sector: "Fora C" });
    expect(periodReportPreview(first, second, false)?.sectors).toEqual(["Açougue", "Limite A", "Limite B", "Padaria"]);
    expect(periodReportPreview(first, second, true)?.sectors).toEqual(["Açougue"]);
  });

  it("explica a falta de seções e deixa a emissão voltar ao selecionar uma", async () => {
    access = withOperational;
    const first = december(),
      second = january(),
      plans = [first, second];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)));
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    select(render(first, plans), "Tipo de relatório", "operational");
    for (const label of ["Resumo mensal", "Calendário mensal", "Jornadas e turnos"]) check(render(first, plans), label, false);
    const blocked = render(first, plans);
    expect(button(blocked, "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    expect(blocked.some(node => node.props.role === "status" && node.props.children === "Selecione pelo menos uma seção para gerar o PDF.")).toBe(true);
    check(blocked, "Resumo mensal");
    expect(button(render(first, plans), "Gerar PDF de 21 a 20")?.disabled).toBe(false);
  });

  it("recorta os setores pelo dia só no modo diário, preservando o ciclo ao incluir uma seção mensal", async () => {
    access = withOperational;
    const first = december(),
      second = january(),
      plans = [first, second];
    first.input.employees = first.input.employees.map(person => ({ ...person, sector: "Caixa" }));
    second.input.employees = second.input.employees.map(person => ({ ...person, sector: "Estoque" }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)));
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    select(render(first, plans), "Tipo de relatório", "operational");
    for (const label of ["Resumo mensal", "Calendário mensal", "Jornadas e turnos"]) check(render(first, plans), label, false);
    check(render(first, plans), "Mapa diário por horário");
    check(render(first, plans), "Caixa");
    select(render(first, plans), "Dia do relatório", "2027-01-01");
    let tree = render(first, plans);
    const choice = (label: string) => tree.some(node => node.type === Check && node.props.label === label);
    expect(choice("Caixa")).toBe(false);
    expect(choice("Estoque")).toBe(true);
    expect(button(tree, "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    expect(button(tree, "Limpar filtro de setores")).toBeDefined();
    check(tree, "Resumo mensal");
    tree = render(first, plans);
    expect(choice("Caixa")).toBe(true);
    expect(choice("Estoque")).toBe(true);
    expect(button(tree, "Gerar PDF de 21 a 20")?.disabled).toBe(false);
  });

  it("dá uma saída visível quando nenhum setor selecionado tem ENC, sem ampliar o filtro sozinho", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)));
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    check(render(first, plans), "Padaria");
    select(render(first, plans), "Colaboradores", "enc");
    const blocked = render(first, plans);
    expect(button(blocked, "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    expect(blocked.some(node => node.props.role === "status" && node.props.children === "O filtro não encontra setores neste relatório.")).toBe(true);
    const filter = blocked.filter(node => node.type === "details").at(-1);
    expect(nodes(filter?.props.children as ReactNode).some(child => child.type === "summary" && String(child.props.children).includes("Filtrar setores"))).toBe(
      true,
    );
    expect(button(nodes(filter?.props.children as ReactNode), "Limpar filtro de setores")).toBeUndefined();
    button(blocked, "Limpar filtro de setores")?.onClick?.();
    expect(button(render(first, plans), "Gerar PDF de 21 a 20")?.disabled).toBe(false);
  });

  it("pede confirmação quando apenas parte dos setores selecionados tem ENC", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)).mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    check(render(first, plans), "Açougue");
    check(render(first, plans), "Padaria");
    select(render(first, plans), "Colaboradores", "enc");

    const blocked = render(first, plans);
    expect(button(blocked, "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    expect(blocked.some(node => node.props.role === "status" && String(node.props.children).includes("Padaria"))).toBe(true);
    button(blocked, "Gerar PDF de 21 a 20")?.onClick?.();
    expect(fetcher).toHaveBeenCalledTimes(2);

    const resolve = button(blocked, "Manter apenas os setores disponíveis");
    expect(resolve).toBeDefined();
    resolve?.onClick?.();
    const pdf = button(render(first, plans), "Gerar PDF de 21 a 20");
    expect(pdf?.disabled).toBe(false);
    pdf?.onClick?.();
    await settle();
    const request = new URL(fetcher.mock.calls[2][0], "http://localhost");
    expect(request.searchParams.getAll("sector")).toEqual(["Açougue"]);
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("emite PDF ENC no acesso de consulta com as duas revisões salvas e o nome do servidor", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)).mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    select(render(first, plans), "Colaboradores", "enc");
    check(render(first, plans), "Açougue");
    const tree = render(first, plans);
    expect(tree.filter(node => node.type === Check).map(node => node.props.label)).toEqual(["Açougue"]);
    expect(button(tree, "Gerar XLSX de 21 a 20")).toBeUndefined();
    const pdf = button(tree, "Gerar PDF de 21 a 20");
    expect(pdf?.disabled).toBe(false);
    pdf?.onClick?.();
    await settle();
    const request = new URL(fetcher.mock.calls[2][0], "http://localhost");
    expect(request.pathname).toBe("/api/escalas/period-report");
    expect(Object.fromEntries(request.searchParams)).toEqual({
      id: "dec",
      revision: "3",
      otherId: "jan",
      otherRevision: "7",
      kind: "schedule",
      format: "pdf",
      mode: "both",
      encOnly: "true",
      sector: "Açougue",
    });
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.download).toBe("escala-07-2026-12-21-2027-01-20-r3-r7.pdf");
  });

  it("descarta o PDF atrasado quando a seleção muda durante a geração", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    let respond: (response: Response) => void = () => {};
    const delayed = new Promise<Response>(resolve => {
      respond = resolve;
    });
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)).mockReturnValueOnce(delayed);
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const signal = fetcher.mock.calls[2][1].signal;
    select(render(first, plans), "Colaboradores", "enc");
    render(first, plans);
    respond(file());
    await settle();
    expect(signal.aborted).toBe(true);
    expect(anchor.click).not.toHaveBeenCalled();
  });

  it("libera uma nova geração depois que uma operação temporária interrompe o PDF", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    let respond: (response: Response) => void = () => {};
    const delayed = new Promise<Response>(resolve => {
      respond = resolve;
    });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    expect(button(render(first, plans), "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    await settle();

    render(first, plans, true);
    expect(fetcher.mock.calls[2][1].signal.aborted).toBe(true);
    respond(file());
    await settle();
    expect(anchor.click).not.toHaveBeenCalled();

    render(first, plans);
    await settle();
    const resumed = render(first, plans);
    expect(resumed.some(node => node.props.children === "Preparando o arquivo do período.")).toBe(false);
    const pdf = button(resumed, "Gerar PDF de 21 a 20");
    expect(pdf?.disabled).toBe(false);
    pdf?.onClick?.();
    await settle();
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("atualiza ambas as revisões após conflito, preservando a seleção do relatório", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(Response.json({ error: { code: "ESCALA_PERIOD_STALE_REVISION", message: "A revisão mudou." } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...first, revision: 4 }))
      .mockResolvedValueOnce(Response.json({ ...second, revision: 8 }))
      .mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    select(render(first, plans), "Colaboradores", "enc");
    check(render(first, plans), "Açougue");
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    expect(anchor.click).not.toHaveBeenCalled();
    expect(button(render(first, plans), "Gerar PDF de 21 a 20")?.disabled).toBe(true);
    button(render(first, plans), "Atualizar planejamentos")?.onClick?.();
    render(first, plans);
    await settle();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const request = new URL(fetcher.mock.calls[5][0], "http://localhost");
    expect(request.searchParams.get("revision")).toBe("4");
    expect(request.searchParams.get("otherRevision")).toBe("8");
    expect(request.searchParams.get("encOnly")).toBe("true");
    expect(request.searchParams.get("sector")).toBe("Açougue");
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("desativa a emissão com a prévia anterior quando a revisão aberta muda e usa a nova revisão salva", async () => {
    const first = december(),
      second = january(),
      updated = { ...first, revision: 4 };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(Response.json(updated))
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, [first, second]), "Outro planejamento da filial", "jan");
    render(first, [first, second]);
    await settle();
    expect(button(render(first, [first, second]), "Gerar PDF de 21 a 20")?.disabled).toBe(false);
    expect(button(render(updated, [updated, second]), "Gerar PDF de 21 a 20")).toBeUndefined();
    await settle();
    button(render(updated, [updated, second]), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const request = new URL(fetcher.mock.calls[4][0], "http://localhost");
    expect(request.searchParams.get("revision")).toBe("4");
    expect(request.searchParams.get("otherRevision")).toBe("7");
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("permite tentar de novo sem limpar a seleção quando o servidor retorna um planejamento incompatível", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    const wrong = fixture("jan", "2027-01", "DRAFT", 7, "08");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(wrong))
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second));
    vi.stubGlobal("fetch", fetcher);
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    const rejected = render(first, plans);
    expect(button(rejected, "Gerar PDF de 21 a 20")).toBeUndefined();
    const retry = button(rejected, "Atualizar planejamentos");
    expect(retry?.disabled).toBe(false);
    retry?.onClick?.();
    render(first, plans);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(button(render(first, plans), "Gerar PDF de 21 a 20")?.disabled).toBe(false);
  });

  it("não habilita a emissão com uma revisão mais antiga que a mostrada na lista", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(first))
        .mockResolvedValueOnce(Response.json({ ...second, revision: 6 })),
    );
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    const tree = render(first, plans);
    expect(button(tree, "Gerar PDF de 21 a 20")).toBeUndefined();
    expect(button(tree, "Atualizar planejamentos")?.disabled).toBe(false);
  });

  it("permite gerar novamente sem recarregar as revisões quando o apontamento muda", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    const message = "Os apontamentos de feriado mudaram durante a geração. Gere o relatório novamente.";
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(Response.json({ error: { code: "ESCALA_PERIOD_HOLIDAY_WORK_CHANGED", message } }, { status: 409 }))
      .mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const tree = render(first, plans);
    expect(tree.find(node => node.props.role === "alert")?.props.children).toBe(message);
    expect(anchor.click).not.toHaveBeenCalled();
    expect(button(tree, "Atualizar planejamentos")).toBeUndefined();
    expect(button(tree, "Gerar PDF de 21 a 20")?.disabled).toBe(false);
    button(tree, "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3][0]).toBe(fetcher.mock.calls[2][0]);
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("oferece apenas os tipos permitidos na filial e não oferece cobertura horária sob ENC", async () => {
    const first = december(),
      second = january(),
      plans = [first, second];
    let tree = render(first, plans);
    expect(tree.filter(node => node.type === "summary").map(node => node.props.children)).toEqual(["Relatório de 21 a 20"]);
    expect(tree.some(node => node.type === Field && node.props.label === "Tipo de relatório")).toBe(false);
    access = { ...reader, branches: [{ ...reader.branches[0], capabilities: ["workspace.read", "schedule.generate"] }] };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second));
    vi.stubGlobal("fetch", fetcher);
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    tree = render(first, plans);
    expect(tree.some(node => node.type === Field && node.props.label === "Tipo de relatório")).toBe(false);
    expect(tree.some(node => node.type === Check && node.props.label === "Resumo mensal")).toBe(true);
    expect(button(tree, "Gerar PDF de 21 a 20")).toBeDefined();
    expect(button(tree, "Gerar XLSX de 21 a 20")).toBeUndefined();
    expect(periodReportPreview(first, second, true)?.sections).toEqual(["summary", "calendar", "journeys", "variants"]);
    access = { ...reader, branches: [{ ...reader.branches[0], code: "08" }] };
    expect(render(first, plans)).toEqual([]);
  });

  it("troca o tipo no mesmo painel sem consultar de novo nem baixar o tipo anterior", async () => {
    access = withOperational;
    const first = december(),
      second = january(),
      plans = [first, second];
    let respond: (response: Response) => void = () => {};
    const delayed = new Promise<Response>(resolve => {
      respond = resolve;
    });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(file());
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    let tree = render(first, plans);
    expect(tree.filter(node => node.type === "summary" && node.props.children === "Relatório de 21 a 20")).toHaveLength(1);
    expect(tree.some(node => node.type === Field && node.props.label === "Conteúdo do relatório do período")).toBe(true);
    expect(button(tree, "Gerar XLSX de 21 a 20")).toBeDefined();
    button(tree, "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const signal = fetcher.mock.calls[2][1].signal;
    select(render(first, plans), "Tipo de relatório", "operational");
    tree = render(first, plans);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(signal.aborted).toBe(true);
    expect(tree.some(node => node.type === Field && node.props.label === "Conteúdo do relatório do período")).toBe(false);
    expect(tree.some(node => node.type === Check && node.props.label === "Resumo mensal")).toBe(true);
    expect(button(tree, "Gerar XLSX de 21 a 20")).toBeUndefined();
    respond(file());
    await settle();
    expect(anchor.click).not.toHaveBeenCalled();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    await settle();
    const request = new URL(fetcher.mock.calls[3][0], "http://localhost");
    expect(Object.fromEntries(request.searchParams)).toMatchObject({
      id: "dec",
      revision: "3",
      otherId: "jan",
      otherRevision: "7",
      kind: "operational",
      format: "pdf",
    });
    expect(request.searchParams.has("mode")).toBe(false);
    expect(request.searchParams.getAll("section")).toContain("summary");
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it("não bloqueia o XLSX ao sair do PDF operacional filtrado por ENC", async () => {
    access = { ...reader, branches: [{ ...reader.branches[0], capabilities: ["workspace.read", "export.schedule.xlsx", "schedule.generate"] }] };
    const first = december(),
      second = january(),
      plans = [first, second];
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second));
    vi.stubGlobal("fetch", fetcher);
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    select(render(first, plans), "Tipo de relatório", "operational");
    select(render(first, plans), "Colaboradores", "enc");
    select(render(first, plans), "Tipo de relatório", "schedule");
    const schedule = render(first, plans);
    expect(schedule.some(node => node.type === Field && node.props.label === "Colaboradores")).toBe(false);
    expect(button(schedule, "Gerar XLSX de 21 a 20")?.disabled).toBe(false);
    expect(button(schedule, "Gerar PDF de 21 a 20")).toBeUndefined();
    select(schedule, "Tipo de relatório", "operational");
    const audiences = render(first, plans).find(node => node.type === Field && node.props.label === "Colaboradores");
    expect(audiences && typeof audiences.props.children === "function" && audiences.props.children("field", {})).toMatchObject({ props: { value: "enc" } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
