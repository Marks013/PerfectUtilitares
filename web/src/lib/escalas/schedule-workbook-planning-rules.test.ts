import { describe, expect, it, vi } from "vitest";
import { dateRange, dayOfWeek } from "./dates";
import { observedFixedRest } from "./schedule-workbook-planning-rules";

vi.mock("./dates", async original => {
  const actual = await original<typeof import("./dates")>();
  return { ...actual, dayOfWeek: vi.fn(actual.dayOfWeek) };
});

const dates = dateRange("2027-01-04", "2027-01-31");
const weeks = Array.from({ length: 4 }, (_, index) => ({ dates: dates.slice(index * 7, index * 7 + 7) }));
type Observation = Parameters<typeof observedFixedRest>[1][number];

describe("observações de folga fixa do XLSX", () => {
  it("agrupa quatro semanas em uma leitura por data e conserva a troca de folga fixa", () => {
    const observations = dates.map((date, index): Observation => ({ date, status: index % 7 === 0 ? "OFF" : "WORK" }));
    vi.mocked(dayOfWeek).mockClear();
    expect(observedFixedRest([3], observations, false, weeks)).toEqual([0]);
    expect(dayOfWeek).toHaveBeenCalledTimes(dates.length);
  });

  it("só reconhece dois dias fixos partindo de semanas inteiras com trabalho e folgas explícitos", () => {
    const observations = dates.map((date, index): Observation => ({ date, status: [0, 3].includes(index % 7) ? "OFF" : "WORK" }));
    expect(observedFixedRest([], observations, false, weeks)).toEqual([0, 3]);
    const incomplete = observations.map((day, index): Observation => index % 7 === 1 ? { ...day, status: "UNKNOWN" } : day);
    expect(observedFixedRest([], incomplete, false, weeks)).toEqual([]);
  });

  it("rejeita uma data de calendário inválida em meio às observações válidas", () => {
    const observations = dates.map((date, index): Observation => ({ date, status: index % 7 === 0 ? "OFF" : "WORK" }));
    observations.splice(5, 0, { date: "2027-02-30", status: "OFF" });
    expect(() => observedFixedRest([3], observations, false, weeks)).toThrow("Data inválida");
  });
});
