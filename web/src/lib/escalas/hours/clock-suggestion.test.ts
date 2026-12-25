import { afterEach, describe, expect, it, vi } from "vitest";
import { changeBranchWeeklyHours, newInput, weeklyHoursOptions } from "@/components/escalas/workspace/workspace-model";
import { clockSuggestionDisabled, defaultEscalaExportMode } from "./clock-suggestion";
import { assertGenerationRosterReady } from "../generation/generation-readiness";
import { carryMonthlyConfiguration } from "../monthly/monthly-creation";
import type { EscalaInput } from "../types";

const draft = (hours: 40 | 42 | 44, generationMode?: EscalaInput["generationMode"]): EscalaInput => ({
  ...newInput("11", "Loja", "2026-11", hours),
  generationMode,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("jornada de 42 horas sem sugestão de horários", () => {
  it("recusa antes do cálculo os modos que sugerem horários e mantém a geração de folgas", () => {
    for (const mode of [undefined, "DAYS_AND_HOURS", "HOURS_ONLY"] as const) {
      expect(() => assertGenerationRosterReady(draft(42, mode))).toThrow(expect.objectContaining({ status: 422, code: "ESCALA_CLOCK_SUGGESTION_DISABLED" }));
    }
    expect(() => assertGenerationRosterReady(draft(42, "REST_ONLY"))).not.toThrow();
    expect(() => assertGenerationRosterReady(draft(44, "DAYS_AND_HOURS"))).not.toThrow();
    expect(() => assertGenerationRosterReady(draft(40, "DAYS_AND_HOURS"))).not.toThrow();
  });

  it("só volta a sugerir horários em 42h pela chave de contingência do servidor", () => {
    expect(clockSuggestionDisabled({ defaultWeeklyHours: 42 })).toBe(true);
    vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "0");
    expect(clockSuggestionDisabled({ defaultWeeklyHours: 42 })).toBe(true);
    vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
    expect(clockSuggestionDisabled({ defaultWeeklyHours: 42 })).toBe(false);
    expect(() => assertGenerationRosterReady(draft(42, "DAYS_AND_HOURS"))).not.toThrow();
  });

  it("novo rascunho ou troca para 42h já seleciona a geração de folgas", () => {
    expect(newInput("11", "Loja", "2026-11", 42).generationMode).toBe("REST_ONLY");
    expect(newInput("11", "Loja", "2026-11", 44).generationMode).toBeUndefined();
    const changed = changeBranchWeeklyHours(draft(44, "DAYS_AND_HOURS"), 42);
    expect(changed).toMatchObject({ defaultWeeklyHours: 42, generationMode: "REST_ONLY", needsRegeneration: true });
    expect(changeBranchWeeklyHours(changed, 40).generationMode).toBeUndefined();
    expect(changeBranchWeeklyHours(draft(44, "REST_ONLY"), 40).generationMode).toBe("REST_ONLY");
  });

  it("o mês seguinte de um planejamento de 42h herda a jornada e passa a sugerir só folgas", () => {
    const target = newInput("11", "Loja", "2027-01", 40);
    expect(carryMonthlyConfiguration(target, { ...draft(42, "DAYS_AND_HOURS"), visibleMonth: "2026-12" })).toMatchObject({
      defaultWeeklyHours: 42,
      generationMode: "REST_ONLY",
    });
    expect(carryMonthlyConfiguration(target, { ...draft(44, "DAYS_AND_HOURS"), visibleMonth: "2026-12" }).generationMode).toBe("DAYS_AND_HOURS");
  });

  it("volta a sugerir horários quando o período alcança as 40h, e a planilha segue com os horários", () => {
    expect(clockSuggestionDisabled({ defaultWeeklyHours: 42, endDate: "2027-12-15" })).toBe(true);
    expect(clockSuggestionDisabled({ defaultWeeklyHours: 42, endDate: "2027-12-31" })).toBe(false);
    const december = newInput("11", "Loja", "2027-12", 42);
    expect(() => assertGenerationRosterReady({ ...december, generationMode: "DAYS_AND_HOURS" })).not.toThrow();
    expect(defaultEscalaExportMode({ ...december, generationMode: "REST_ONLY" }, false)).toBe("both");
    const january = carryMonthlyConfiguration(newInput("11", "Loja", "2028-01", 40), { ...newInput("11", "Loja", "2027-12", 42), visibleMonth: "2027-12" });
    expect(january.defaultWeeklyHours).toBe(40);
  });

  it("o mês que alcança as 40h, vindo de um de 42h, volta a sugerir horários", () => {
    const november = { ...draft(42, "REST_ONLY"), ...newInput("11", "Loja", "2027-11", 42), generationMode: "REST_ONLY" as const, visibleMonth: "2027-11" };
    const december = carryMonthlyConfiguration(newInput("11", "Loja", "2027-12", 42), november);
    expect(december.generationMode).toBe("DAYS_AND_HOURS");
    const forty = { ...newInput("11", "Loja", "2027-11", 40), generationMode: "REST_ONLY" as const, visibleMonth: "2027-11" };
    expect(carryMonthlyConfiguration(newInput("11", "Loja", "2027-12", 40), forty).generationMode).toBe("REST_ONLY");
  });

  it("a jornada de 44h não é mais oferecida, mas um registro antigo de 44h continua visível", () => {
    expect(weeklyHoursOptions()).toEqual([40, 42]);
    expect(weeklyHoursOptions(42)).toEqual([40, 42]);
    expect(weeklyHoursOptions(44)).toEqual([40, 42, 44]);
  });

  it("planilha e PDF de 42h continuam com os horários por padrão", () => {
    expect(defaultEscalaExportMode(draft(42, "REST_ONLY"), false)).toBe("both");
    expect(defaultEscalaExportMode(draft(40, "REST_ONLY"), false)).toBe("rest");
    expect(defaultEscalaExportMode(draft(40, "DAYS_AND_HOURS"), false)).toBe("both");
    expect(defaultEscalaExportMode(draft(42, "REST_ONLY"), true)).toBe("hours");
  });
});
