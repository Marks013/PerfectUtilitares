import { describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { assertNoPublishedAbsenceChanges, type editDraftAbsences } from "./manual-absence";

function scenario() {
  const input = newInput("07", "Loja", "2027-01", 42);
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "local",
      registration: "0007",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2026-01-01",
      scheduleMode: "TIMED",
    },
  ];
  const edit = { registration: "0007", changedDates: new Set(["2027-01-05"]) } as unknown as ReturnType<typeof editDraftAbsences>;
  const published = { ...input, assignments: [{ employeeId: "local", date: "2027-01-05", kind: "OFF" as const, locked: false }] };
  const transaction = (status: "DRAFT" | "PUBLISHED") =>
    ({
      $executeRaw: vi.fn(),
      escalaWorkspace: {
        findMany: vi.fn(async ({ where }: { where: { status?: string } }) =>
          where.status && where.status !== status ? [] : [{ revisions: [{ input: published }] }],
        ),
      },
    }) as unknown as Parameters<typeof assertNoPublishedAbsenceChanges>[0];
  return { input, edit, transaction };
}

describe("lançamento de afastamento com planejamento vizinho", () => {
  it("bloqueia enquanto a vizinha está publicada", async () => {
    const { input, edit, transaction } = scenario();
    await expect(assertNoPublishedAbsenceChanges(transaction("PUBLISHED"), "tenant", "w1", input, edit)).rejects.toMatchObject({ status: 409 });
  });

  it("libera depois que a vizinha é reaberta como rascunho", async () => {
    const { input, edit, transaction } = scenario();
    await expect(assertNoPublishedAbsenceChanges(transaction("DRAFT"), "tenant", "w1", input, edit)).resolves.toBeUndefined();
  });
});
