import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access-view";
import type { EscalaAssignment } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "./access-context";
import { branchAbsenceChange, RosterCellAbsence } from "./roster-cell-absence";
import { newEmployee, newInput } from "./workspace-model";

const input = newInput("06", "Loja sintética", "2026-12", 42);
const person = { ...newEmployee(42, input.shifts[0].id), activeFrom: "2026-12-01", registration: "0001" };
const day = "2026-12-03";
const absence: EscalaAssignment = { employeeId: person.id, date: day, kind: "ABSENCE", absenceSource: "MANUAL" };
const operator: EscalaClientAccess = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador",
  branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }] };

describe("afastamentos na célula da escala", () => {
  it("oferece edição a quem gerencia a equipe da própria filial, sem chamar API ao renderizar", () => {
    const save = vi.fn();
    const changed = vi.fn();
    const render = (access: EscalaClientAccess, managed: boolean, assignment?: EscalaAssignment) => renderToStaticMarkup(
      <EscalaAccessProvider value={access}><RosterCellAbsence input={input} person={person} date={day} assignment={assignment}
        administrator={access.administrator} managed={managed} onLocalChange={save} onGlobalChange={changed} /></EscalaAccessProvider>,
    );
    expect(render(operator, true)).toContain("Lançar afastamento");
    expect(render(operator, true, absence)).toContain("Conferir ou corrigir afastamento");
    expect(render(operator, false, absence)).toContain("Conferir ou corrigir afastamento");
    expect(render({ ...operator, branches: [{ ...operator.branches[0], code: "07" }] }, true, absence)).toBe("");
    expect(render({ ...operator, branches: [{ ...operator.branches[0], capabilities: ["workspace.read", "employee.manage"] }] }, true)).toBe("");
    expect(save).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("não oferece alteração em feriado, bloqueio explícito ou dia legado protegido", () => {
    for (const assignment of [
      { ...absence, locked: true },
      { ...absence, kind: "HOLIDAY" as const },
      { employeeId: person.id, date: day, kind: "OFF" as const },
    ]) {
      const html = renderToStaticMarkup(<EscalaAccessProvider value={operator}>
        <RosterCellAbsence input={input} person={person} date={day} assignment={assignment}
          administrator={false} managed onGlobalChange={vi.fn()} />
      </EscalaAccessProvider>);
      expect(html).toBe("");
    }
  });

  it("usa o dia seguinte como retorno e a data de início anterior como chave de edição", () => {
    const initial = { startDate: "2026-12-03", endDate: null };
    expect(branchAbsenceChange(person.registration, { ...initial, endDate: "2026-12-31" }, initial)).toEqual({
      action: "SET_RETURN_DATE", registration: "0001", startDate: "2026-12-03", returnDate: "2027-01-01",
    });
    expect(branchAbsenceChange(person.registration, { startDate: "2026-12-02", endDate: null }, initial)).toEqual({
      action: "SET_ABSENCE", registration: "0001", startDate: "2026-12-02", endDate: null, previousStartDate: "2026-12-03",
    });
  });
});
