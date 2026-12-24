import { describe, expect, it } from "vitest";
import { escalaInputSchema } from "../schema";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import { escalaAbsenceReasonLabels, escalaAbsenceReasons } from "../types";

describe("motivos de afastamento", () => {
  it("inclui acidente de trabalho com rótulo e aceita o motivo no planejamento", () => {
    expect(escalaAbsenceReasons).toContain("WORK_ACCIDENT");
    expect(escalaAbsenceReasonLabels.WORK_ACCIDENT).toBe("Acidente de trabalho");
    const draft = scopedMonthDraft("02", "2026-12");
    const parsed = escalaInputSchema.safeParse({
      ...draft,
      employees: [
        {
          id: "a",
          registration: "0001",
          name: "Pessoa",
          sector: "Caixa",
          role: "Operador",
          weeklyHours: 42,
          shiftIds: [],
          activeFrom: "2026-12-01",
          offMode: "VARIABLE",
          fixedOffDays: [],
          offPattern: "ANY",
          maxConsecutiveSundays: 1,
          preferredOffDays: [],
          historyKnown: false,
          history: [],
        },
      ],
      assignments: [{ employeeId: "a", date: "2026-12-14", kind: "ABSENCE", absenceReason: "WORK_ACCIDENT" }],
    });
    expect(parsed.success).toBe(true);
  });
});
