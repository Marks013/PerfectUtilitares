import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { inheritSundayExceptions } from "./sunday-exception-inheritance";
import type { EscalaEmployee, EscalaInput } from "../types";

const person = (registration: string, extra: Partial<EscalaEmployee> = {}): EscalaEmployee => ({
  ...newEmployee(42),
  id: `p-${registration}`,
  registration,
  name: "Pessoa sintética",
  sector: "Loja",
  role: "Operador",
  activeFrom: "2026-01-01",
  scheduleMode: "UNTIMED",
  ...extra,
});
const month = (value: string, people: EscalaEmployee[]): EscalaInput => ({ ...newInput("07", "Loja sintética", value, 42), employees: people });

describe("exceção individual de 2 domingos seguidos entre meses", () => {
  const source = month("2026-11", [
    person("1", { allowTwoConsecutiveSundays: true }),
    person("2"),
    person("3", { allowTwoConsecutiveSundays: true, activeUntil: "2026-10-01" }),
  ]);

  it("herda no mês seguinte só a pessoa autorizada, de um mês publicado", () => {
    const next = inheritSundayExceptions(month("2026-12", [person("1"), person("2"), person("3"), person("4")]), source, "PUBLISHED");
    expect(next.employees.map(item => item.allowTwoConsecutiveSundays)).toEqual([true, undefined, undefined, undefined]);
  });

  it("não herda de rascunho nem de outra filial", () => {
    const target = month("2026-12", [person("1")]);
    expect(inheritSundayExceptions(target, source, "DRAFT")).toBe(target);
    expect(inheritSundayExceptions({ ...target, branchCode: "08" }, source, "PUBLISHED").employees[0].allowTwoConsecutiveSundays).toBeUndefined();
  });

  it("respeita a revogação explícita feita no mês novo", () => {
    const target = month("2026-12", [person("1", { allowTwoConsecutiveSundays: false })]);
    expect(inheritSundayExceptions(target, source, "PUBLISHED")).toBe(target);
  });
});
