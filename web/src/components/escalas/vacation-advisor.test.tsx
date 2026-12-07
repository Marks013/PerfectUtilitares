import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { VacationAdvisor } from "./vacation-advisor";
import { VacationReportDownload } from "./vacation-report-download";
import { newEmployee, newInput } from "./workspace-model";

// Keep real markup and event handlers while exercising consultation state without a DOM dependency.
const state = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, refs: [] as { current: unknown }[], refCursor: 0 }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useId: () => "vacation",
  useMemo: <T,>(create: () => T) => create(),
  useEffect: () => undefined,
  useRef: <T,>(initial: T) => {
    const slot = state.refCursor++;
    state.refs[slot] ??= { current: initial };
    return state.refs[slot];
  },
  useState: <T,>(initial: T) => {
    const slot = state.cursor++;
    if (!(slot in state.values)) state.values[slot] = initial;
    return [state.values[slot], (value: T) => { state.values[slot] = value; }];
  },
}));

const fixture = () => {
  const input = newInput("01", "Filial sintética", "2026-12", 42);
  const employee = {
    ...newEmployee(42, "clock"), id: "person", registration: "1", name: "Pessoa sintética",
    activeFrom: "2020-01-01", sector: "Caixa", fixedOffDays: [6 as const],
  };
  input.employees = [employee];
  input.assignments = [{ employeeId: employee.id, date: "2026-12-11", kind: "OFF" }];
  const workspace: EscalaWorkspace = {
    id: "saved-01", revision: 4, input, status: "DRAFT", canEdit: true, canPublish: false, updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  return { input, employee, workspace };
};

type Control = { type?: string; children?: ReactNode; onSubmit?: (event: { preventDefault: () => void }) => void; onClick?: () => void; disabled?: boolean };
function findControl(node: ReactNode, predicate: (props: Control) => boolean): Control | undefined {
  if (Array.isArray(node)) return node.map(child => findControl(child, predicate)).find(Boolean);
  if (!isValidElement<Control>(node)) return undefined;
  return predicate(node.props) ? node.props : findControl(node.props.children, predicate);
}

beforeEach(() => { state.values = []; state.refs = []; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("vacation consultation", () => {
  const prepare = (days?: number, scenario = fixture()) => {
    const { input, employee } = scenario;
    if (days !== undefined) state.values[1] = String(days);
    const render = () => {
      state.cursor = 0; state.refCursor = 0;
      return VacationAdvisor({ input, employee, initialDate: "2026-12-01", onClose: vi.fn() });
    };
    if (days !== undefined) findControl(render(), props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    return render;
  };

  it("abre o calendário junto ao campo de dias e só calcula o término ao consultar", () => {
    const render = prepare();
    const preview = renderToStaticMarkup(render());
    expect(preview).toContain("Dias corridos de férias");
    expect(preview).toContain("Prévia dos dias de início.");
    expect(preview).toContain('data-date="2026-12-11"');
    expect(preview).not.toContain("Último dia da simulação");
    expect(preview).not.toContain("Baixar PDF da equipe");

    state.values[1] = "12";
    findControl(render(), props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    const consulted = renderToStaticMarkup(render());
    expect(consulted).toContain("Último dia da simulação");
    expect(consulted).not.toContain("Prévia dos dias de início.");
    expect(consulted).not.toContain("Baixar PDF da equipe");
  });

  it("marks only the date of recorded or expected weekly rest, preserving the preceding dates' status", () => {
    const html = renderToStaticMarkup(prepare(12)());
    const button = (date: string) => html.match(new RegExp(`<button[^>]*data-date="${date}"[^>]*>.*?</button>`))?.[0];
    expect(html).toContain("Folga na data ou folga fixa prevista");
    expect(button("2026-12-09")).toMatch(/data-advice="avoid".*>×<\/span>/);
    expect(button("2026-12-10")).not.toContain("data-rest");
    expect(button("2026-12-11")).toMatch(/data-rest="OFF".*Folga na escala.*>F<\/span>/);
    expect(button("2026-12-13")).toMatch(/data-rest="FIXED_REST".*Folga fixa prevista.*>F<\/span>/);
    expect(html).not.toContain("Baixar PDF da equipe");
  });

  it("shows the OFF marking on a holiday while preserving its restriction", () => {
    const scenario = fixture();
    scenario.input.policy.calendarMode = "MANUAL";
    scenario.input.policy.holidayDates.push("2026-12-11");
    const render = prepare(12, scenario);
    state.values[3] = "2026-12-11";
    const html = renderToStaticMarkup(render());
    const holiday = html.match(/<button[^>]*data-date="2026-12-11"[^>]*>.*?<\/button>/)?.[0];
    expect(holiday).toMatch(/data-advice="avoid".*data-rest="OFF".*Folga na escala.*>F<\/span>/);
    expect(html).toContain("O início coincide com um feriado.");
  });

  it("labels a closed holiday with carried rest as FE*", () => {
    const scenario = fixture();
    scenario.input.assignments.push({
      employeeId: scenario.employee.id, date: "2026-12-25", kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true,
    });
    const html = renderToStaticMarkup(prepare(12, scenario)());
    const holiday = html.match(/<button[^>]*data-date="2026-12-25"[^>]*>.*?<\/button>/)?.[0];
    expect(holiday).toMatch(/data-advice="avoid".*Feriado com fechamento e folga herdada.*>FE\*<\/span>/);
  });

});

describe("download direto das sugestões de férias", () => {
  function renderPanel(report: Parameters<typeof VacationReportDownload>[0]) {
    state.cursor = 0; state.refCursor = 0;
    return VacationReportDownload(report);
  }

  it("baixa o PDF da equipe diretamente, com a revisão e duração informadas", async () => {
    const { workspace } = fixture();
    const report = { workspace, isCurrent: vi.fn(() => true) };
    const tree = renderPanel(report);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Possíveis datas para iniciar férias");
    expect(html).toContain("Dias corridos de férias");
    expect(html).toContain("período da revisão salva 4");

    state.values[0] = "15";
    const anchor = { href: "", download: "", click: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => anchor) });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:direct-team-vacations");
    const fetch = vi.fn(async () => new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } }));
    vi.stubGlobal("fetch", fetch);

    findControl(renderPanel(report), props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(anchor.click).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/escalas/vacation-report?id=saved-01&revision=4&days=15", {
      cache: "no-store", signal: expect.any(AbortSignal),
    });
    expect(report.isCurrent).toHaveBeenCalledWith(workspace);
    expect(anchor.download).toBe("ferias-equipe-filial-01-r4-15d.pdf");
  });

  it("orienta quando a duração sai do intervalo permitido", () => {
    const { workspace } = fixture();
    const report = { workspace, isCurrent: () => true };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    state.values[0] = "366";
    findControl(renderPanel(report), props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    expect(renderToStaticMarkup(renderPanel(report))).toContain('role="alert"');
    expect(renderToStaticMarkup(renderPanel(report))).toContain("Informe de 1 a 365 dias corridos.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancela a entrega se a revisão salva mudar durante o download", async () => {
    const { workspace } = fixture();
    let current = true;
    const report = { workspace, isCurrent: () => current };
    const createUrl = vi.spyOn(URL, "createObjectURL");
    vi.stubGlobal("fetch", vi.fn(async () => {
      current = false;
      return new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } });
    }));
    state.values[0] = "20";
    findControl(renderPanel(report), props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(renderToStaticMarkup(renderPanel(report))).toContain("A revisão mudou."));
    expect(createUrl).not.toHaveBeenCalled();
  });

  it("informa qual ação libera o download quando a revisão precisa ser atualizada", () => {
    const { workspace } = fixture();
    const report = { workspace, isCurrent: () => true, blockedReason: "Atualize primeiro a equipe da escala." };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    state.values[0] = "15";
    const tree = renderPanel(report);
    expect(findControl(tree, props => props.type === "submit")?.disabled).toBe(true);
    expect(renderToStaticMarkup(tree)).toContain(report.blockedReason);
    findControl(tree, props => Boolean(props.onSubmit))?.onSubmit?.({ preventDefault: vi.fn() });
    expect(fetch).not.toHaveBeenCalled();
  });
});
