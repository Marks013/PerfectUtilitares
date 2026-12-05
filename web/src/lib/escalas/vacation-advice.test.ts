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

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])("rejects invalid or unsupported duration %s", duration => {
    expect(buildVacationAdvice(fixture(), employee, duration)).toEqual([]);
  });

  it("rejects a finish outside the supported civil dates", () => {
    expect(buildVacationAdvice(fixture([], "2099-12"), employee, 2)).toEqual([]);
  });
});
