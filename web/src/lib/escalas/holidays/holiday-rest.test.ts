import { describe, expect, it } from "vitest";
import { assertNoNewManualHolidayRest, decemberHolidayRestDates, hasBlockingDecemberHolidayRest, introducesDecemberHolidayRest } from "./holiday-rest";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import type { EscalaAssignment, EscalaInput } from "../types";

describe("manual holiday rest", () => {
  it("protects the Christmas neighbors, the New Year boundary, and configured December holidays", () => {
    const input = scopedMonthDraft("02", "2026-12");
    input.policy.holidayDates.push("2026-12-09");
    input.policy.closedDates.push("2026-12-10");
    expect([...decemberHolidayRestDates(input)].sort()).toEqual(["2026-12-08", "2026-12-24", "2026-12-26", "2026-12-31"]);
    expect([...decemberHolidayRestDates(scopedMonthDraft("02", "2027-01"))]).toEqual([]);
  });

  it.each(["2026-12-24", "2026-12-26", "2026-12-31"])("allows a manual December bridge rest on %s while detecting it in a solver proposal", date => {
    const input = scopedMonthDraft("02", "2026-12");
    const added = { ...input, assignments: [{ employeeId: "person", date, kind: "OFF" as const }] };
    expect(introducesDecemberHolidayRest(input, added)).toBe(true);
    expect(hasBlockingDecemberHolidayRest(input, added)).toBe(true);
    expect(() => assertNoNewManualHolidayRest(input, added)).not.toThrow();
  });

  it("does not turn an official holiday into a new manual rest", () => {
    const existing = scopedMonthDraft("07", "2027-01");
    const day = { employeeId: "person", date: "2027-01-01", kind: "OFF" as const };
    expect(() => assertNoNewManualHolidayRest(existing, { ...existing, assignments: [day] })).toThrow(
      "Não é possível criar ou mover uma folga manualmente para um feriado.",
    );
    const previouslyScheduled = { ...existing, assignments: [day] };
    expect(() => assertNoNewManualHolidayRest(previouslyScheduled, previouslyScheduled)).not.toThrow();
  });

  it("accepts required Saturday rest on an open holiday but requires the holiday marking after closure", () => {
    const input = scopedMonthDraft("01", "2027-05");
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    input.policy.calendarMode = "MANUAL";
    input.policy.holidayDates = ["2027-05-01"];
    const after = { ...input, assignments: [{ employeeId: "person", date: "2027-05-01", kind: "OFF" as const }] };
    expect(() => assertNoNewManualHolidayRest(input, after)).not.toThrow();
    expect(() =>
      assertNoNewManualHolidayRest(input, { ...after, policy: { ...after.policy, paidHolidayDates: ["2027-05-01"], closedDates: ["2027-05-01"] } }),
    ).toThrow("feriado");
  });
});

describe("December holiday rest during recalculation", () => {
  function fixture(month = "2026-12"): EscalaInput {
    const input = scopedMonthDraft("02", month);
    return {
      ...input,
      generationMode: "DAYS_AND_HOURS",
      employees: [
        {
          id: "person",
          registration: "0001",
          name: "Pessoa de teste",
          sector: "Reposição",
          role: "Repositor",
          weeklyHours: 40,
          shiftIds: [],
          activeFrom: input.startDate,
          offMode: "VARIABLE",
          fixedOffDays: [],
          offPattern: "ANY",
          maxConsecutiveSundays: 2,
          sundayRestRule: "COMMERCE",
          preferredOffDays: [],
          historyKnown: false,
          history: [],
        },
      ],
      assignments: [{ employeeId: "person", date: `${month}-24`, kind: "OFF", locked: false }],
    };
  }

  it("requires redistributing an existing unlocked variable rest on December 24", () => {
    const saved = fixture();
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(true);
    const redistributed = { ...saved, assignments: [{ ...saved.assignments[0], date: "2026-12-23" }] };
    expect(hasBlockingDecemberHolidayRest(saved, redistributed)).toBe(false);
    expect(saved.assignments[0].date).toBe("2026-12-24");
  });

  it("keeps hidden workbook rests while checking a holiday neighbor inside the selection", () => {
    const saved = { ...fixture(), scheduleWorkbookDates: ["2026-12-26", "2026-12-27"] };
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
    const extra = { ...saved, assignments: [...saved.assignments, { ...saved.assignments[0], date: "2026-12-26" }] };
    expect(hasBlockingDecemberHolidayRest(saved, extra)).toBe(true);
  });

  it("preserves an existing rest for an hours-only recalculation", () => {
    const saved = { ...fixture(), generationMode: "HOURS_ONLY" as const };
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
  });

  it.each([{ locked: true }, { monthlyCarry: true }] satisfies Partial<EscalaAssignment>[])("preserves a saved protected rest (%j)", protection => {
    const saved = fixture();
    saved.assignments[0] = { ...saved.assignments[0], ...protection };
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
  });

  it("treats a missing legacy lock as protected only for operators", () => {
    const saved = fixture();
    delete saved.assignments[0].locked;
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(true);
    expect(hasBlockingDecemberHolidayRest(saved, saved, true)).toBe(false);
  });

  it("preserves a fixed Thursday rest", () => {
    const saved = fixture();
    saved.employees[0].fixedOffDays = [3];
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
  });

  it("allows the required consecutive Saturday rest before a closed Sunday holiday", () => {
    const saved = fixture("2022-12");
    saved.employees[0].offPattern = "CONSECUTIVE";
    saved.policy.closedDates = ["2022-12-25"];
    saved.policy.holidayDates = ["2022-12-25"];
    saved.policy.paidHolidayDates = ["2022-12-25"];
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
  });

  it("ignores rests assigned to the AFASTADOS sector", () => {
    const saved = fixture();
    saved.employees[0].sector = "AFASTADOS";
    expect(hasBlockingDecemberHolidayRest(saved, saved)).toBe(false);
  });
});
