import { expect, it } from "vitest";
import type { PayrollReferenceRow } from "./payroll-reference-contracts";
import { planPayrollReferences } from "./payroll-reference-plan";

const from = (code: string, markings: string, source: PayrollReferenceRow["source"] = "VALIDATOR_COPY") => ({ code, markings, source });

it("normaliza 0993 e 0003 sem mudar a jornada contínua", () => {
  expect(planPayrollReferences([from("0993", "07:00 13:00"), from("0003", "13:00 19:00", "ADMIN_CONFIRMED")], [], new Set())).toEqual({
    existing: 0, rejected: [], additions: [
      { code: 3, markings: "13:00 19:00 00:00 00:00", source: "ADMIN_CONFIRMED", linkOnly: false },
      { code: 993, markings: "07:00 13:00 00:00 00:00", source: "VALIDATOR_COPY", linkOnly: false },
    ],
  });
});

it("mantém códigos já gravados; não copia alias conflitante, geometria duplicada nem horário próprio", () => {
  const existing = [{ code: 993, markings: "07:00 13:00 00:00 00:00", source: "VALIDATOR_COPY", linkOnly: false }] as const;
  const result = planPayrollReferences([
    from("0993", "13:00 19:00"), from("993", "07:00 13:00"),
    from("0003", "06:00 12:00"), from("0042", "06:00 12:00 00:00 00:00"),
    from("0007", "08:00 12:00 13:00 17:00", "ADMIN_CONFIRMED"), from("1299", "99:00 19:00"),
  ], existing, new Set(["08:00 12:00 13:00 17:00"]));
  expect(result.existing).toBe(1);
  expect(result.additions).toEqual([]);
  expect(result.rejected.map(row => row.reason)).toEqual([
    "CLOCK_CONFLICT", "ESCALAS_CLOCK_EXISTS", "CLOCK_CONFLICT", "CODE_CONFLICT", "CODE_CONFLICT", "INVALID_CLOCK",
  ]);
});

it("preserva um identificador já usado na folha só para vínculo, sem criar uma segunda opção", () => {
  const marks = "08:00 12:00 13:00 17:00";
  expect(planPayrollReferences([from("0007", marks, "ADMIN_CONFIRMED"), from("0007", marks)], [], new Set([marks]))).toEqual({
    existing: 0, rejected: [], additions: [{ code: 7, markings: marks, source: "VALIDATOR_COPY", linkOnly: true }],
  });
});
