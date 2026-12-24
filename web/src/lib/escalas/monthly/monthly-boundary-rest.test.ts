import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { publishedPlanningContext } from "../calendar/continuity";
import { addDays } from "../dates";
import { requiredMonthlyBoundaryRests, withRequiredMonthlyBoundaryRest } from "./monthly-boundary-rest";
import type { EscalaAssignment } from "../types";
import { protectedRestFrom, validateEscala } from "../validation/validation";

function fixture(branchCode = "11", month = "2027-01") {
  const input = newInput(branchCode, "Filial teste", month, 42);
  input.planningWeekStartsOn = "SUNDAY";
  input.restRulesVersion = 3;
  input.policy.validFrom = input.startDate;
  input.policy.validUntil = input.endDate;
  const employee = { ...newEmployee(42), id: "person", registration: "1" };
  const work = Array.from(
    { length: 5 },
    (_, index): EscalaAssignment => ({
      employeeId: employee.id,
      kind: "DUTY",
      date: addDays(input.startDate, index - 5),
    }),
  );
  input.employees = [{ ...employee, planningHistory: work }];
  input.assignments = [];
  return input;
}

describe("opening a month after five confirmed work days in its first week", () => {
  it.each([
    ["11", "2027-01"],
    ["06", "2027-10"],
  ])("preserves the work ceiling in branch %s without changing ordinary Saturdays", (branch, month) => {
    const input = fixture(branch, month);
    input.policy.calendarMode = "MANUAL";
    input.policy.closedDates = input.policy.holidayDates = [];
    const requiredRest = { employeeId: "person", date: `${month}-02`, kind: "OFF", locked: false };
    const next = withRequiredMonthlyBoundaryRest(input);
    expect(next.assignments).toEqual([requiredRest]);
    expect(next.employees).toBe(input.employees);
    expect(next.policy).toBe(input.policy);
    expect(withRequiredMonthlyBoundaryRest(next)).toBe(next);
  });

  it.each([
    "confirmed-day-missing",
    "attendance-contradicts",
    "already-marked",
    "closed",
    "hours-only",
    "different-week",
    "unavailable",
    "overnight-work",
  ] as const)("does not create a new rest with %s", scenario => {
    const input = fixture();
    const person = input.employees[0];
    switch (scenario) {
      case "confirmed-day-missing":
        person.planningHistory?.pop();
        break;
      case "attendance-contradicts":
        person.history = [{ employeeId: person.id, date: "2026-12-31", kind: "OFF" }];
        break;
      case "already-marked":
        input.assignments = [{ employeeId: person.id, date: "2027-01-02", kind: "ABSENCE" }];
        break;
      case "closed":
        input.policy.closedDates = ["2027-01-02"];
        break;
      case "hours-only":
        input.generationMode = "HOURS_ONLY";
        break;
      case "different-week":
        input.planningWeekStartsOn = "MONDAY";
        break;
      case "unavailable":
        person.activeUntil = "2027-01-01";
        break;
      case "overnight-work": {
        input.endDate = "2027-05-31";
        input.startDate = "2027-05-01";
        input.policy.validFrom = input.startDate;
        input.policy.validUntil = input.endDate;
        input.shifts.push({ id: "overnight", name: "Noturno", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
        person.planningHistory = Array.from(
          { length: 5 },
          (_, index): EscalaAssignment => ({
            employeeId: person.id,
            date: addDays(input.startDate, index - 5),
            kind: "WORK",
            shiftId: "overnight",
          }),
        );
        break;
      }
    }
    expect(withRequiredMonthlyBoundaryRest(input)).toBe(input);
  });
});

describe("the same 5×2 week on either side of a monthly boundary", () => {
  function openingWithExcessPublishedRest(branch: string, month: string) {
    const input = fixture(branch, month);
    input.policy.calendarMode = "MANUAL";
    input.policy.holidayDates = [input.startDate];
    input.policy.closedDates = [input.startDate];
    if (month === "2027-01") input.policy.paidHolidayDates = [input.startDate];
    const person = input.employees[0];
    Object.assign(person, { activeFrom: "2020-01-01", name: "Pessoa teste", sector: "Loja", role: "Encarregado", scheduleMode: "UNTIMED", shiftIds: [] });
    for (const [index, day] of (person.planningHistory ?? []).entries()) {
      day.locked = true;
      if (index % 2 === 0) day.kind = "OFF";
    }
    input.assignments = [
      { employeeId: person.id, date: input.startDate, kind: "HOLIDAY" },
      { employeeId: person.id, date: addDays(input.startDate, 1), kind: "DUTY" },
    ];
    const openingIssues = (code: string) => {
      const { issues } = validateEscala(input);
      expect(issues.some(issue => issue.code === "INPUT_INVALID")).toBe(false);
      return issues.filter(issue => issue.code === code && issue.date === input.startDate);
    };
    return { input, person, openingIssues };
  }

  it.each([
    ["06", "2027-01"],
    ["11", "2027-10"],
  ])("preserves published excess rest before a closed holiday in %s (%s)", (branch, month) => {
    const { input, openingIssues } = openingWithExcessPublishedRest(branch, month);
    const before = structuredClone(input);
    expect(openingIssues("FIVE_BY_TWO")).toEqual([]);
    expect(openingIssues("HOLIDAY_WEEK")).toHaveLength(1);
    expect(input).toEqual(before);
    input.assignments[1].kind = "OFF";
    expect(openingIssues("FIVE_BY_TWO")).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("são previstos 3 dias de trabalho e 3 folgas regulares"),
      }),
    ]);
  });

  it("certifies actual marks from a published revision, not lock flags from a draft training peer", () => {
    const { input, person } = openingWithExcessPublishedRest("06", "2027-01");
    const prior = newInput("06", "Filial teste", "2026-12", 42);
    prior.employees = [{ ...person, planningHistory: undefined }];
    prior.assignments = person.planningHistory ?? [];
    const withDraftPeer = publishedPlanningContext(input, [prior]);
    const withPublishedPeer = publishedPlanningContext(input, [prior, structuredClone(prior)], [prior]);
    const issues = (context: typeof input) => validateEscala(context).issues.filter(issue => issue.code === "FIVE_BY_TWO");
    expect(withDraftPeer.employees[0].planningHistory?.every(day => day.locked !== true)).toBe(true);
    expect(issues(withDraftPeer)).toHaveLength(1);
    expect(withPublishedPeer.employees[0].planningHistory?.every(day => day.locked === true)).toBe(true);
    expect(issues(withPublishedPeer)).toEqual([]);
  });

  it.each(["only-manual-history", "unconfirmed-history", "unlocked-planning-history", "conflicting-history", "no-holiday"] as const)(
    "retains normal weekly distribution with %s",
    scenario => {
      const { input, person, openingIssues } = openingWithExcessPublishedRest("06", "2027-01");
      const previous = person.planningHistory ?? [];
      if (scenario !== "no-holiday") person.history = structuredClone(previous);
      if (scenario === "only-manual-history") person.planningHistory = [];
      if (scenario === "unconfirmed-history") person.planningHistory = previous.slice(1);
      if (scenario === "unlocked-planning-history") person.planningHistory = previous.map(day => ({ ...day, locked: false }));
      if (scenario === "conflicting-history") {
        // Keep three OFFs while contradicting the published dates.
        person.history[0].kind = "DUTY";
        person.history[1].kind = "OFF";
      }
      if (scenario === "no-holiday") {
        input.policy.holidayDates = input.policy.closedDates = input.policy.paidHolidayDates = [];
        input.assignments[0].kind = "DUTY";
      }
      expect(openingIssues("FIVE_BY_TWO")).toHaveLength(1);
    },
  );

  it.each([
    { first: "2027-05-30", last: "2027-06-05", outside: ["2027-05-30", "2027-05-31"] },
    { first: "2027-06-27", last: "2027-07-03", outside: ["2027-07-01", "2027-07-02", "2027-07-03"] },
  ])("counts known adjacent days, but does not guess unavailable days ($first to $last)", ({ first, last, outside }) => {
    const input = fixture("11", "2027-06");
    input.policy.calendarMode = "MANUAL";
    input.policy.holidayDates = input.policy.closedDates = [];
    const person = input.employees[0];
    Object.assign(person, { activeFrom: "2020-01-01", name: "Pessoa teste", sector: "Loja", role: "Encarregado" });
    person.scheduleMode = "UNTIMED";
    person.shiftIds = [];
    const days = Array.from(
      { length: 7 },
      (_, index): EscalaAssignment => ({
        employeeId: person.id,
        date: addDays(first, index),
        kind: [outside[0], addDays(first, 3)].includes(addDays(first, index)) ? "OFF" : "DUTY",
      }),
    );
    const adjacent = days.filter(day => outside.includes(day.date));
    input.assignments = days.filter(day => !outside.includes(day.date));
    person.planningHistory = adjacent.filter(day => day.date < input.startDate);
    person.planningFuture = adjacent.filter(day => day.date > input.endDate);
    const issues = () => {
      const validation = validateEscala(input);
      expect(validation.issues.filter(issue => issue.code === "INPUT_INVALID")).toEqual([]);
      return validation.issues.filter(issue => issue.code === "FIVE_BY_TWO");
    };
    expect(issues()).toEqual([]);
    const editable = input.assignments.find(day => day.kind === "DUTY" && day.date !== last);
    expect(editable).toBeDefined();
    if (editable) editable.kind = "OFF"; // The current slice alone is under the ceiling, but both slices have three rests.
    expect(issues()).toEqual([
      expect.objectContaining({ periodStart: first, periodEnd: last, message: expect.stringContaining("4 dias de trabalho e 3 folgas") }),
    ]);
    adjacent[0].kind = "HOLIDAY"; // The now-closed holiday reduces the expected work, not the two ordinary rests.
    expect(issues()).toEqual([]);
    adjacent[0].kind = "ABSENCE";
    expect(issues()).toEqual([]);
    person.planningHistory = person.planningHistory.slice(1);
    person.planningFuture = person.planningFuture.slice(1);
    expect(issues()).toEqual([]);
  });
});

