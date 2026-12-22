import { describe, expect, it } from "vitest";
import { latestClockChange, latestVariants } from "./latest-clock";

// Novembro de 2026: dia 2 é segunda-feira, dia 7 é sábado.
const day = (date: number, schedule: string, restCode = "T") => ({ date: `2026-11-${String(date).padStart(2, "0")}`, shiftId: schedule, schedule, restCode });

describe("último horário do período", () => {
  it("não marca alteração para quem tem um só horário", () => {
    expect(latestClockChange([day(2, "A"), day(3, "A")])).toBeUndefined();
    expect(latestClockChange([])).toBeUndefined();
  });

  it("depois de várias mudanças mostra o último horário e o primeiro dia dele", () => {
    expect(latestClockChange([day(2, "A"), day(3, "B"), day(4, "C"), day(5, "A"), day(6, "A")]))
      .toEqual({ schedule: "A", since: "2026-11-05", shiftId: "A" });
  });

  it("não trata o horário de sábado nem as semanas de 8h e 9h como alteração", () => {
    expect(latestClockChange([day(6, "A"), day(7, "Sábado"), day(9, "A")])).toBeUndefined();
    expect(latestClockChange([day(2, "A", "T8h"), day(3, "B", "T9h")])).toBeUndefined();
  });

  it("mantém o sábado próprio junto do horário atual de quem mudou", () => {
    const cells = [day(6, "A"), day(7, "S"), day(9, "B"), day(14, "S"), day(16, "B")];
    const proposedVariants = ["A", "B", "S"].map(shiftId => ({ shiftId, schedule: shiftId,
      dates: cells.filter(cell => cell.shiftId === shiftId).map(cell => cell.date) }));
    expect(latestVariants({ cells, proposedVariants })).toEqual([
      { shiftId: "B", schedule: "B", dates: ["2026-11-09", "2026-11-16"], changedOn: "2026-11-09" },
      { shiftId: "S", schedule: "S", dates: ["2026-11-14"], changedOn: undefined },
    ]);
  });
});
