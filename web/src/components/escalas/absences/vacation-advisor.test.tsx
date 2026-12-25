import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { VacationAdvisor } from "./vacation-advisor";
import { VacationReportDownload } from "../reports/vacation-report-download";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { resetQueryClient } from "../shared/query-test-support";

vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));

// Keep real markup and event handlers while exercising consultation state without a DOM dependency.
const state = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, refs: [] as { current: unknown }[], refCursor: 0 }));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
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
    return [
      state.values[slot],
      (value: T) => {
        state.values[slot] = value;
      },
    ];
  },
}));

const fixture = () => {
  const input = newInput("01", "Filial sintética", "2026-12", 42);
  const employee = {
    ...newEmployee(42, "clock"),
    id: "person",
    registration: "1",
    name: "Pessoa sintética",
    activeFrom: "2020-01-01",
    sector: "Caixa",
    fixedOffDays: [6 as const],
  };
  input.employees = [employee];
  input.assignments = [{ employeeId: employee.id, date: "2026-12-11", kind: "OFF" }];
  const workspace: EscalaWorkspace = {
    id: "saved-01",
    revision: 4,
    input,
    status: "DRAFT",
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  return { input, employee, workspace };
};

type Control = { children?: ReactNode; "data-date"?: string; onClick?: () => void; disabled?: boolean };
function findControl(node: ReactNode, predicate: (props: Control) => boolean): Control | undefined {
  if (Array.isArray(node)) return node.map(child => findControl(child, predicate)).find(Boolean);
  if (!isValidElement<Control>(node)) return undefined;
  return predicate(node.props) ? node.props : findControl(node.props.children, predicate);
}

beforeEach(() => {
  resetQueryClient();
  state.values = [];
  state.refs = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("vacation consultation", () => {
  const prepare = (scenario = fixture()) => {
    const { input, employee } = scenario;
    return () => {
      state.cursor = 0;
      state.refCursor = 0;
      return VacationAdvisor({ input, employee, initialDate: "2026-12-01", onClose: vi.fn() });
    };
  };

  it("abre direto no calendário de início sem pedir duração nem mostrar término", () => {
    const html = renderToStaticMarkup(prepare()());
    expect(html).toContain('data-date="2026-12-11"');
    expect(html).toContain("Início sugerido");
    expect(html).toContain('aria-label="Resumo de datas no mês"');
    expect(html).toContain("A consulta não avalia a cobertura da equipe nem aprova férias.");
    expect(html).not.toMatch(/<input|<form|Dias corridos de férias|Último dia da simulação|Baixar PDF da equipe/);
  });

  it("marks only the date of recorded or expected weekly rest, preserving the preceding dates' status", () => {
    const html = renderToStaticMarkup(prepare()());
    const button = (date: string) => html.match(new RegExp(`<button[^>]*data-date="${date}"[^>]*>.*?</button>`))?.[0];
    expect(html).toContain("Folga na data ou folga fixa prevista");
    expect(button("2026-12-09")).toMatch(/data-advice="avoid".*>×<\/span>/);
    expect(button("2026-12-10")).not.toContain("data-rest");
    expect(button("2026-12-11")).toMatch(/data-rest="OFF".*Folga na escala.*>F<\/span>/);
    expect(button("2026-12-13")).toMatch(/data-rest="FIXED_REST".*Folga fixa prevista.*>F<\/span>/);
    expect(html).not.toContain("Baixar PDF da equipe");
  });

  it.each([
    ["2026-12-05", "sábado"],
    ["2026-12-06", "domingo"],
  ])("explains why worked %s is not a vacation start without marking it as a day off", (date, weekday) => {
    const scenario = fixture();
    for (const workDate of ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"]) {
      scenario.input.assignments.push({ employeeId: scenario.employee.id, date: workDate, kind: "DUTY" });
    }
    const render = prepare(scenario);
    findControl(render(), props => props["data-date"] === date)?.onClick?.();
    const html = renderToStaticMarkup(render());
    const day = html.match(new RegExp(`<button[^>]*data-date="${date}"[^>]*>.*?</button>`))?.[0];
    expect(day).toMatch(/data-advice="avoid".*>×<\/span>/);
    expect(day).not.toContain("data-rest");
    expect(html).toContain("no sábado, no domingo nem nos dois dias");
    expect(html).toContain(`As férias não podem começar no ${weekday}.`);
  });

  it("shows the OFF marking on a holiday while preserving its restriction", () => {
    const scenario = fixture();
    scenario.input.policy.calendarMode = "MANUAL";
    scenario.input.policy.holidayDates.push("2026-12-11");
    const render = prepare(scenario);
    const date = findControl(render(), props => props["data-date"] === "2026-12-11");
    expect(date?.onClick).toBeTypeOf("function");
    date?.onClick?.();
    const html = renderToStaticMarkup(render());
    const holiday = html.match(/<button[^>]*data-date="2026-12-11"[^>]*>.*?<\/button>/)?.[0];
    expect(holiday).toMatch(/data-advice="avoid".*data-rest="OFF".*Folga na escala.*>F<\/span>/);
    expect(html).toContain("O início coincide com um feriado.");
  });

  it("labels a closed holiday with carried rest as FE*", () => {
    const scenario = fixture();
    scenario.input.assignments.push({
      employeeId: scenario.employee.id,
      date: "2026-12-25",
      kind: "HOLIDAY",
      monthlyCarry: true,
      carriedHolidayRest: true,
    });
    const html = renderToStaticMarkup(prepare(scenario)());
    const holiday = html.match(/<button[^>]*data-date="2026-12-25"[^>]*>.*?<\/button>/)?.[0];
    expect(holiday).toMatch(/data-advice="avoid".*Feriado com fechamento e folga herdada.*>FE\*<\/span>/);
  });
});

describe("download direto das sugestões de férias", () => {
  function renderPanel(report: Parameters<typeof VacationReportDownload>[0]) {
    state.cursor = 0;
    state.refCursor = 0;
    return VacationReportDownload(report);
  }

  const downloadButton = (tree: ReactNode) => findControl(tree, props => props.children === "Baixar PDF da equipe");

  it("baixa o PDF da equipe diretamente, com a revisão salva", async () => {
    const { workspace } = fixture();
    const report = { workspace, isCurrent: vi.fn(() => true) };
    const tree = renderPanel(report);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Possíveis datas para iniciar férias");
    expect(html).not.toMatch(/<input|<form|Dias corridos de férias/);
    expect(html).toContain("na revisão salva 4");
    expect(html).toContain("resume restrições e pendências");

    const anchor = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => anchor), body: { appendChild: vi.fn() } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:direct-team-vacations");
    const fetch = vi.fn(async () => new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } }));
    vi.stubGlobal("fetch", fetch);

    downloadButton(tree)?.onClick?.();
    await vi.waitFor(() => expect(anchor.click).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/escalas/vacation-report?id=saved-01&revision=4", {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    expect(report.isCurrent).toHaveBeenCalledWith(workspace);
    expect(anchor.download).toBe("ferias-equipe-filial-01-r4.pdf");
  });

  it("cancela a entrega se a revisão salva mudar durante o download", async () => {
    const { workspace } = fixture();
    let current = true;
    const report = { workspace, isCurrent: () => current };
    const createUrl = vi.spyOn(URL, "createObjectURL");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        current = false;
        return new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } });
      }),
    );
    downloadButton(renderPanel(report))?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(renderPanel(report))).toContain("A revisão mudou."));
    expect(createUrl).not.toHaveBeenCalled();
  });

  it("informa qual ação libera o download quando a revisão precisa ser atualizada", () => {
    const { workspace } = fixture();
    const report = { workspace, isCurrent: () => true, blockedReason: "Atualize primeiro a equipe da escala." };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const tree = renderPanel(report);
    expect(downloadButton(tree)?.disabled).toBe(true);
    expect(renderToStaticMarkup(tree)).toContain(report.blockedReason);
    downloadButton(tree)?.onClick?.();
    expect(fetch).not.toHaveBeenCalled();
  });
});
