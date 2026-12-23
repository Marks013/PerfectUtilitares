import { describe, expect, it } from "vitest";
import { assertSamePayrollCompany, readPayrollCompany } from "./payroll-company";

const first = { sourceFile: "06-2026.xlsx", sourceSheet: "Plan1" };
const second = { sourceFile: "07-2026.xlsx", sourceSheet: "Plan1" };

describe("salary advance company boundary", () => {
  it("reads the original company format and tolerates spacing, padding and accents across pages", () => {
    const company = readPayrollCompany(
      [
        ["0001", "Empresa Paraná", "Pág.:", 1],
        ["1", "-", "EMPRESA   PARANA", "Página:", 2],
      ],
      first,
      3,
    );
    expect(() =>
      assertSamePayrollCompany([
        { ...first, company },
        { ...second, company: "1 - Empresa Paraná" },
      ]),
    ).not.toThrow();
  });

  it("rejects a second company inside one input, even before merging multiple months", () => {
    expect(() =>
      readPayrollCompany(
        [
          ["0001", "Empresa Paraná", "Pág.:", 1],
          ["0002", "Empresa Paraná", "Pág.:", 2],
        ],
        first,
        3,
      ),
    ).toThrow(/empresas diferentes/);
  });

  it("requires documented company identity even for a single legacy INSS file", () => {
    const company = readPayrollCompany(
      [
        ["Apelido:", "MATRIZ"],
        ["1", "Pessoa Exemplo"],
      ],
      first,
      2,
    );
    expect(() => assertSamePayrollCompany([{ ...first, company }])).toThrow(/código e nome da empresa/);
  });
});
