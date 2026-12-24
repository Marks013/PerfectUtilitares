import { renderAsAdministrator as renderToStaticMarkup } from "../access-test-support";
import { renderToStaticMarkup as renderMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Employees } from "../team/employees";
import { EmployeeEditor } from "../team/employee-editor";
import { FixedRestFields } from "../holidays/fixed-rest-fields";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { fixedRestSlots, withFixedRestSlots } from "@/lib/escalas/rest/fixed-rest";
import { EscalaAccessProvider } from "../access-context";

describe("independent explicit fixed rests", () => {
  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("lets administration and scoped operators replace or disable the inherited rests in %s", (code, name) => {
    const input = newInput(code, name, "2026-11", 42);
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    const employee = withFixedRestSlots(newEmployee(42), [
      { enabled: true, weekday: 5 },
      { enabled: true, weekday: 6 },
    ]);
    input.employees = [employee];
    const editor = <EmployeeEditor input={input} employee={employee} onSave={vi.fn()} onCancel={vi.fn()} />;
    const operator = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code, label: name, capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
    } as const;
    for (const html of [renderToStaticMarkup(editor), renderMarkup(<EscalaAccessProvider value={operator}>{editor}</EscalaAccessProvider>)]) {
      expect(html).toContain("Folgas semanais deste colaborador");
      expect(html).toContain("No rodízio");
      expect(html).toMatch(/<option(?=[^>]*value="5")(?=[^>]*selected="")[^>]*>Fixa · Sábado/);
      expect(html).toMatch(/<option(?=[^>]*value="6")(?=[^>]*selected="")[^>]*>Fixa · Domingo/);
      expect(html).not.toContain("Esta regra é definida para toda a filial");
    }
    expect(employee.fixedOffDays).toEqual([5, 6]);
  });

  it("shows the same two selectors to the operator of the planning branch", () => {
    const input = newInput("11", "Teste", "2026-11", 42),
      employee = newEmployee(42);
    input.employees = [employee];
    const render = (code: string) =>
      renderMarkup(
        <EscalaAccessProvider
          value={{
            channel: "USERNAME",
            roleLabel: "Operador",
            administrator: false,
            allBranches: false,
            branches: [{ code, label: "Filial", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
          }}
        >
          <EmployeeEditor input={input} employee={employee} onSave={vi.fn()} onCancel={vi.fn()} />
        </EscalaAccessProvider>,
      );
    expect(render("11").match(/<select(?![^>]*disabled)[^>]*>/g)).toHaveLength(2);
    expect(render("12")).toBe("");
    input.generationMode = "HOURS_ONLY";
    const hoursOnly = render("11");
    expect(hoursOnly).not.toContain("<select");
    expect(hoursOnly).toContain("mantém as folgas da grade");
  });
  it("uses consultation instead of a no-op form for a managed team in hours-only mode", () => {
    const input = newInput("11", "Teste", "2026-11", 42);
    const employee = { ...newEmployee(42, input.shifts[0].id), name: "Ana", registration: "01", sector: "Loja", role: "Atendente" };
    input.employees = [employee];
    input.generationMode = "HOURS_ONLY";
    const operator = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "11", label: "Filial", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
    } as const;
    const onSave = vi.fn();
    const html = renderMarkup(
      <EscalaAccessProvider value={operator}>
        <EmployeeEditor managedTeam input={input} employee={employee} onSave={onSave} onCancel={vi.fn()} />
      </EscalaAccessProvider>,
    );
    expect(html).toContain("Consultar cadastro · Ana");
    expect(html).toContain("Folgas semanais registradas");
    expect(html).toContain("Fechar consulta");
    expect(html).not.toMatch(/<form|type="submit"|<select/);
    expect(onSave).not.toHaveBeenCalled();
    const team = renderMarkup(
      <EscalaAccessProvider value={operator}>
        <Employees managedTeam input={input} disabled={false} onChange={vi.fn()} renderSwap={() => null} />
      </EscalaAccessProvider>,
    );
    expect(team).toContain("Consultar cadastro");
    expect(team).toContain("Alterar horário");
  });
  it("offers one selection per rest with the rotation selected by default", () => {
    const input = newInput("11", "Teste", "2026-11", 42),
      employee = newEmployee(42);
    const html = renderToStaticMarkup(<EmployeeEditor input={input} employee={employee} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(employee.offMode).toBe("VARIABLE");
    expect(employee.fixedOffDays).toEqual([]);
    const fixedRestFields = html.match(/<fieldset[^>]*><legend[^>]*>Folgas semanais deste colaborador<\/legend>[\s\S]*?<\/fieldset>/)?.[0] ?? "";
    expect(fixedRestFields).toContain("Primeira folga");
    expect(fixedRestFields).toContain("Segunda folga");
    expect(fixedRestFields.match(/<select(?![^>]*disabled)[^>]*>/g)).toHaveLength(2);
    expect(fixedRestFields.match(/<option value="" selected="">No rodízio<\/option>/g)).toHaveLength(2);
    expect(fixedRestFields).not.toContain('type="checkbox"');
    expect(html).toMatch(/<option(?=[^>]*value="ANY")(?=[^>]*selected="")[^>]*>Priorizar folgas separadas \(padrão\)<\/option>/);
    expect(html).not.toContain("Quantas folgas fixas?");
    expect(html).not.toContain("Dias fixos aprovados");
  });
  it("retains legacy choices and independently remembers a disabled slot", () => {
    const input = newInput("11", "Teste", "2026-11", 42);
    const employee = { ...newEmployee(42), offMode: "MIXED" as const, fixedOffDays: [2] };
    const slots = fixedRestSlots(employee);
    slots[1] = { enabled: false, weekday: 4 };
    const edited = withFixedRestSlots(employee, slots);
    const html = renderToStaticMarkup(<FixedRestFields input={input} employee={edited} onChange={vi.fn()} />);
    expect(edited.fixedOffDays).toEqual([2]);
    expect(edited.fixedRestSlots?.[1]).toEqual({ enabled: false, weekday: 4 });
    expect(html).toContain('value="2" selected');
    expect(html).toContain('value="variable" selected="">No rodízio · dia guardado (sexta-feira)');
    expect(html).toContain("Voltar ao rodízio e guardar quarta-feira");
    expect(employee.fixedRestSlots).toBeUndefined();
  });
  it("shows branch closure separately and leaves personal slots disabled", () => {
    const input = newInput("02", "Icaraíma", "2026-12", 42),
      employee = newEmployee(42);
    const html = renderToStaticMarkup(<FixedRestFields input={input} employee={employee} onChange={vi.fn()} />);
    expect(html).toContain("A filial 02 fecha aos domingos.");
    expect(html.match(/<option value="" selected="">No rodízio<\/option>/g)).toHaveLength(2);
  });
  it("reports duplicate, Saturday and three-rest conflicts without changing data", () => {
    const input = newInput("02", "Icaraíma", "2026-12", 42);
    input.restRulesVersion = 3;
    const employee = withFixedRestSlots(newEmployee(42), [
      { enabled: true, weekday: 2 },
      { enabled: true, weekday: 5 },
    ]);
    const html = renderToStaticMarkup(<FixedRestFields input={input} employee={employee} onChange={vi.fn()} />);
    expect(html).toContain("A proposta automática mantém a folga fixa no sábado");
    expect(html).toContain("somam três descansos");
    expect(employee.fixedOffDays).toEqual([2, 5]);

    const duplicate = withFixedRestSlots(newEmployee(42), [
      { enabled: true, weekday: 2 },
      { enabled: false, weekday: 2 },
    ]);
    const duplicateHtml = renderToStaticMarkup(<FixedRestFields input={input} employee={duplicate} onChange={vi.fn()} />);
    expect(duplicateHtml).toContain("Este dia já foi fixado na outra folga. Selecione um dia diferente.");
    expect(duplicateHtml).toMatch(/<option(?=[^>]*value="2")(?=[^>]*disabled="")[^>]*>/);
    expect(duplicate.fixedOffDays).toEqual([2]);
  });
  it("permite escolher sábado, impede duplicidade e respeita o fechamento de domingo", () => {
    const input = newInput("11", "Teste", "2026-12", 42);
    const employee = newEmployee(42);
    const edited = withFixedRestSlots(employee, [
      { enabled: true, weekday: 5 },
      { enabled: false, weekday: null },
    ]);
    const markup = (employee: typeof edited) => renderToStaticMarkup(<FixedRestFields input={input} employee={employee} onChange={vi.fn()} />);
    const saturday = (html: string) => [...html.matchAll(/<option[^>]*value="5"[^>]*>/g)].map(([tag]) => tag);
    input.restRulesVersion = 3;
    expect(saturday(markup(employee))).toEqual(['<option value="5">', '<option value="5">']);
    const current = saturday(markup(edited));
    expect(current[0]).toContain('selected=""');
    expect(current[1]).toContain('disabled=""');
    expect(edited.fixedOffDays).toEqual([5]);

    input.branchCode = "02";
    const weekday = withFixedRestSlots(newEmployee(42), [
      { enabled: true, weekday: 2 },
      { enabled: false, weekday: null },
    ]);
    const html = renderToStaticMarkup(<FixedRestFields input={input} employee={weekday} onChange={vi.fn()} />);
    const second = html.match(/<select[^>]*>[\s\S]*?<\/select>/g)?.[1];
    expect(second).toMatch(/<option(?=[^>]*value="5")(?=[^>]*disabled="")[^>]*>/);
    expect(second).toMatch(/<option(?=[^>]*value="1")(?=[^>]*disabled="")[^>]*>/);
    expect(second).toContain('<option value="6">Fixa · Domingo</option>');
  });
});
