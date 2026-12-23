import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { EscalaAccessProvider } from "../access-context";
import { EscalaAccessBoundary } from "../workforce/operational-access";
import { CreateApprovedPlan } from "../review/approved-forms";
import { OperatorAdministration } from "../workforce/operator-administration";
import { Field } from "../controls";
import { PlanningPeriodFields } from "../plan/planning-period-fields";
import { Shifts } from "../rules/configuration";
import { newInput } from "./workspace-model";

const operator: EscalaClientAccess = {
  channel: "USERNAME",
  administrator: false,
  allBranches: false,
  roleLabel: "Filial",
  branches: [{ code: "07", label: "Centro", capabilities: ["workspace.read", "workspace.create", "shift.manage"] }],
};
const administrator: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
const as = (access: EscalaClientAccess | null, node: React.ReactNode) =>
  renderToStaticMarkup(<EscalaAccessProvider value={access}>{node}</EscalaAccessProvider>);

describe("operational roles and contextual controls", () => {
  it("offers registered name entry with an honest explanation instead of a shared password", () => {
    const html = renderToStaticMarkup(
      <EscalaAccessBoundary initialAccess={null}>
        <p>Protected</p>
      </EscalaAccessBoundary>,
    );
    expect(html).toContain("Nome cadastrado");
    expect(html).toContain("não comprova identidade pessoal");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("Protected");
  });
  it("offers only allowed branches and waits for the configuration lookup before opening a draft", () => {
    const createMonth = vi.fn();
    const html = as(operator, <CreateApprovedPlan disabled={false} createMonth={createMonth} />);
    expect(html).toContain("07 · Centro");
    expect(html).not.toContain("Código da filial");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Criar ou abrir rascunho/);
    expect(html).toContain("Fechamento de folha (21 a 20)");
    expect(createMonth).not.toHaveBeenCalled();
  });
  it("names the payroll month for its closing date and shows the full cross-month interval", () => {
    const html = renderToStaticMarkup(<PlanningPeriodFields mode="PAYROLL_21_20" month="2027-02" onMode={vi.fn()} onMonth={vi.fn()} />);
    expect(html).toContain('value="PAYROLL_21_20" selected=""');
    expect(html).toContain("Mês de fechamento");
    expect(html).toContain("21/01/2027 a 20/02/2027");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('value="02" selected="">Fevereiro');
    expect(html).toContain("Próximo mês");
  });
  it("reserves operator administration and free shift definitions to the administrative account", () => {
    expect(as(operator, <OperatorAdministration />)).toBe("");
    expect(as(null, <OperatorAdministration />)).toBe("");
    expect(as(administrator, <OperatorAdministration />)).toContain("Operadores e acessos");
    const input = newInput("07", "Centro", "2026-12", 42);
    expect(as(operator, <Shifts input={input} disabled={false} onChange={vi.fn()} />)).not.toContain("Adicionar turno");
    expect(as(administrator, <Shifts input={input} disabled={false} onChange={vi.fn()} />)).toContain("Adicionar turno");
  });
  it("associates help with the field while preserving an existing error description", () => {
    const html = renderToStaticMarkup(
      <Field label="Horário" hint="Use HH:MM">
        {id => <input id={id} aria-describedby="clock-error" />}
      </Field>,
    );
    const help = html.match(/<p id="([^"]+)"[^>]*>Use HH:MM/);
    expect(help).not.toBeNull();
    expect(html).toContain(`aria-describedby="clock-error ${help?.[1]}"`);
  });
});
