import { renderAsAdministrator as renderToStaticMarkup } from "../access-test-support";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { GenerationModeOption } from "./generation-mode-option";
import { Publication } from "../review/publication";
import { Roster } from "../roster/roster";
import {
  changeBranchWeeklyHours,
  changeGenerationMode,
  coverageDefinitionChanged,
  newEmployee,
  newInput,
  scenarioDefinitionChanged,
} from "../workspace/workspace-model";

function fixture() {
  const input = newInput("11", "Loja", "2026-11", 42);
  input.employees = [{ ...newEmployee(42, "turno-inicial"), id: "person", sector: "Açougue" }];
  input.assignments = [
    { employeeId: "person", date: "2026-11-02", kind: "OFF", locked: true },
    { employeeId: "person", date: "2026-11-03", kind: "ABSENCE" },
    { employeeId: "person", date: "2026-11-04", kind: "WORK", shiftId: "turno-inicial", locked: true },
  ];
  input.demands = [
    { id: "estimated", sector: "Açougue", date: "2026-11-02", start: 480, end: 720, minimum: 1, estimated: true },
    { id: "informed", sector: "Açougue", date: "2026-11-02", start: 480, end: 720, minimum: 1 },
  ];
  return input;
}

describe("calculation scope choice", () => {
  it("shows the imported clocks at the same weekly load and brings suggestions back at a different load", () => {
    const input = fixture(),
      onChange = vi.fn();
    Object.assign(input.employees[0], {
      scheduleMode: "TIMED",
      weeklyHoursMode: "BRANCH",
      sourceSchedule: {
        report: "FPRE136",
        code: "42",
        description: "Jornada de teste",
        weekday: "07:36-11:30 / 13:30-18:00",
        saturday: "00:00-00:00 / 00:00-00:00",
      },
    });
    const render = (value: typeof input, readOnly = false, officialFpre136EmployeeIds = ["person"]) =>
      renderToStaticMarkup(
        <GenerationModeOption input={value} disabled={false} onChange={onChange} readOnly={readOnly} officialFpre136EmployeeIds={officialFpre136EmployeeIds} />,
      );
    const official = render(input);
    expect(official).toContain("Horários da Base Global em uso");
    expect(official).not.toContain('type="radio"');
    const hoursOnly = changeGenerationMode(input, "HOURS_ONLY");
    expect(render(hoursOnly)).toContain("Selecionar geração de folgas");
    expect(render(hoursOnly, true)).toContain("Peça à administração para selecionar a geração de folgas");
    expect(render(input, false, [])).toContain("Folgas e horários");
    expect(render(input, false, [])).not.toContain("Horários da Base Global em uso");
    expect(render(changeBranchWeeklyHours(input, 40))).toContain("Folgas e horários");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps full grade generation and distinguishes the profile's entry-only suggestion", () => {
    const input = { ...fixture(), branchCode: "01", branchName: "Matriz" };
    const onChange = vi.fn();
    const full = renderToStaticMarkup(<GenerationModeOption input={input} disabled={false} onChange={onChange} />);
    expect(full).toMatch(/<input(?=[^>]*value="DAYS_AND_HOURS")(?=[^>]*checked="")[^>]*>/);
    expect(full).toContain("Grade e ajuste de entrada");
    expect(full).toContain("Só folgas");
    expect(full).toContain("Ajustar só a entrada");
    expect(full).toContain("folgas fixas de cada colaborador");
    const hours = renderToStaticMarkup(<GenerationModeOption input={changeGenerationMode(input, "HOURS_ONLY")} disabled={false} onChange={onChange} />);
    expect(hours).toContain("mantém a saída, o intervalo e os dias já registrados");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("defaults to days and hours with three explicitly labelled radio choices", () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(<GenerationModeOption input={fixture()} disabled={false} onChange={onChange} />);
    expect(html).toContain("O que gerar?");
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toMatch(/<input(?=[^>]*value="DAYS_AND_HOURS")(?=[^>]*checked="")[^>]*>/);
    expect(html).not.toMatch(/<input(?=[^>]*value="REST_ONLY")(?=[^>]*checked="")[^>]*>/);
    expect(html).toContain("Folgas e horários");
    expect(html).toContain("Só folgas");
    expect(onChange).not.toHaveBeenCalled();
  });
  it("explains the reference clocks and mixed daily durations without claiming times will be optimized", () => {
    const input = changeGenerationMode(fixture(), "REST_ONLY");
    const html = renderToStaticMarkup(<GenerationModeOption input={input} disabled onChange={vi.fn()} />);
    expect(html).toContain('disabled=""');
    expect(html).toMatch(/<input(?=[^>]*value="REST_ONLY")(?=[^>]*checked="")[^>]*>/);
    expect(html).toContain("sem otimizar entradas e saídas");
    expect(html).toContain("dias de 8h e 9h");
    expect(html).toContain("Horários bloqueados são preservados");
  });
  it("marks a saved roster stale while keeping locks, absences, clocks, people and informed minima", () => {
    const input = fixture(),
      before = structuredClone(input);
    const next = changeGenerationMode(input, "REST_ONLY");
    expect(next.generationMode).toBe("REST_ONLY");
    expect(next.needsRegeneration).toBe(true);
    expect(next.assignments).toBe(input.assignments);
    expect(next.employees).toBe(input.employees);
    expect(next.shifts).toBe(input.shifts);
    expect(next.policy).toBe(input.policy);
    expect(next.demands).toEqual([input.demands[1]]);
    expect(scenarioDefinitionChanged(input, next)).toBe(true);
    expect(coverageDefinitionChanged(input, { ...input, generationMode: "REST_ONLY" })).toBe(true);
    expect(input).toEqual(before);
    expect(changeGenerationMode(next, "REST_ONLY")).toBe(next);
  });
  it("treats absent mode as the existing default and does not mark an empty plan stale", () => {
    const input = newInput("11", "Loja", "2026-11", 42);
    expect(changeGenerationMode(input, "DAYS_AND_HOURS")).toBe(input);
    expect(scenarioDefinitionChanged(input, { ...input, generationMode: "DAYS_AND_HOURS" })).toBe(false);
    expect(coverageDefinitionChanged(input, { ...input, generationMode: "DAYS_AND_HOURS" })).toBe(false);
    expect(changeGenerationMode(input, "REST_ONLY").needsRegeneration).toBe(false);
  });
  it("prefers rest-only files and preview while retaining explicit hourly and combined views", () => {
    const input = changeGenerationMode(fixture(), "REST_ONLY");
    const validation = { valid: true, readyToPublish: false, summaries: [], issues: [], minimumCoverageMargin: null };
    const workspace: EscalaWorkspace = {
      id: "plan",
      revision: 1,
      status: "DRAFT",
      canEdit: true,
      canPublish: false,
      updatedAt: "2026-11-06",
      input,
      validation,
    };
    const files = renderToStaticMarkup(<Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} />);
    const rest = renderToStaticMarkup(<Roster input={input} validation={validation} disabled={false} onChange={vi.fn()} permissions={{ canUnlock: false }} />);
    expect(files).toContain('<option value="rest" selected="">');
    expect(rest).toContain('<option value="rest" selected="">');
    for (const html of [files, rest]) {
      expect(html).toContain('value="hours"');
      expect(html).toContain('value="both"');
    }
    const explicit = renderToStaticMarkup(
      <Publication workspace={workspace} mode="hours" validation={validation} dirty={false} busy={false} onPublish={vi.fn()} />,
    );
    expect(explicit).toContain('<option value="hours" selected="">');
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
