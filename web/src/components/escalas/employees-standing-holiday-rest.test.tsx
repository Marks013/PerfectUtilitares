import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EscalaAccessProvider } from "./access-context";
import { renderAsAdministrator } from "./access-test-support";
import { Employees } from "./employees";
import { HolidayRestToggle } from "./person-summary";
import { newEmployee, newInput } from "./workspace-model";

function team(standing?: boolean) {
  const input = newInput("07", "Filial sintética", "2026-12", 42);
  input.employees = [{ ...newEmployee(42), id: "person", registration: "01", name: "Pessoa sintética", sector: "Caixa", role: "Operadora de caixa",
    activeFrom: "2026-01-01", scheduleMode: "UNTIMED", ...(standing === undefined ? {} : { holidayRestStanding: standing }) }];
  return input;
}
const render = (standing: boolean | undefined, disabled = false) => renderAsAdministrator(
  <HolidayRestToggle employee={team(standing).employees[0]} disabled={disabled} onChange={vi.fn()} />);
const teamList = <Employees input={team()} disabled={false} onChange={vi.fn()} onStandingHolidayRest={vi.fn()} standingHolidayRestDisabled={false} />;

describe("folga permanente em feriado na ficha da pessoa", () => {
  it("oferece liberar e, depois de liberado, retirar", () => {
    expect(render(undefined)).toContain("Liberar folga permanente em feriado");
    const on = render(true);
    expect(on).toContain("Retirar folga permanente em feriado");
    expect(on).toContain('aria-pressed="true"');
    expect(renderAsAdministrator(teamList)).toMatch(/>Configurar<span[^>]*> Pessoa sintética/);
  });

  it("desabilita o botão com alterações pendentes e não o oferece ao operador", () => {
    expect(render(undefined, true)).toMatch(/<button[^>]*disabled=""[^>]*>Liberar folga permanente/);
    const operator = renderToStaticMarkup(<EscalaAccessProvider value={{
      channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
      branches: [{ code: "07", label: "Filial sintética", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
    }}>{teamList}</EscalaAccessProvider>);
    expect(operator).not.toContain("folga permanente em feriado");
    expect(operator).not.toContain(">Configurar<");
  });
});

describe("liberar a folga em feriado para toda a equipe", () => {
  const renderAll = (disabled = false) => renderAsAdministrator(
    <Employees input={team()} disabled={false} onChange={vi.fn()} onStandingHolidayRest={vi.fn()} onStandingHolidayRestAll={vi.fn()} standingHolidayRestDisabled={disabled} />);

  it("oferece liberar e retirar para todos ao administrador, e desabilita com alterações pendentes", () => {
    const html = renderAll();
    expect(html).toContain("Liberar folga em feriado para toda a equipe");
    expect(html).toContain("Retirar de toda a equipe");
    expect(renderAll(true)).toMatch(/<button[^>]*disabled=""[^>]*>Liberar folga em feriado para toda a equipe/);
  });

  it("não oferece ao operador", () => {
    const operator = renderToStaticMarkup(<EscalaAccessProvider value={{
      channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
      branches: [{ code: "07", label: "Filial sintética", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
    }}><Employees input={team()} disabled={false} onChange={vi.fn()} onStandingHolidayRestAll={vi.fn()} standingHolidayRestDisabled={false} /></EscalaAccessProvider>);
    expect(operator).not.toContain("toda a equipe");
  });
});
