import { describe, expect, it } from "vitest";
import { dayOfWeek, operationalDates } from "./dates";
import { scopedMonthDraft } from "./scoped-month-draft";
import type { EscalaAssignment, EscalaEmployee } from "./types";
import { buildVacationAdvice } from "./vacation-advice";

const employee: EscalaEmployee = {
  id: "person", registration: "01", name: "Pessoa", sector: "Atendimento", role: "Operador",
  weeklyHours: 40, shiftIds: [], activeFrom: "", offMode: "VARIABLE", fixedOffDays: [],
  offPattern: "ANY", maxConsecutiveSundays: 1, preferredOffDays: [], historyKnown: false, history: [],
};

function fixture(offDays: number[] = [], month = "2027-02") {
  const input = scopedMonthDraft("07", month);
  input.employees = [employee];
  input.assignments = operationalDates(input).map(date => ({
    employeeId: employee.id, date, kind: offDays.includes(dayOfWeek(date)) ? "OFF" : "DUTY",
  }));
  return input;
}

describe("vacation start advice", () => {
  it("suggests Monday through Wednesday when Saturday and Sunday are days off", () => {
    const days = buildVacationAdvice(fixture([5, 6]), employee, 10).slice(0, 7);
    expect(days.filter(day => day.status === "suggested").map(day => day.date))
      .toEqual(["2027-02-01", "2027-02-02", "2027-02-03"]);
    expect(days[3]).toMatchObject({ status: "avoid", reasons: [{ type: "OFF", date: "2027-02-06" }] });
    expect(days[4]).toMatchObject({ status: "avoid", reasons: [{ type: "OFF", date: "2027-02-06" }, { type: "OFF", date: "2027-02-07" }] });
    expect(days[0].endDate).toBe("2027-02-10");
  });

  it("reads the effective branch weekend even before its rests are recorded", () => {
    const input = fixture();
    input.branchCode = "01";
    input.branchName = "Matriz";
    input.assignments = input.assignments.filter(day => ![5, 6].includes(dayOfWeek(day.date)));
    const days = buildVacationAdvice(input, employee, 5);
    expect(days.slice(0, 3).map(day => day.status)).toEqual(["suggested", "suggested", "suggested"]);
    expect(days[3]).toMatchObject({ status: "avoid", reasons: [{ type: "FIXED_REST", date: "2027-02-06" }] });
    expect(days[4].reasons).toEqual([{ type: "FIXED_REST", date: "2027-02-06" }, { type: "FIXED_REST", date: "2027-02-07" }]);
  });

  it("uses personal fixed rests only when there is no explicit assignment", () => {
    const input = fixture();
    const person = { ...employee, fixedOffDays: [2, 6] };
    const daysWithWork = buildVacationAdvice(input, person, 3);
    expect(daysWithWork[0].status).toBe("suggested");
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-03");
    const daysWithoutWork = buildVacationAdvice(input, person, 3);
    expect(daysWithoutWork[0]).toMatchObject({ status: "avoid", reasons: [{ type: "FIXED_REST", date: "2027-02-03" }] });
    input.assignments.push({ employeeId: person.id, date: "2027-02-03", kind: "OFF" });
    expect(buildVacationAdvice(input, person, 3)[0].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
  });

  it("checks each variable day off and includes the reason on the day off itself", () => {
    const days = buildVacationAdvice(fixture([2, 6]), employee, 1).slice(0, 7);
    expect(days.map(day => day.status)).toEqual(["avoid", "avoid", "avoid", "suggested", "avoid", "avoid", "avoid"]);
    expect(days[1].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
    expect(days[2].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
    expect(days[4].reasons).toEqual([{ type: "OFF", date: "2027-02-07" }]);
    expect(days[3].endDate).toBe(days[3].date);
  });

  it("checks the two days before an open holiday and retains reasons that overlap", () => {
    const input = fixture([5]);
    input.policy.holidayDates = ["2027-02-05"];
    input.policy.authorizedHolidayDates = ["2027-02-05"];
    const days = buildVacationAdvice(input, employee, 7);
    expect(days[1].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-02-05" }] });
    expect(days[3]).toMatchObject({ status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-02-05" }, { type: "OFF", date: "2027-02-06" }] });
    expect(days[4].status).toBe("avoid");
  });

  it("separates an ordinary store closure from a holiday and drops obsolete local-calendar dates", () => {
    const input = fixture();
    input.policy.calendarMode = "LOCAL";
    input.policy.holidayDates = ["2027-02-04", "2027-02-06"];
    input.policy.closedDates = ["2027-02-04", "2027-02-07"];
    input.policy.calendarProvenance = { version: "legacy", municipality: "UMUARAMA", dates: ["2027-02-04"], closedDates: ["2027-02-04"] };
    const days = buildVacationAdvice(input, employee, 7);
    expect(days[1].status).toBe("suggested");
    expect(days[4].reasons).toEqual([{ type: "HOLIDAY", date: "2027-02-06" }, { type: "CLOSURE", date: "2027-02-07" }]);
  });

  it("checks a known holiday across the month and calculates the inclusive finish across years", () => {
    const days = buildVacationAdvice(fixture([], "2026-12"), employee, 10);
    expect(days.at(-3)).toMatchObject({ date: "2026-12-29", endDate: "2027-01-07", status: "suggested" });
    for (const day of days.slice(-2)) {
      expect(day).toMatchObject({ status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-01-01" }] });
    }
  });

  it("keeps omitted workbook dates and unconfirmed boundary days out of suggestions", () => {
    const input = fixture();
    input.scheduleWorkbookDates = ["2027-02-01", "2027-02-03", "2027-02-04", "2027-02-05", "2027-02-28"];
    const future: EscalaAssignment = { employeeId: employee.id, date: "2027-03-01", kind: "OFF" };
    input.assignments.push(future);
    const days = buildVacationAdvice(input, employee, 3);
    expect(days.map(day => day.date)).toEqual(input.scheduleWorkbookDates);
    expect(days[0]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-02" }] });
    expect(days[1].status).toBe("suggested");
    expect(days.at(-1)).toMatchObject({
      status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-03-01" }, { type: "UNKNOWN", date: "2027-03-02" }],
    });
  });

  it("checks both months of a payroll cycle and uses the published day beyond its end", () => {
    const input = scopedMonthDraft("07", "2027-02", "PAYROLL_21_20");
    input.policy.calendarMode = "MANUAL";
    input.assignments = operationalDates(input).map(date => ({ employeeId: employee.id, date, kind: "DUTY" }));
    const days = buildVacationAdvice(input, employee, 3);
    expect(days[0]).toMatchObject({ date: "2027-01-21", status: "suggested", endDate: "2027-01-23" });
    expect(days.find(day => day.date === "2027-01-31")).toMatchObject({ status: "suggested", endDate: "2027-02-02" });
    expect(days.at(-1)).toMatchObject({ date: "2027-02-20", status: "unknown" });
    const future: EscalaAssignment = { employeeId: employee.id, date: "2027-02-21", kind: "OFF" };
    const confirmed = buildVacationAdvice(input, { ...employee, planningFuture: [future] }, 3);
    expect(confirmed.at(-1)).toMatchObject({
      date: "2027-02-20", status: "avoid", reasons: [{ type: "OFF", date: "2027-02-21" }],
    });
  });

  it("offers only the operational dates of the December workbook cutover", () => {
    const input = fixture([], "2026-12");
    input.scheduleWorkbookDates = operationalDates(input).filter(date => date >= "2026-12-13");
    const days = buildVacationAdvice(input, employee, 5);
    expect(days.map(day => day.date)).toEqual(input.scheduleWorkbookDates);
    expect(days.at(-1)).toMatchObject({ date: "2026-12-31", status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-01-01" }] });
  });

  it("uses the selected person's assignments and checks absences only on the start date", () => {
    const input = fixture();
    input.assignments[2] = { employeeId: employee.id, date: "2027-02-03", kind: "ABSENCE" };
    input.assignments.push({ employeeId: "another-person", date: "2027-02-02", kind: "OFF" });
    const days = buildVacationAdvice(input, employee, 1);
    expect(days[0].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "avoid", reasons: [{ type: "ABSENCE", date: "2027-02-03" }] });
  });

  it("keeps days outside employment and unmarked days unconfirmed", () => {
    const input = fixture();
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-05");
    const days = buildVacationAdvice(input, { ...employee, activeFrom: "2027-02-02", activeUntil: "2027-02-06" }, 1);
    expect(days[0]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-01" }] });
    expect(days[1].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-05" }] });
    expect(days[6].status).toBe("unknown");
  });

  it("keeps duration informational outside the visible period and flags a finish after employment", () => {
    const input = fixture();
    const month = buildVacationAdvice(input, employee, 30);
    expect(month[0]).toMatchObject({ status: "suggested", endDate: "2027-03-02", visibleUntil: "2027-02-28" });
    const endingEmployment = buildVacationAdvice(input, { ...employee, activeUntil: "2027-02-20" }, 21);
    expect(endingEmployment[0]).toMatchObject({ status: "unknown", reasons: [{ type: "EMPLOYMENT_END", date: "2027-02-20" }] });
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])("rejects invalid or unsupported duration %s", duration => {
    expect(buildVacationAdvice(fixture(), employee, duration)).toEqual([]);
  });

  it("keeps valid dates and identifies individual finishes outside the supported calendar", () => {
    const input = fixture([], "2099-12");
    const days = buildVacationAdvice(input, employee, 2);
    expect(days[0]).toMatchObject({ date: "2099-12-01", status: "suggested", endDate: "2099-12-02" });
    expect(days.at(-1)).toMatchObject({ date: "2099-12-31", status: "unknown", endDate: undefined });
    expect(days.at(-1)?.reasons).toContainEqual({ type: "CALENDAR_LIMIT", date: "2099-12-31" });
    expect(buildVacationAdvice(input, employee, 33).every(day => day.reasons.some(reason => reason.type === "CALENDAR_LIMIT"))).toBe(true);
  });

  it("keeps Sunday closures for branch 02 at the calendar's upper boundary", () => {
    const input = { ...fixture([], "2099-12"), branchCode: "02", restRulesVersion: 3 as const };
    const days = buildVacationAdvice(input, employee, 2);
    expect(days.find(day => day.date === "2099-12-27")).toMatchObject({
      status: "avoid", reasons: [{ type: "CLOSURE", date: "2099-12-27" }],
    });
    expect(days.filter(day => dayOfWeek(day.date) === 6).every(day => day.status === "avoid")).toBe(true);
  });

  it("keeps rest markings separate from holiday and closure restrictions", () => {
    const input = fixture([4]);
    Object.assign(input.policy, { calendarMode: "MANUAL", holidayDates: ["2027-02-05", "2027-02-12", "2027-02-19"],
      closedDates: ["2027-02-12", "2027-02-19"] });
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-19");
    const carried = input.assignments.find(day => day.date === "2027-02-12");
    if (!carried) throw new Error("Marcação sintética ausente");
    Object.assign(carried, { kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true });
    const days = buildVacationAdvice(input, employee, 3);
    expect(days.find(day => day.date === "2027-02-05")).toMatchObject({
      status: "avoid", rest: "OFF", reasons: [{ type: "HOLIDAY", date: "2027-02-05" }],
    });
    expect(days.find(day => day.date === "2027-02-12")).toMatchObject({
      status: "avoid", rest: "CARRIED_CLOSED_HOLIDAY_REST", reasons: [{ type: "HOLIDAY", date: "2027-02-12" }],
    });
    expect(days.find(day => day.date === "2027-02-19")).not.toHaveProperty("rest");
  });
});
