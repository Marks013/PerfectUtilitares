import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { exportEscalaXlsx } from "../export/export";
import { planScheduleWorkbook, readScheduleWorkbook } from "./schedule-workbook";
import { identityTargets, withWorkbookIdentity, workbookIdentityChanges } from "./schedule-workbook-identity";
import type { EscalaWorkspace } from "../types";

const people = [
  { registration: "0001", name: "Pessoa A", sector: "Caixa", role: "Operador" },
  { registration: "0002", name: "Pessoa B", sector: "Padaria", role: "Padeiro" },
];

describe("cargo e setor da planilha contra o cadastro", () => {
  it("lista só o que difere e mantém o cadastro quando a célula está vazia", () => {
    const changes = workbookIdentityChanges(people, [
      { line: 6, registration: "0002", role: "Chefe de Padaria" },
      { line: 5, registration: "0001", sector: "Frente de loja", role: "Operador" },
      { line: 7, registration: "9999", sector: "Outro" },
    ]);
    expect(changes).toEqual([
      { line: 5, registration: "0001", name: "Pessoa A", before: { sector: "Caixa", role: "Operador" }, after: { sector: "Frente de loja", role: "Operador" } },
      {
        line: 6,
        registration: "0002",
        name: "Pessoa B",
        before: { sector: "Padaria", role: "Padeiro" },
        after: { sector: "Padaria", role: "Chefe de Padaria" },
      },
    ]);
    expect(identityTargets(changes)).toEqual([
      { registration: "0001", sector: "Frente de loja", role: "Operador" },
      { registration: "0002", sector: "Padaria", role: "Chefe de Padaria" },
    ]);
  });

  it("ignora maiúsculas, acentos e espaços repetidos e as linhas só de realocação", () => {
    expect(
      workbookIdentityChanges(people, [
        { line: 5, registration: "0001", sector: "  CAIXA ", role: "operador" },
        { line: 6, registration: "0002", sector: "padaria", role: "PÁDEIRO", training: { only: false } },
      ]),
    ).toEqual([]);
    expect(workbookIdentityChanges(people, [{ line: 5, registration: "0001", sector: "Outro", training: { only: true } }])).toEqual([]);
  });

  it("aplica por matrícula somente os valores confirmados", () => {
    const employees = [
      { ...newEmployee(42), id: "a", registration: "0001", sector: "Caixa", role: "Operador" },
      { ...newEmployee(42), id: "b", registration: "0002", sector: "Padaria", role: "Padeiro" },
    ];
    const next = withWorkbookIdentity({ employees }, [{ registration: "0002", sector: "Açougue", role: "Açougueiro" }]);
    expect(next.employees.map(({ sector, role }) => [sector, role])).toEqual([
      ["Caixa", "Operador"],
      ["Açougue", "Açougueiro"],
    ]);
    expect(withWorkbookIdentity({ employees }, [])).toEqual({ employees });
  });

  it("lê Setor e Cargo da planilha exportada e só aponta diferença quando alguém os alterou", async () => {
    const input = newInput("07", "Loja sintética", "2026-11", 42);
    input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
    input.employees = [
      {
        ...newEmployee(42, input.shifts[0].id),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-01-01",
        scheduleMode: "UNTIMED",
      },
    ];
    const workspace: EscalaWorkspace = {
      id: "w",
      revision: 1,
      status: "DRAFT",
      input,
      canEdit: true,
      canPublish: false,
      updatedAt: "2026-11-01",
      validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    };
    const read = async (source: EscalaWorkspace) => readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), input, []);

    const same = await read(workspace);
    expect(same[0]).toMatchObject({ registration: "0001", sector: "Caixa", role: "Operador" });
    expect(workbookIdentityChanges(input.employees, same)).toEqual([]);

    const edited = structuredClone(workspace);
    edited.input.employees[0] = { ...edited.input.employees[0], sector: "Padaria", role: "Chefe" };
    const rows = await read(edited);
    const changes = workbookIdentityChanges(input.employees, rows);
    expect(changes).toMatchObject([{ registration: "0001", before: { sector: "Caixa", role: "Operador" }, after: { sector: "Padaria", role: "Chefe" } }]);
    // O planejamento em si não depende do cadastro novo: nada além de cargo e setor muda.
    const plan = planScheduleWorkbook(input, rows, new Map(), false, []);
    expect(plan.input.employees[0]).toMatchObject({ sector: "Caixa", role: "Operador" });
  });
});
