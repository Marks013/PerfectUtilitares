import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EscalaAccessProvider } from "../access-context";
import { renderAsAdministrator } from "../access-test-support";
import { EmployeeEditor } from "./employee-editor";
import { newEmployee, newInput } from "../workspace/workspace-model";

const label = "Permitir até dois domingos trabalhados seguidos para este colaborador";

function editor(generationMode: "DAYS_AND_HOURS" | "HOURS_ONLY", allowed?: boolean) {
  const input = newInput("07", "Filial sintética", "2026-12", 42);
  input.generationMode = generationMode;
  const employee = {
    ...newEmployee(42),
    id: "person",
    registration: "01",
    name: "Pessoa sintética",
    sector: "Caixa",
    role: "Operadora de caixa",
    sex: "F" as const,
    ...(allowed === undefined ? {} : { allowTwoConsecutiveSundays: allowed }),
  };
  input.employees = [employee];
  return <EmployeeEditor employee={employee} input={input} onSave={vi.fn()} onCancel={vi.fn()} />;
}

function exceptionCheckbox(html: string) {
  const labelAt = html.indexOf(label);
  expect(labelAt).toBeGreaterThan(0);
  return html.slice(html.lastIndexOf("<label", labelAt), labelAt).match(/<input[^>]+>/)?.[0] ?? "";
}

describe("exceção individual de descanso aos domingos", () => {
  it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("mantém opção individual e acessível no modo %s", generationMode => {
    const html = renderAsAdministrator(editor(generationMode));
    const checkbox = exceptionCheckbox(html);
    expect(checkbox).toContain('type="checkbox"');
    expect(checkbox).not.toContain('checked=""');
    const descriptionId = checkbox.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(descriptionId).toBeTruthy();
    expect(html).toContain(`id="${descriptionId}"`);
    expect(html).toContain("Ao desmarcar, volta a valer a regra padrão.");
    expect(html).toContain("O terceiro domingo seguido continua bloqueado.");
    expect(exceptionCheckbox(renderAsAdministrator(editor(generationMode, true)))).toContain('checked=""');
    expect(exceptionCheckbox(renderAsAdministrator(editor(generationMode, false)))).not.toContain('checked=""');
  });

  it("não oferece a exceção ao operador, mesmo na filial concedida", () => {
    const html = renderToStaticMarkup(
      <EscalaAccessProvider
        value={{
          channel: "USERNAME",
          roleLabel: "Operador",
          administrator: false,
          allBranches: false,
          branches: [{ code: "07", label: "Filial sintética", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
        }}
      >
        {editor("DAYS_AND_HOURS", true)}
      </EscalaAccessProvider>,
    );
    expect(html).toContain('id="escala-employee-editor"');
    expect(html).not.toContain(label);
  });
});
