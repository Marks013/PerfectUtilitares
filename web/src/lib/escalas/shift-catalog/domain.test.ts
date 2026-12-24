import { describe, expect, it } from "vitest";
import { allocateInitialCatalog, appendCatalogEntries, fitsTurnoWorkBlockLimit, markingsFromShift, turnoClockMealIssue, turnoClockWorkMinutes } from "./domain";

const hasMinimumMeal = (marks: Parameters<typeof turnoClockMealIssue>[0]) => !turnoClockMealIssue(marks);

describe("turn catalog domain", () => {
  it("validates the reduced 04:00 and 05:50 journeys without inventing a lunch break", () => {
    expect(hasMinimumMeal(["08:00", "12:00", "00:00", "00:00"])).toBe(true);
    expect(hasMinimumMeal(["08:00", "12:01", "00:00", "00:00"])).toBe(false);
    expect(hasMinimumMeal(["08:00", "11:00", "11:15", "14:05"])).toBe(true);
    expect(hasMinimumMeal(["08:00", "11:00", "11:14", "14:04"])).toBe(false);
    expect(hasMinimumMeal(["08:00", "11:00", "11:16", "14:06"])).toBe(false);
    expect(hasMinimumMeal(["08:00", "11:00", "11:15", "14:15"])).toBe(true);
    expect(hasMinimumMeal(["08:00", "11:00", "11:15", "14:16"])).toBe(false);
  });

  it("aplica a permissão de intervalo curto só quando o planejamento a repassa", () => {
    const continuousFive = ["08:00", "13:00", "00:00", "00:00"] as const;
    // Catálogo global e horário padrão continuam estritos.
    expect(turnoClockMealIssue(continuousFive)).toMatch(/00:15/);
    expect(turnoClockMealIssue(continuousFive, { simulation: true })).toMatch(/00:15/);
    expect(turnoClockMealIssue(continuousFive, { simulation: false, allowShortMealSimulation: true })).toMatch(/00:15/);
    expect(turnoClockMealIssue(continuousFive, { simulation: true, allowShortMealSimulation: true })).toBeUndefined();
    // Acima de 6h a permissão não reduz o intervalo de 1h.
    expect(turnoClockMealIssue(["08:00", "12:00", "12:15", "15:00"], { simulation: true, allowShortMealSimulation: true })).toMatch(/01:00/);
  });

  it("mantém o teto de 00:15 para 05:50 e explica o máximo quando a permissão dispensa o intervalo", () => {
    const context = { simulation: true, allowShortMealSimulation: true };
    expect(turnoClockMealIssue(["08:00", "11:00", "11:00", "13:50"], context)).toBeUndefined();
    expect(turnoClockMealIssue(["08:00", "11:00", "11:15", "14:05"], context)).toBeUndefined();
    expect(turnoClockMealIssue(["08:00", "11:00", "11:30", "14:20"], context)).toBe("Para 05:50 de trabalho, use no máximo 00:15 de intervalo não remunerado.");
    expect(turnoClockMealIssue(["08:00", "11:00", "11:30", "14:20"])).toBe("Para 05:50 de trabalho, informe um intervalo não remunerado de 00:15.");
  });

  it("keeps separate caps for the two periods and totals the actual work", () => {
    const afternoonFive = ["07:36", "11:00", "12:00", "17:00"] as const;
    expect(turnoClockWorkMinutes(afternoonFive)).toEqual([204, 300]);
    expect(fitsTurnoWorkBlockLimit(afternoonFive)).toBe(true);
    expect(fitsTurnoWorkBlockLimit(["07:00", "12:00", "13:00", "16:24"])).toBe(true);
    expect(fitsTurnoWorkBlockLimit(["07:36", "10:59", "11:59", "17:00"])).toBe(false);
    expect(fitsTurnoWorkBlockLimit(["07:00", "12:01", "13:01", "16:24"])).toBe(false);
    expect(fitsTurnoWorkBlockLimit(["08:00", "12:00", "12:00", "16:00"])).toBe(false);
  });

  it("extracts one or two ordinary work periods without changing the four-mark key", () => {
    expect(markingsFromShift({ segments: [{ start: 480, end: 720, kind: "WORK" }] })).toEqual({ ok: true, markings: ["08:00", "12:00", "00:00", "00:00"] });

    expect(
      markingsFromShift({
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1104, kind: "WORK" },
        ],
      }),
    ).toEqual({ ok: true, markings: ["08:00", "12:00", "13:00", "18:24"] });
  });

  it("rejects all-zero, paid-break, overnight, partial and more than two work periods", () => {
    expect(markingsFromShift({ segments: [{ start: 0, end: 0, kind: "WORK" }] })).toMatchObject({ ok: false, reason: "ZERO_MARKINGS" });
    expect(
      markingsFromShift({
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "PAID_BREAK" },
          { start: 780, end: 1080, kind: "WORK" },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "PAID_BREAK" });
    expect(markingsFromShift({ segments: [{ start: 1320, end: 1500, kind: "WORK" }] })).toMatchObject({ ok: false, reason: "OVERNIGHT" });
    expect(
      markingsFromShift({
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "PARTIAL" });
    expect(
      markingsFromShift({
        segments: [
          { start: 480, end: 600, kind: "WORK" },
          { start: 600, end: 630, kind: "BREAK" },
          { start: 630, end: 750, kind: "WORK" },
          { start: 750, end: 780, kind: "BREAK" },
          { start: 780, end: 900, kind: "WORK" },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "TOO_MANY_PERIODS" });
  });

  it("assigns initial codes by numeric clock tuple and never renumbers later entries", () => {
    const initial = allocateInitialCatalog([
      ["09:00", "13:00", "14:00", "18:00"],
      ["08:00", "12:00", "13:00", "18:24"],
      ["08:00", "12:00", "13:00", "18:24"],
      ["08:00", "12:00", "00:00", "00:00"],
    ]);
    expect(initial.map(entry => [entry.code, entry.markings])).toEqual([
      [1500, ["08:00", "12:00", "00:00", "00:00"]],
      [1501, ["08:00", "12:00", "13:00", "18:24"]],
      [1502, ["09:00", "13:00", "14:00", "18:00"]],
    ]);
    const extended = appendCatalogEntries(initial, [
      ["07:00", "11:00", "12:00", "16:00"],
      ["08:00", "12:00", "13:00", "18:24"],
    ]);
    expect(extended.map(entry => entry.code)).toEqual([1500, 1501, 1502, 1503]);
    expect(extended[0]).toEqual(initial[0]);
    expect(extended[3].markings).toEqual(["07:00", "11:00", "12:00", "16:00"]);
  });

  it("keeps the second-pair-zero schedule distinct from four zeroes", () => {
    const [valid] = allocateInitialCatalog([["00:00", "08:00", "00:00", "00:00"]]);
    expect(valid.markings).toEqual(["00:00", "08:00", "00:00", "00:00"]);
    expect(allocateInitialCatalog([["00:00", "00:00", "00:00", "00:00"]])).toEqual([]);
  });
});
