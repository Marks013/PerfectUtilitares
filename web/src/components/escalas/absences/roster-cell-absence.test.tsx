import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaAssignment } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import { branchAbsenceChange, RosterBulkAbsence, RosterCellAbsence } from "./roster-cell-absence";
import { newEmployee, newInput } from "../workspace/workspace-model";

const input = newInput("06", "Loja sintética", "2026-12", 42);
const person = { ...newEmployee(42, input.shifts[0].id), activeFrom: "2026-12-01", registration: "0001" };
const day = "2026-12-03";
const absence: EscalaAssignment = { employeeId: person.id, date: day, kind: "ABSENCE", absenceSource: "MANUAL" };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  administrator: false,
  allBranches: false,
  roleLabel: "Operador",
  branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
};

describe("afastamentos na célula da escala", () => {
  it("oferece edição a quem gerencia a equipe da própria filial, sem chamar API ao renderizar", () => {
    const save = vi.fn();
    const changed = vi.fn();
    const render = (access: EscalaClientAccess, managed: boolean, assignment?: EscalaAssignment) =>
      renderWithQueries(
        <EscalaAccessProvider value={access}>
          <RosterCellAbsence
            input={input}
            person={person}
            date={day}
            assignment={assignment}
            administrator={access.administrator}
            managed={managed}
            onLocalChange={save}
            onGlobalChange={changed}
          />
        </EscalaAccessProvider>,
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
      const html = renderWithQueries(
        <EscalaAccessProvider value={operator}>
          <RosterCellAbsence input={input} person={person} date={day} assignment={assignment} administrator={false} managed onGlobalChange={vi.fn()} />
        </EscalaAccessProvider>,
      );
      expect(html).toBe("");
    }
  });

  it("usa o dia seguinte como retorno e a data de início anterior como chave de edição", () => {
    const initial = { startDate: "2026-12-03", endDate: null };
    expect(branchAbsenceChange(person.registration, { ...initial, endDate: "2026-12-31" }, initial)).toEqual({
      action: "SET_RETURN_DATE",
      registration: "0001",
      startDate: "2026-12-03",
      returnDate: "2027-01-01",
    });
    expect(branchAbsenceChange(person.registration, { startDate: "2026-12-02", endDate: null }, initial)).toEqual({
      action: "SET_ABSENCE",
      registration: "0001",
      startDate: "2026-12-02",
      endDate: null,
      previousStartDate: "2026-12-03",
    });
    expect(branchAbsenceChange(person.registration, { startDate: "2027-01-02", endDate: "2027-01-31", reason: "VACATION" })).toEqual({
      action: "SET_ABSENCE",
      registration: "0001",
      startDate: "2027-01-02",
      endDate: "2027-01-31",
      reason: "VACATION",
    });
  });
});

// Consulta à base, confirmação, recusas e cliques repetidos são exercitados em e2e/escalas-grade-base.spec.ts e escalas-grade-dias.spec.ts.
describe("afastamento em lote", () => {
  const person = { ...newEmployee(42, input.shifts[0].id), name: "Pessoa sintética", activeFrom: "2026-12-01", registration: "0001" };
  const dates = ["2026-12-14", "2026-12-15", "2026-12-16"];
  const render = (overrides: Partial<Parameters<typeof RosterBulkAbsence>[0]> = {}, access = operator) =>
    renderWithQueries(
      <EscalaAccessProvider value={access}>
        <RosterBulkAbsence
          input={{ ...input, employees: [person] }}
          person={person}
          managed={false}
          dates={dates}
          onDone={vi.fn()}
          onLocalChange={vi.fn()}
          {...overrides}
        />
      </EscalaAccessProvider>,
    );

  it("nega outra filial, datas puladas e qualquer folga, afastamento ou bloqueio já salvo", () => {
    expect(render({}, { ...operator, branches: [{ ...operator.branches[0], code: "07" }] })).toBe("");
    expect(render({ dates: [dates[0], dates[2]] })).toContain("dias consecutivos");
    for (const [kind, locked] of [
      ["OFF", true],
      ["ABSENCE", false],
      ["HOLIDAY", false],
      ["WORK", true],
      ["WORK", undefined],
    ] as const) {
      expect(render({ input: { ...input, employees: [person], assignments: [{ employeeId: person.id, date: dates[1], kind, locked }] } })).not.toContain(
        "Confirmar afastamento</button>",
      );
    }
  });

  it("anuncia onde o afastamento será gravado antes de confirmar", () => {
    expect(render()).toContain("somente neste rascunho");
    expect(render({ managed: true, onGlobalChange: vi.fn() })).toContain("Consultando");
  });
});
