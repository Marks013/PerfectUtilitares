import { describe, expect, it } from "vitest";
import { scopedMonthDraft } from "./scoped-month-draft";

/** Primeiro planejamento de uma filial: 8h24 (42h) até 15/12/2027 e 8h (40h) a partir de 16/12/2027. */
describe("jornada padrão do primeiro planejamento", () => {
  it.each([
    ["2026-12", undefined, 42, "REST_ONLY"],
    ["2027-01", undefined, 42, "REST_ONLY"],
    ["2027-11", undefined, 42, "REST_ONLY"],
    // Começa antes e termina depois de 16/12/2027: referência de 42h; cada semana respeita o teto legal e os horários voltam a ser sugeridos.
    ["2027-12", undefined, 42, undefined],
    ["2027-12", "PAYROLL_21_20", 42, undefined],
    ["2028-01", undefined, 40, undefined],
    ["2028-01", "PAYROLL_21_20", 40, undefined],
  ] as const)("%s (%s): %sh, modo %s", (month, periodMode, hours, mode) => {
    const draft = scopedMonthDraft("02", month, periodMode);
    expect(draft.defaultWeeklyHours).toBe(hours);
    expect(draft.generationMode).toBe(mode);
  });
});
