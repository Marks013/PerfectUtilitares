import { describe, expect, it } from "vitest";
import { prepareWithMonthlyCarry, retainMonthlyCarry } from "./monthly-carry-guard";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import type { EscalaAssignment } from "../types";

describe("monthly carry provenance", () => {
  const holiday = { employeeId: "person", date: "2027-01-01", kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true } as const;
  const inherited = { employeeId: "person", date: "2027-01-03", kind: "OFF", locked: false, monthlyCarry: true } as const;
  const setup = () => ({ ...scopedMonthDraft("07", "2027-01"), assignments: [holiday, inherited] });

  it("discards caller-created provenance and keeps an unchanged stored holiday coincidence", () => {
    const saved = setup();
    expect(retainMonthlyCarry(undefined, saved).assignments.every(day => !day.monthlyCarry && !day.carriedHolidayRest)).toBe(true);
    expect(retainMonthlyCarry(saved, saved).assignments).toEqual(saved.assignments);
    const edited: EscalaAssignment = { ...inherited, kind: "DUTY" };
    expect(retainMonthlyCarry(saved, { ...saved, assignments: [holiday, edited] }).assignments[1]).not.toHaveProperty("monthlyCarry");
  });

  it("keeps inherited rests flexible in a closed month without unpinning manual days", () => {
    const manual: EscalaAssignment = { ...inherited, date: "2027-01-04", locked: true, monthlyCarry: undefined };
    const saved = { ...setup(), assignments: [holiday, inherited, manual] };
    const result = prepareWithMonthlyCarry(saved, input => ({ input }));
    expect(result.input.assignments).toEqual([holiday, inherited, manual]);
  });

  it("protects an existing inherited rest on a permitted open holiday without pinning ordinary inherited rests", () => {
    const openHoliday: EscalaAssignment = {
      employeeId: "person",
      date: "2026-12-09",
      kind: "OFF",
      locked: false,
      monthlyCarry: true,
      carriedHolidayRest: true,
    };
    const ordinary = { ...inherited, date: "2026-12-10" };
    const draft = scopedMonthDraft("07", "2026-12");
    const input = {
      ...draft,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      planningWeekStartsOn: "MONDAY" as const,
      policy: { ...draft.policy, holidayDates: [openHoliday.date], closedDates: [], holidayRestAllowed: true },
      assignments: [openHoliday, ordinary],
    };
    const result = prepareWithMonthlyCarry(input, prepared => {
      expect(prepared.assignments[0].locked).toBe(true);
      expect(prepared.assignments[1].locked).toBe(false);
      return { input: prepared };
    });
    expect(result.input.assignments).toEqual(input.assignments);
    const forbidden = { ...input, policy: { ...input.policy, holidayRestAllowed: false } };
    expect(prepareWithMonthlyCarry(forbidden, prepared => ({ input: prepared })).input).toBe(forbidden);
  });

  it("retains temporary pins in a legacy expanded monthly plan", () => {
    const saved = { ...setup(), startDate: "2026-12-27", endDate: "2027-02-06" };
    const result = prepareWithMonthlyCarry(saved, input => {
      expect(input.assignments[0]).toBe(holiday);
      expect(input.assignments[1].locked).toBe(true);
      return { input, phase: "prepared" };
    });
    expect(result.input.assignments).toEqual(saved.assignments);
    expect(result.phase).toBe("prepared");
    expect(() => prepareWithMonthlyCarry(saved, input => ({ input: { ...input, assignments: [holiday] } }))).toThrow(
      "As folgas ou horários herdados conflitam",
    );
  });

  it("names the first person and day that cannot be kept when generation is refused", () => {
    const saved = {
      ...setup(),
      startDate: "2026-12-27",
      endDate: "2027-02-06",
      employees: [{ id: "person", name: "Maria Teste", registration: "1234" } as never],
    };
    expect(() => prepareWithMonthlyCarry(saved, input => ({ input: { ...input, assignments: [holiday] } }))).toThrow(
      "Maria Teste (matrícula 1234) em 03/01/2027",
    );
  });
});
