import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { planScheduleWorkbook } from "./schedule-workbook";
import { escalaInputSchema } from "../schema";

type WorkbookRow = Parameters<typeof planScheduleWorkbook>[1][number];
const dates = Array.from({ length: 31 }, (_, index) => `2026-12-${String(index + 1).padStart(2, "0")}`);

function rehired() {
  const input = newInput("07", "Loja", "2026-12", 42);
  const base = { ...newEmployee(42, input.shifts[0].id), name: "Pessoa", sector: "Caixa", role: "Operador", scheduleMode: "TIMED" as const };
  input.employees = [
    { ...base, id: "antigo", registration: "0001", activeFrom: "2026-01-01", activeUntil: "2026-12-05" },
    { ...base, id: "novo", registration: "0001", activeFrom: "2026-12-10" },
    { ...base, id: "outra", registration: "0002", activeFrom: "2026-01-01" },
  ];
  return input;
}

const row = (registration: string, rest: string) =>
  ({
    line: 5,
    registration,
    dates,
    clocks: new Map(),
    rests: new Set([rest]),
    duties: new Set<string>(),
    works: new Set<string>(),
    held: new Set<string>(),
    workDates: new Set<string>(),
  }) as unknown as WorkbookRow;

describe("importação da planilha com recontratação", () => {
  it("mantém os dois vínculos da mesma matrícula", () => {
    const { input } = planScheduleWorkbook(rehired(), [row("0002", "2026-12-07")], new Map());
    expect(input.employees.map(person => person.id)).toEqual(["antigo", "novo", "outra"]);
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("aplica a linha da matrícula ao vínculo atual", () => {
    const { input } = planScheduleWorkbook(rehired(), [row("0001", "2026-12-14")], new Map());
    expect(input.assignments.filter(day => day.date === "2026-12-14")).toEqual([expect.objectContaining({ employeeId: "novo", kind: "OFF" })]);
    expect(input.employees.map(person => person.id)).toEqual(["antigo", "novo", "outra"]);
  });
});