describe("Saturday is the only remaining civil day for the second ordinary rest", () => {
  it.each([
    ["16", "2027-01"],
    ["07", "2027-10"],
  ])("accepts a closed Friday holiday in branch %s, %s", (branch, month) => {
    const input = fixture(branch, month);
    const [person] = input.employees;
    const firstDay = person.planningHistory?.[0];
    if (!firstDay) throw new Error("Missing published fixture");
    firstDay.kind = "OFF";
    input.policy.calendarMode = "MANUAL";
    input.policy.closedDates = input.policy.holidayDates = [input.startDate];
    const holiday = { employeeId: person.id, date: input.startDate, kind: "HOLIDAY" } as const;
    input.assignments = [holiday];
    const date = addDays(input.startDate, 1);
    const rest = { employeeId: person.id, date, kind: "OFF", locked: false };
    expect(requiredMonthlyBoundaryRests(input)).toEqual([rest]);
    const next = withRequiredMonthlyBoundaryRest(input);
    expect(next.assignments).toEqual([holiday, rest]);
    expect(protectedRestFrom(input).saturdayRests.size).toBe(1);
    expect(protectedRestFrom(input).lockedDays.size).toBe(0);
    expect(withRequiredMonthlyBoundaryRest(next)).toBe(next);
    expect(input.assignments).toEqual([holiday]);
  });

  it.each(["open-holiday", "missing-history", "absence", "disagrees", "protected-work", "second-rest-already-used", "editable-friday"] as const)(
    "does not make an exception with %s",
    scenario => {
      const input = fixture("16");
      const [person] = input.employees;
      const history = person.planningHistory;
      if (!history) throw new Error("Missing published fixture");
      history[0].kind = "OFF";
      input.policy.calendarMode = "MANUAL";
      input.policy.closedDates = input.policy.holidayDates = [input.startDate];
      switch (scenario) {
        case "open-holiday":
          input.policy.closedDates = [];
          break;
        case "missing-history":
          history.pop();
          break;
        case "absence":
          history[1].kind = "ABSENCE";
          break;
        case "disagrees":
          person.history = [{ ...history[0], kind: "DUTY" }];
          break;
        case "protected-work":
          input.assignments = [{ employeeId: person.id, date: "2027-01-02", kind: "DUTY", locked: true }];
          break;
        case "second-rest-already-used":
          history[1].kind = "OFF";
          break;
        case "editable-friday":
          input.policy.holidayDates = input.policy.closedDates = [];
          break;
      }
      expect(requiredMonthlyBoundaryRests(input)).toEqual([]);
    },
  );

  it.each([true, false, undefined])("only replaces Saturday work explicitly left editable (lock %s)", locked => {
    const input = fixture("07");
    const [person] = input.employees;
    if (!person.planningHistory) throw new Error("Missing published fixture");
    person.planningHistory[0].kind = "OFF";
    input.policy.calendarMode = "MANUAL";
    input.policy.closedDates = input.policy.holidayDates = [input.startDate];
    const saturday = "2027-01-02";
    input.assignments = [{ employeeId: person.id, date: saturday, kind: "DUTY", locked }];
    const before = structuredClone(input);
    const next = withRequiredMonthlyBoundaryRest(input);
    expect(next.assignments).toEqual(locked === false ? [{ employeeId: person.id, date: saturday, kind: "OFF", locked: false }] : input.assignments);
    expect(input).toEqual(before);
  });

  it("does not infer a Saturday off from five published workdays when the sixth was also worked", () => {
    const input = fixture("07", "2028-07");
    const person = input.employees[0];
    const previousSunday = { employeeId: person.id, date: "2028-06-25", kind: "OFF" as const };
    person.planningHistory?.push(previousSunday);
    person.history = [{ ...previousSunday, kind: "DUTY" }];
    expect(requiredMonthlyBoundaryRests(input)).toEqual([]);
    person.history = [previousSunday];
    expect(requiredMonthlyBoundaryRests(input)).toMatchObject([{ date: "2028-07-01", kind: "OFF" }]);
  });

  it("does not infer a Saturday off as a cure when five previous workdays already exceed a holiday week's target", () => {
    expect(requiredMonthlyBoundaryRests(fixture("11", "2027-01"))).toEqual([]);
  });

  it("treats a closed municipal Sunday in the next month as a holiday, not an ordinary rest", () => {
    const input = fixture("18", "2027-07");
    input.planningWeekStartsOn = "MONDAY";
    input.policy.calendarMode = "MANUAL";
    input.policy.closedDates = input.policy.holidayDates = [];
    const [person] = input.employees;
    person.planningHistory = [];
    person.planningFuture = [{ employeeId: person.id, date: "2027-08-01", kind: "HOLIDAY" }];
    input.assignments = Array.from({ length: 5 }, (_, i) => ({
      employeeId: person.id,
      date: addDays("2027-07-26", i),
      kind: i === 4 ? "OFF" : "DUTY",
      locked: true,
    }));
    expect(requiredMonthlyBoundaryRests(input)).toMatchObject([{ date: "2027-07-31", kind: "OFF" }]);
  });

  it("works at the other edge of a month with a Monday-start week and a published next day", () => {
    const input = fixture("18", "2027-07");
    input.planningWeekStartsOn = "MONDAY";
    input.policy.calendarMode = "MANUAL";
    input.policy.closedDates = input.policy.holidayDates = ["2027-07-30"];
    const [person] = input.employees;
    person.planningHistory = [];
    person.planningFuture = [{ employeeId: person.id, date: "2027-08-01", kind: "OFF" }];
    input.assignments = Array.from({ length: 4 }, (_, i) => ({
      employeeId: person.id,
      date: addDays("2027-07-26", i),
      kind: "DUTY",
      locked: true,
    }));
    expect(requiredMonthlyBoundaryRests(input)).toEqual([{ employeeId: person.id, date: "2027-07-31", kind: "OFF", locked: false }]);
    input.assignments[2].locked = false;
    expect(requiredMonthlyBoundaryRests(input)).toEqual([]);
  });
});
