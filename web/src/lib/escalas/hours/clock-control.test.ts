import { describe, expect, it } from "vitest";
import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { presenceDaysFor } from "./clock-control";
import { newLegacyInput } from "../calendar/legacy-calendar-test-fixture";
import type { EscalaAssignment } from "../types";

describe("troca para sem controle de horário na ficha", () => {
  it("transforma em presença só os dias editáveis de quem não tem mais horário", () => {
    const input = newLegacyInput("08", "Filial sintética", "2026-11", 40);
    const person = { ...newEmployee(40, input.shifts[0].id), id: "e", registration: "001", scheduleMode: "UNTIMED" as const, shiftIds: [] };
    input.policy = { ...input.policy, closedDates: ["2026-11-15"] };
    input.scheduleWorkbookDates = ["2026-11-10", "2026-11-11", "2026-11-15"];
    const work = (date: string, employeeId = "e"): EscalaAssignment => ({ employeeId, date, kind: "WORK", shiftId: input.shifts[0].id, locked: true });
    input.assignments = [work("2026-11-09"), work("2026-11-10"), work("2026-11-11", "outra"), work("2026-11-15")];
    expect(presenceDaysFor(input, person)).toEqual([
      work("2026-11-09"),
      { employeeId: "e", date: "2026-11-10", kind: "DUTY", locked: true },
      work("2026-11-11", "outra"),
      work("2026-11-15"),
    ]);
    expect(presenceDaysFor(input, { ...person, scheduleMode: "TIMED" })).toBe(input.assignments);
  });
});
