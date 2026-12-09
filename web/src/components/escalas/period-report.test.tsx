import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { Check, Field } from "./controls";
import { PeriodReport } from "./period-report";
import { periodReportCandidates, periodReportPreview } from "./period-report-model";
import { newEmployee, newInput } from "./workspace-model";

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
    useMemo<T>(compute: () => T) { return compute(); },
    useState<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = initial;
      return [hooks.values[index], (next: T | ((previous: T) => T)) => {
        hooks.values[index] = typeof next === "function" ? (next as (previous: T) => T)(hooks.values[index] as T) : next;
      }];
    },
    useRef<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = { current: initial };
      return hooks.values[index];
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const index = hooks.cursor++, previous = hooks.effects[index];
      if (previous?.deps.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      hooks.pending.push(() => {
        previous?.cleanup?.();
        hooks.effects[index] = { deps, cleanup: effect() };
      });
    },
  };
});
let access: EscalaClientAccess | null;
vi.mock("./access-context", async original => ({
  ...await original<typeof import("./access-context")>(),
  useEscalaClientAccess: () => access,
}));

function fixture(id: string, month: string, status: EscalaWorkspace["status"], revision: number, branch = "07"): EscalaWorkspace {
  const input = newInput(branch, "Filial de teste", month, 42);
  const worker = { ...newEmployee(42, input.shifts[0].id), id: id + "-a", registration: "0001", name: "Ana",
    sector: "Padaria", role: "Atendente", activeFrom: "2024-01-01" };
  const untimed = { ...newEmployee(42), id: id + "-b", registration: "0002", name: "Álvaro",
    sector: "Açougue", role: "Atendente", scheduleMode: "UNTIMED" as const, activeFrom: "2024-01-01" };
  input.employees = [worker, untimed];
  input.assignments = [{ employeeId: worker.id, date: month + "-10", kind: "WORK", shiftId: input.shifts[0].id },
    { employeeId: untimed.id, date: month + "-22", kind: "OFF" }];
  return { id, revision, status, input, canEdit: false, canPublish: false, updatedAt: month + "-01T00:00:00Z",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
}

const december = () => fixture("dec", "2026-12", "PUBLISHED", 3);
const january = () => fixture("jan", "2027-01", "DRAFT", 7);
const reader = {
  channel: "ACCOUNT", roleLabel: "Consulta", administrator: false, allBranches: false,
  branches: [{ code: "07", label: "Filial 07", capabilities: ["workspace.read", "export.schedule.pdf", "export.schedule.xlsx"] }],
} satisfies EscalaClientAccess;

type NodeProps = { label?: string; role?: string; value?: string; children?: ReactNode | ((id: string, accessibility: object) => ReactNode);
  checked?: boolean; disabled?: boolean; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void };
function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<NodeProps>(node)) return [];
  const content = node.type === Field && typeof node.props.children === "function" ? node.props.children("field", {}) : node.props.children;
  return [node, ...nodes(typeof content === "function" ? null : content)];
}

function render(workspace: EscalaWorkspace, plans: EscalaWorkspace[], kind: "schedule" | "operational" = "schedule") {
  hooks.cursor = 0;
  const rendered = nodes(PeriodReport({ workspace, plans, disabled: false, kind }));
  for (const effect of hooks.pending.splice(0)) effect();
  return rendered;
}

function select(tree: ReactElement<NodeProps>[], label: string, value: string) {
  const field = tree.find(node => node.type === Field && node.props.label === label);
  if (!field || typeof field.props.children !== "function") throw new Error("Campo ausente: " + label);
  const control = field.props.children("field", {});
  if (!isValidElement<NodeProps>(control) || !control.props.onChange) throw new Error("Seletor ausente: " + label);
  control.props.onChange({ target: { value } });
}

function button(tree: ReactElement<NodeProps>[], label: string) {
  return tree.find(node => node.type === "button" && node.props.children === label)?.props;
}

function check(tree: ReactElement<NodeProps>[], label: string) {
  const found = tree.find(node => node.type === Check && node.props.label === label);
  if (!isValidElement<Parameters<typeof Check>[0]>(found)) throw new Error("Opção ausente: " + label);
  found.props.onChange(true);
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

function downloadMock() {
  const click = vi.fn();
  const anchor = { href: "", download: "", click };
  vi.stubGlobal("document", { createElement: () => anchor });
  vi.stubGlobal("window", { setTimeout: vi.fn(), dispatchEvent: vi.fn() });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:period-report");
  return anchor;
}

function file() {
  return new Response("%PDF-1.7\n%%EOF", { headers: {
    "Content-Type": "application/pdf",
    "Content-Disposition": 'attachment; filename="escala-07-2026-12-21-2027-01-20-r3-r7.pdf"',
  } });
}

beforeEach(() => { access = reader; });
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
    const first = december(), second = january();
    const foreign = fixture("foreign", "2027-01", "PUBLISHED", 2, "08");
    const later = fixture("later", "2027-02", "DRAFT", 2);
    expect(periodReportCandidates(first, [second, first, foreign, later]).map(({ plan }) => plan.id)).toEqual(["jan"]);
    const preview = periodReportPreview(second, first, false);
    expect(preview).toMatchObject({ startDate: "2026-12-21", endDate: "2027-01-20", sectors: ["Açougue", "Padaria"] });
    expect(preview?.sources.map(({ source }) => source.status)).toEqual(["PUBLISHED", "DRAFT"]);
    expect(periodReportPreview(first, second, true)?.sectors).toEqual(["Açougue"]);
  });

  it("emite PDF ENC no acesso de consulta com as duas revisões salvas e o nome do servidor", async () => {
    const first = december(), second = january(), plans = [first, second];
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
      id: "dec", revision: "3", otherId: "jan", otherRevision: "7", kind: "schedule", format: "pdf", mode: "both", encOnly: "true", sector: "Açougue",
    });
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.download).toBe("escala-07-2026-12-21-2027-01-20-r3-r7.pdf");
  });

  it("descarta o PDF atrasado quando a seleção muda durante a geração", async () => {
    const first = december(), second = january(), plans = [first, second];
    let respond: (response: Response) => void = () => {};
    const delayed = new Promise<Response>(resolve => { respond = resolve; });
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second)).mockReturnValueOnce(delayed);
    vi.stubGlobal("fetch", fetcher);
    const anchor = downloadMock();
    select(render(first, plans), "Outro planejamento da filial", "jan");
    render(first, plans);
    await settle();
    button(render(first, plans), "Gerar PDF de 21 a 20")?.onClick?.();
    const signal = fetcher.mock.calls[2][1].signal;
    select(render(first, plans), "Colaboradores", "enc");
    render(first, plans);
    respond(file());
    await settle();
    expect(signal.aborted).toBe(true);
    expect(anchor.click).not.toHaveBeenCalled();
  });

  it("atualiza ambas as revisões após conflito, preservando a seleção do relatório", async () => {
    const first = december(), second = january(), plans = [first, second];
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(Response.json({ error: { code: "ESCALA_PERIOD_STALE_REVISION", message: "A revisão mudou." } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...first, revision: 4 })).mockResolvedValueOnce(Response.json({ ...second, revision: 8 }))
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

  it("limita o PDF operacional por permissão e não oferece cobertura horária sob ENC", () => {
    const first = december(), second = january();
    expect(render(first, [first, second], "operational")).toEqual([]);
    expect(periodReportPreview(first, second, true)?.sections).toEqual(["summary", "calendar", "journeys", "variants"]);
  });
});
