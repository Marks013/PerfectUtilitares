import { describe, expect, it } from "vitest";
import { dayOfWeek, operationalDates } from "../dates";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import type { EscalaAssignment, EscalaEmployee } from "../types";
import { buildTeamVacationAdvice, buildVacationAdvice } from "./vacation-advice";

const employee: EscalaEmployee = {
  id: "person",
  registration: "01",
  name: "Pessoa",
  sector: "Atendimento",
  role: "Operador",
  weeklyHours: 40,
  shiftIds: [],
  activeFrom: "",
  offMode: "VARIABLE",
  fixedOffDays: [],
  offPattern: "ANY",
  maxConsecutiveSundays: 1,
  preferredOffDays: [],
  historyKnown: false,
  history: [],
};

function fixture(offDays: number[] = [], month = "2027-02") {
  const input = scopedMonthDraft("07", month);
  input.employees = [employee];
  input.assignments = operationalDates(input).map(date => ({
    employeeId: employee.id,
    date,
    kind: offDays.includes(dayOfWeek(date)) ? "OFF" : "DUTY",
  }));
  return input;
}

describe("vacation start advice", () => {
  it("shares a team's calendar without mixing assignments, employment or confirmed future days", () => {
    const input = fixture();
    input.policy.calendarMode = "MANUAL";
    input.scheduleWorkbookDates = ["2027-02-26", "2027-02-27", "2027-02-28"];
    const people: EscalaEmployee[] = [
      { ...employee, planningFuture: [{ employeeId: employee.id, date: "2027-03-01", kind: "OFF" }] },
      { ...employee, id: "short", activeUntil: "2027-02-27" },
      { ...employee, id: "other", planningFuture: [{ employeeId: employee.id, date: "2027-03-01", kind: "OFF" }] },
    ];
    input.employees = people;
    for (const person of people.slice(1)) {
      input.assignments.push(
        ...input.scheduleWorkbookDates.map(date => ({
          employeeId: person.id,
          date,
          kind: "DUTY" as const,
        })),
      );
    }
    input.assignments.push({ employeeId: "short", date: "2027-02-27", kind: "OFF" });
    const before = structuredClone(input);
    const team = buildTeamVacationAdvice(input, people);
    expect(team).toEqual(people.map(person => ({ employee: person, days: buildVacationAdvice(input, person) })));
    expect(team.map(({ days }) => days.at(-1))).toEqual([
      {
        date: "2027-02-28",
        status: "avoid",
        reasons: [
          { type: "SUNDAY_START", date: "2027-02-28" },
          { type: "OFF", date: "2027-03-01" },
        ],
      },
      { date: "2027-02-28", status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-28" }] },
      { date: "2027-02-28", status: "avoid", reasons: [{ type: "SUNDAY_START", date: "2027-02-28" }] },
    ]);
    expect(team[1].days[1]).toMatchObject({ date: "2027-02-27", status: "avoid", rest: "OFF" });
    expect(input).toEqual(before);
  });

  it("suggests Monday through Wednesday when Saturday and Sunday are days off", () => {
    const days = buildVacationAdvice(fixture([5, 6]), employee).slice(0, 7);
    expect(days.filter(day => day.status === "suggested").map(day => day.date)).toEqual(["2027-02-01", "2027-02-02", "2027-02-03"]);
    expect(days[3]).toMatchObject({ status: "avoid", reasons: [{ type: "OFF", date: "2027-02-06" }] });
    expect(days[4]).toMatchObject({
      status: "avoid",
      reasons: [
        { type: "OFF", date: "2027-02-06" },
        { type: "OFF", date: "2027-02-07" },
      ],
    });
    expect(days[0]).toEqual({ date: "2027-02-01", status: "suggested", reasons: [] });
  });

  it("uses configured personal weekends instead of assuming them for every employee", () => {
    const input = fixture();
    input.branchCode = "01";
    input.branchName = "Matriz";
    input.assignments = input.assignments.filter(day => ![5, 6].includes(dayOfWeek(day.date)));
    expect(buildVacationAdvice(input, employee)[3]).toMatchObject({ status: "unknown" });
    const days = buildVacationAdvice(input, { ...employee, fixedOffDays: [5, 6] });
    expect(days.slice(0, 3).map(day => day.status)).toEqual(["suggested", "suggested", "suggested"]);
    expect(days[3]).toMatchObject({ status: "avoid", reasons: [{ type: "FIXED_REST", date: "2027-02-06" }] });
    expect(days[4].reasons).toEqual([
      { type: "FIXED_REST", date: "2027-02-06" },
      { type: "FIXED_REST", date: "2027-02-07" },
    ]);
  });

  it("uses personal fixed rests only when there is no explicit assignment", () => {
    const input = fixture();
    const person = { ...employee, fixedOffDays: [2, 6] };
    const daysWithWork = buildVacationAdvice(input, person);
    expect(daysWithWork[0].status).toBe("suggested");
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-03");
    const daysWithoutWork = buildVacationAdvice(input, person);
    expect(daysWithoutWork[0]).toMatchObject({ status: "avoid", reasons: [{ type: "FIXED_REST", date: "2027-02-03" }] });
    input.assignments.push({ employeeId: person.id, date: "2027-02-03", kind: "OFF" });
    expect(buildVacationAdvice(input, person)[0].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
  });

  it("checks each variable day off and includes the reason on the day off itself", () => {
    const days = buildVacationAdvice(fixture([2, 6]), employee).slice(0, 7);
    expect(days.map(day => day.status)).toEqual(["avoid", "avoid", "avoid", "suggested", "avoid", "avoid", "avoid"]);
    expect(days[1].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
    expect(days[2].reasons).toEqual([{ type: "OFF", date: "2027-02-03" }]);
    expect(days[4].reasons).toEqual([{ type: "OFF", date: "2027-02-07" }]);
  });

  it("blocks a worked Saturday or Sunday as a start without treating either day as weekly rest", () => {
    const days = buildVacationAdvice(fixture(), employee);
    expect(days.slice(3, 7)).toEqual([
      { date: "2027-02-04", status: "suggested", reasons: [] },
      { date: "2027-02-05", status: "suggested", reasons: [] },
      { date: "2027-02-06", status: "avoid", reasons: [{ type: "SATURDAY_START", date: "2027-02-06" }] },
      { date: "2027-02-07", status: "avoid", reasons: [{ type: "SUNDAY_START", date: "2027-02-07" }] },
    ]);
  });

  it("explains both the Saturday restriction and a Sunday holiday or weekly rest", () => {
    const input = fixture([6]);
    input.policy.calendarMode = "MANUAL";
    input.policy.holidayDates = ["2027-02-14"];
    const days = buildVacationAdvice(input, employee);
    expect(days[5].reasons).toEqual([
      { type: "SATURDAY_START", date: "2027-02-06" },
      { type: "OFF", date: "2027-02-07" },
    ]);
    expect(days[12].reasons).toEqual([
      { type: "SATURDAY_START", date: "2027-02-13" },
      { type: "HOLIDAY", date: "2027-02-14" },
    ]);
    expect(days[6]).toMatchObject({
      rest: "OFF",
      reasons: [
        { type: "SUNDAY_START", date: "2027-02-07" },
        { type: "OFF", date: "2027-02-07" },
      ],
    });
    expect(days[13].reasons).toEqual([
      { type: "SUNDAY_START", date: "2027-02-14" },
      { type: "HOLIDAY", date: "2027-02-14" },
    ]);
  });

  it("blocks both days before a confirmed variable rest in the next month", () => {
    const input = fixture([], "2027-03");
    const person: EscalaEmployee = { ...employee, planningFuture: [{ employeeId: employee.id, date: "2027-04-01", kind: "OFF" }] };
    const days = buildVacationAdvice(input, person);
    expect(days.at(-3)).toMatchObject({ date: "2027-03-29", status: "suggested" });
    for (const day of days.slice(-2)) {
      expect(day).toMatchObject({ status: "avoid", reasons: [{ type: "OFF", date: "2027-04-01" }] });
    }
  });

  it("checks the two days before an open holiday and retains reasons that overlap", () => {
    const input = fixture([5]);
    input.policy.holidayDates = ["2027-02-05"];
    input.policy.authorizedHolidayDates = ["2027-02-05"];
    const days = buildVacationAdvice(input, employee);
    expect(days[1].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-02-05" }] });
    expect(days[3]).toMatchObject({
      status: "avoid",
      reasons: [
        { type: "HOLIDAY", date: "2027-02-05" },
        { type: "OFF", date: "2027-02-06" },
      ],
    });
    expect(days[4].status).toBe("avoid");
  });

  it("separates an ordinary store closure from a holiday and drops obsolete local-calendar dates", () => {
    const input = fixture();
    input.policy.calendarMode = "LOCAL";
    input.policy.holidayDates = ["2027-02-04", "2027-02-06"];
    input.policy.closedDates = ["2027-02-04", "2027-02-07"];
    input.policy.calendarProvenance = { version: "legacy", municipality: "UMUARAMA", dates: ["2027-02-04"], closedDates: ["2027-02-04"] };
    const days = buildVacationAdvice(input, employee);
    expect(days[1].status).toBe("suggested");
    expect(days[4].reasons).toEqual([
      { type: "HOLIDAY", date: "2027-02-06" },
      { type: "CLOSURE", date: "2027-02-07" },
    ]);
  });

  it("checks a known holiday across the year boundary", () => {
    const days = buildVacationAdvice(fixture([], "2026-12"), employee);
    expect(days.at(-3)).toMatchObject({ date: "2026-12-29", status: "suggested" });
    for (const day of days.slice(-2)) {
      expect(day).toMatchObject({ status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-01-01" }] });
    }
  });

  it("keeps omitted workbook dates and unconfirmed boundary days out of suggestions", () => {
    const input = fixture([], "2027-03");
    input.scheduleWorkbookDates = ["2027-03-01", "2027-03-03", "2027-03-04", "2027-03-05", "2027-03-31"];
    const future: EscalaAssignment = { employeeId: employee.id, date: "2027-04-01", kind: "OFF" };
    input.assignments.push(future);
    const days = buildVacationAdvice(input, employee);
    expect(days.map(day => day.date)).toEqual(input.scheduleWorkbookDates);
    expect(days[0]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-03-02" }] });
    expect(days[1].status).toBe("suggested");
    expect(days.at(-1)).toMatchObject({
      status: "unknown",
      reasons: [
        { type: "UNKNOWN", date: "2027-04-01" },
        { type: "UNKNOWN", date: "2027-04-02" },
      ],
    });
  });

  it("checks both months of a payroll cycle and uses the published day beyond its end", () => {
    const input = scopedMonthDraft("07", "2027-02", "PAYROLL_21_20");
    input.policy.calendarMode = "MANUAL";
    input.assignments = operationalDates(input).map(date => ({ employeeId: employee.id, date, kind: "DUTY" }));
    const days = buildVacationAdvice(input, employee);
    expect(days[0]).toMatchObject({ date: "2027-01-21", status: "suggested" });
    expect(days.find(day => day.date === "2027-01-29")).toMatchObject({ status: "suggested" });
    expect(days.find(day => day.date === "2027-01-31")).toMatchObject({
      status: "avoid",
      reasons: [{ type: "SUNDAY_START", date: "2027-01-31" }],
    });
    expect(days.find(day => day.date === "2027-02-01")).toMatchObject({ status: "suggested" });
    expect(days.at(-1)).toMatchObject({
      date: "2027-02-20",
      status: "avoid",
      reasons: [{ type: "SATURDAY_START", date: "2027-02-20" }],
    });
    const future: EscalaAssignment = { employeeId: employee.id, date: "2027-02-21", kind: "OFF" };
    const confirmed = buildVacationAdvice(input, { ...employee, planningFuture: [future] });
    expect(confirmed.at(-1)).toMatchObject({
      date: "2027-02-20",
      status: "avoid",
      reasons: [
        { type: "SATURDAY_START", date: "2027-02-20" },
        { type: "OFF", date: "2027-02-21" },
      ],
    });
  });

  it("offers only the operational dates of the December workbook cutover", () => {
    const input = fixture([], "2026-12");
    input.scheduleWorkbookDates = operationalDates(input).filter(date => date >= "2026-12-13");
    const days = buildVacationAdvice(input, employee);
    expect(days.map(day => day.date)).toEqual(input.scheduleWorkbookDates);
    expect(days.at(-1)).toMatchObject({ date: "2026-12-31", status: "avoid", reasons: [{ type: "HOLIDAY", date: "2027-01-01" }] });
  });

  it("uses the selected person's assignments and checks absences only on the start date", () => {
    const input = fixture();
    input.assignments[2] = { employeeId: employee.id, date: "2027-02-03", kind: "ABSENCE" };
    input.assignments.push({ employeeId: "another-person", date: "2027-02-02", kind: "OFF" });
    const days = buildVacationAdvice(input, employee);
    expect(days[0].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "avoid", reasons: [{ type: "ABSENCE", date: "2027-02-03" }] });
  });

  it("keeps days outside employment and unmarked days unconfirmed", () => {
    const input = fixture();
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-05");
    const days = buildVacationAdvice(input, { ...employee, activeFrom: "2027-02-02", activeUntil: "2027-02-06" });
    expect(days[0]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-01" }] });
    expect(days[1].status).toBe("suggested");
    expect(days[2]).toMatchObject({ status: "unknown", reasons: [{ type: "UNKNOWN", date: "2027-02-05" }] });
    expect(days[6].status).toBe("unknown");
  });

  it("does not suggest a start on the calendar edge when the next days are unknown", () => {
    const input = fixture([], "2099-12");
    const days = buildVacationAdvice(input, employee);
    expect(days[0]).toMatchObject({ date: "2099-12-01", status: "suggested" });
    expect(days.at(-1)).toMatchObject({ date: "2099-12-31", status: "unknown" });
    expect(days.at(-1)?.reasons).toContainEqual({ type: "UNKNOWN", date: "2100-01-01" });
  });

  it("keeps Sunday closures for branch 02 at the calendar's upper boundary", () => {
    const input = { ...fixture([], "2099-12"), branchCode: "02", restRulesVersion: 3 as const };
    const days = buildVacationAdvice(input, employee);
    expect(days.find(day => day.date === "2099-12-27")).toMatchObject({
      status: "avoid",
      reasons: [
        { type: "SUNDAY_START", date: "2099-12-27" },
        { type: "CLOSURE", date: "2099-12-27" },
      ],
    });
    expect(days.filter(day => dayOfWeek(day.date) === 6).every(day => day.status === "avoid")).toBe(true);
  });

  it("keeps rest markings separate from holiday and closure restrictions", () => {
    const input = fixture([4]);
    Object.assign(input.policy, {
      calendarMode: "MANUAL",
      holidayDates: ["2027-02-05", "2027-02-12", "2027-02-19"],
      closedDates: ["2027-02-12", "2027-02-19"],
    });
    input.assignments = input.assignments.filter(day => day.date !== "2027-02-19");
    const carried = input.assignments.find(day => day.date === "2027-02-12");
    if (!carried) throw new Error("Marcação sintética ausente");
    Object.assign(carried, { kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true });
    const days = buildVacationAdvice(input, employee);
    expect(days.find(day => day.date === "2027-02-05")).toMatchObject({
      status: "avoid",
      rest: "OFF",
      reasons: [{ type: "HOLIDAY", date: "2027-02-05" }],
    });
    expect(days.find(day => day.date === "2027-02-12")).toMatchObject({
      status: "avoid",
      rest: "CARRIED_CLOSED_HOLIDAY_REST",
      reasons: [{ type: "HOLIDAY", date: "2027-02-12" }],
    });
    expect(days.find(day => day.date === "2027-02-19")).not.toHaveProperty("rest");
  });
});
