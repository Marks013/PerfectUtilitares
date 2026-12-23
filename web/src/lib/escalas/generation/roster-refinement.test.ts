import { describe, expect, it, vi } from "vitest";
import { refineRoster } from "./roster-refinement";
import { compareRosterCoverage } from "./roster-quality";
import { validateEscala, validateEscalaProposal } from "../validation/validation";
import type { EscalaInput } from "../types";

function fixture(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "08",
    branchName: "Teste",
    startDate: "2026-11-02",
    endDate: "2026-11-08",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Conferência de teste",
      validFrom: "2026-01-01",
      validUntil: "2026-12-31",
      reviewed: true,
      reviewedBy: "Responsável de teste",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: true,
      nightWorkReviewed: false,
    },
    employees: ["p1", "p2"].map(id => ({
      id,
      name: id,
      registration: id,
      sector: "Loja",
      role: "Repositor",
      weeklyHours: 42,
      shiftIds: ["day"],
      activeFrom: "2020-01-01",
      offMode: "VARIABLE",
      fixedOffDays: [],
      offPattern: "ANY",
      maxConsecutiveSundays: 1,
      sundayRestRule: "PROTECTIVE",
      preferredOffDays: [],
      historyKnown: false,
      history: [],
    })),
    shifts: [
      {
        id: "day",
        name: "Referência",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
    ],
    assignments: ["p1", "p2"].flatMap(employeeId =>
      Array.from({ length: 7 }, (_, index) => {
        const work = employeeId === "p1" ? [0, 2, 3, 4, 5].includes(index) : index < 5;
        return {
          employeeId,
          date: `2026-11-${String(index + 2).padStart(2, "0")}`,
          kind: work ? ("WORK" as const) : ("OFF" as const),
          ...(work ? { shiftId: "day" } : {}),
          locked: employeeId === "p2" || ![1, 2].includes(index),
        };
      }),
    ),
    demands: ["2026-11-03", "2026-11-04"].flatMap((date, index) => [
      { id: `${date}a`, date, sector: "Loja", start: 480, end: 720, minimum: index ? 1 : 2, estimated: true },
      { id: `${date}b`, date, sector: "Loja", start: 780, end: 1044, minimum: index ? 1 : 2, estimated: true },
    ]),
  };
}

function twoWeekSundayFixture(): EscalaInput {
  const input = fixture();
  input.endDate = "2026-11-15";
  const rests = new Set([3, 6, 11, 15]);
  const editable = new Set([6, 8, 13, 15]);
  input.assignments = input.employees.flatMap(person =>
    Array.from({ length: 14 }, (_, offset) => {
      const day = offset + 2;
      return {
        employeeId: person.id,
        date: `2026-11-${String(day).padStart(2, "0")}`,
        kind: rests.has(day) ? ("OFF" as const) : ("WORK" as const),
        ...(rests.has(day) ? {} : { shiftId: "day" }),
        locked: person.id !== "p1" || !editable.has(day),
      };
    }),
  );
  input.demands = [8, 13, 15].flatMap(day =>
    [
      [480, 720],
      [780, 1044],
    ].map(([start, end]) => ({
      id: `${day}-${start}`,
      date: `2026-11-${day === 8 ? "08" : day}`,
      sector: "Loja",
      start,
      end,
      minimum: 1,
      estimated: true,
      // A broad surplus on the busy donor Sunday does not imply this role is replaceable.
      ...(day === 8 && start === 480 ? { role: "Repositor" } : {}),
    })),
  );
  return input;
}

describe("bounded roster refinement against fixed staffing references", () => {
  it("moves one Sunday and compensates both weeks when a same-week exchange violates rotation", () => {
    const input = twoWeekSundayFixture(),
      original = structuredClone(input);
    expect(validateEscala(input).valid).toBe(true);
    const onlyThisWeek = {
      ...input,
      assignments: input.assignments.map(day => {
        if (day.employeeId !== "p1") return day;
        if (day.date === "2026-11-13") return { ...day, kind: "OFF" as const, shiftId: undefined };
        if (day.date === "2026-11-15") return { ...day, kind: "WORK" as const, shiftId: "day" };
        return day;
      }),
    };
    expect(validateEscala(onlyThisWeek).issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "SUNDAY_ROTATION" })]));

    const result = refineRoster(input);
    expect(result.assignments.filter((day, index) => day !== input.assignments[index]).map(day => [day.employeeId, day.date, day.kind, day.shiftId])).toEqual([
      ["p1", "2026-11-06", "WORK", "day"],
      ["p1", "2026-11-08", "OFF", undefined],
      ["p1", "2026-11-13", "OFF", undefined],
      ["p1", "2026-11-15", "WORK", "day"],
    ]);
    expect(validateEscala(result).valid).toBe(true);
    expect(compareRosterCoverage(input, result, input)).toMatchObject({ comparable: true, regressed: false, improved: true });
    expect(result.demands).toBe(input.demands);
    expect(input).toEqual(original);
  });

  it.each(["sunday-donor", "weekday-donor", "locked-compensation"] as const)("refuses a four-day repair when the %s cannot move", reason => {
    const input = twoWeekSundayFixture();
    if (reason === "sunday-donor") input.employees[1].role = "Outro cargo";
    if (reason === "weekday-donor") input.demands = input.demands.map(demand => (demand.id === "13-480" ? { ...demand, minimum: 2 } : demand));
    if (reason === "locked-compensation")
      input.assignments = input.assignments.map(day => (day.employeeId === "p1" && day.date === "2026-11-06" ? { ...day, locked: true } : day));
    expect(validateEscala(input).valid).toBe(true);
    expect(refineRoster(input)).toBe(input);
  });

  it("discards a Sunday transfer if the monotonic budget expires during search", () => {
    const input = twoWeekSundayFixture(),
      original = structuredClone(input);
    let ticks = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (ticks++ < 12 ? 0 : 1500));
    try {
      expect(refineRoster(input)).toBe(input);
    } finally {
      clock.mockRestore();
    }
    expect(ticks).toBeGreaterThanOrEqual(12);
    expect(input).toEqual(original);
  });

  it.each(["MONDAY", "SUNDAY"] as const)("recovers an unstaffed open Sunday within its %s week", weekStart => {
    const input = fixture();
    input.planningWeekStartsOn = weekStart;
    input.startDate = weekStart === "SUNDAY" ? "2026-11-01" : "2026-11-02";
    input.endDate = weekStart === "SUNDAY" ? "2026-11-07" : "2026-11-08";
    const target = weekStart === "SUNDAY" ? "2026-11-01" : "2026-11-08";
    const donor = "2026-11-03";
    const dates = [target, "2026-11-02", donor, "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"].sort();
    input.assignments = input.employees.flatMap(person =>
      dates.map(date => {
        const works = date !== target && date !== (person.id === "p1" ? "2026-11-05" : "2026-11-07");
        return {
          employeeId: person.id,
          date,
          kind: works ? ("WORK" as const) : ("OFF" as const),
          ...(works ? { shiftId: "day" } : {}),
          locked: person.id !== "p1" || (date !== target && date !== donor),
        };
      }),
    );
    input.demands = [target, donor].map(date => ({ id: date, date, sector: "Loja", role: "Repositor", start: 480, end: 720, minimum: 1, estimated: true }));
    const original = structuredClone(input);
    expect(validateEscala(input).valid).toBe(true);

    const refined = refineRoster(input);
    expect(refined.assignments.find(day => day.employeeId === "p1" && day.date === target)).toMatchObject({ kind: "WORK", shiftId: "day" });
    expect(refined.assignments.find(day => day.employeeId === "p1" && day.date === donor)).toMatchObject({ kind: "OFF" });
    expect(refined.demands).toBe(input.demands);
    expect(validateEscala(refined).valid).toBe(true);
    expect(compareRosterCoverage(input, refined)).toMatchObject({ comparable: true, regressed: false, improved: true });
    expect(input).toEqual(original);

    const withoutSurplus = { ...input, demands: input.demands.map(demand => (demand.date === donor ? { ...demand, minimum: 2 } : demand)) };
    expect(refineRoster(withoutSurplus)).toBe(withoutSurplus);

    const locked = { ...input, assignments: input.assignments.map(day => (day.date === target ? { ...day, locked: true } : day)) };
    expect(refineRoster(locked)).toBe(locked);

    const closed = { ...input, policy: { ...input.policy, closedDates: [target] } };
    expect(refineRoster(closed)).toBe(closed);
  });

  it.each([false, true])("repairs a repeated weekday pair without discarding a saved roster (Sunday transfer: %s)", includeSunday => {
    const input = fixture();
    input.endDate = "2026-11-15";
    input.restRulesVersion = 3;
    const firstWeek = input.assignments.map(day => {
      if (day.employeeId === "p1") return { ...day, locked: false };
      if (day.date === "2026-11-06") return { ...day, kind: "OFF" as const, shiftId: undefined };
      return day.date === "2026-11-07" ? { ...day, kind: "WORK" as const, shiftId: "day" } : day;
    });
    input.assignments = [
      ...firstWeek,
      ...firstWeek.map(day => ({
        ...day,
        date: `2026-11-${String(Number(day.date.slice(-2)) + 7).padStart(2, "0")}`,
      })),
    ];
    if (includeSunday) {
      const sunday = twoWeekSundayFixture();
      input.employees.push(
        ...sunday.employees.map(person => ({ ...person, id: `sunday-${person.id}`, registration: `sunday-${person.registration}`, sector: "Padaria" })),
      );
      input.assignments.push(...sunday.assignments.map(day => ({ ...day, employeeId: `sunday-${day.employeeId}` })));
      input.demands.push(...sunday.demands.map(demand => ({ ...demand, sector: "Padaria" })));
    }
    expect(
      validateEscalaProposal(input)
        .issues.filter(issue => issue.severity === "ERROR")
        .map(issue => issue.code),
    ).toEqual(["VARIABLE_REST_PATTERN_FIXED"]);

    const refined = refineRoster(input);
    expect(validateEscala(refined).valid).toBe(true);
    expect(compareRosterCoverage(input, refined)).toMatchObject({ comparable: true, regressed: false });
    expect(refined.assignments.filter((day, index) => day !== input.assignments[index])).toHaveLength(includeSunday ? 6 : 2);
    if (includeSunday) {
      expect(refined.assignments.find(day => day.employeeId === "sunday-p1" && day.date === "2026-11-15")).toMatchObject({ kind: "WORK", shiftId: "day" });
    }
    expect(refined.assignments.filter(day => day.employeeId === "p2")).toEqual(input.assignments.filter(day => day.employeeId === "p2"));
    expect(refined.demands).toBe(input.demands);
  });

  it("does not remove both shared sector leaders through independent exchanges in the same batch", () => {
    const input = fixture(),
      other = fixture();
    other.employees.forEach(person => {
      person.id += "-bakery";
      person.registration += "-bakery";
      person.sector = "Padaria";
    });
    other.assignments.forEach(record => {
      record.employeeId += "-bakery";
    });
    other.demands.forEach(demand => {
      demand.id += "-bakery";
      demand.sector = "Padaria";
    });
    input.employees.push(...other.employees);
    input.assignments.push(...other.assignments);
    input.demands.push(...other.demands);
    for (const id of ["p1", "p1-bakery"]) {
      const person = input.employees.find(person => person.id === id);
      if (!person) throw new Error("Missing fixture leader");
      person.leadership = { role: "SECTOR", source: "MANUAL", sectors: ["Loja"] };
    }
    input.movementPriorities = [{ startDate: "2026-11-04", endDate: "2026-11-04", sector: "Loja", level: "HIGH" }];
    const result = refineRoster(input);
    expect(validateEscala(result).valid).toBe(true);
    expect(
      result.assignments.filter(record => ["p1", "p1-bakery"].includes(record.employeeId) && record.date === "2026-11-04" && record.kind === "WORK"),
    ).toHaveLength(1);
  });
  it("keeps a timed sector leader on a declared peak even when another role already meets the hourly floor", () => {
    const input = fixture();
    input.employees[0].role = "Encarregado";
    expect(refineRoster(input)).not.toBe(input);
    input.movementPriorities = [{ startDate: "2026-11-04", endDate: "2026-11-04", sector: "Loja", level: "HIGH" }];
    expect(refineRoster(input)).toBe(input);
  });
  it("keeps the original when the monotonic preparation budget expires", () => {
    const input = fixture(),
      original = structuredClone(input);
    expect(refineRoster(input, 0)).toBe(input);
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(2000);
    try {
      expect(refineRoster(input)).toBe(input);
    } finally {
      clock.mockRestore();
    }
    expect(input).toEqual(original);
  });
  it("does not move a deficit into any other day for a larger monthly gain, even without movement data", () => {
    const input = fixture();
    input.demands = input.demands.filter(demand => demand.date !== "2026-11-04" || demand.start === 480);
    input.demands
      .filter(demand => demand.date === "2026-11-04")
      .forEach(demand => {
        demand.minimum = 2;
      });
    expect(refineRoster(input)).toBe(input);
    input.movementPriorities = [{ startDate: "2026-11-04", endDate: "2026-11-04", sector: "Loja", level: "HIGH" }];
    expect(refineRoster(input)).toBe(input);
  });
  it("exchanges one unlocked weekday pair, keeps the exact clock and demand, and passes the independent verifier", () => {
    const input = fixture(),
      before = structuredClone(input);
    expect(validateEscala(input).valid).toBe(true);
    const refined = refineRoster(input);
    expect(refined).not.toBe(input);
    expect(refined.assignments.filter((assignment, index) => assignment !== input.assignments[index])).toHaveLength(2);
    expect(refined.assignments.find(a => a.employeeId === "p1" && a.date === "2026-11-03")).toMatchObject({ kind: "WORK", shiftId: "day", locked: false });
    expect(refined.assignments.find(a => a.employeeId === "p1" && a.date === "2026-11-04")).toMatchObject({ kind: "OFF", locked: false });
    expect(refined.demands).toBe(input.demands);
    expect(refined.employees).toBe(input.employees);
    expect(refined.shifts).toBe(input.shifts);
    expect(validateEscala(refined).valid).toBe(true);
    expect(refineRoster(input)).toEqual(refined);
    expect(input).toEqual(before);
  });
  it.each(["locked-work", "locked-off", "absence", "fixed-day", "fixed-mode", "closed-day"])("preserves explicit restrictions: %s", restriction => {
    const input = fixture(),
      person = input.employees[0];
    const off = input.assignments.find(a => a.employeeId === "p1" && a.date === "2026-11-03");
    const work = input.assignments.find(a => a.employeeId === "p1" && a.date === "2026-11-04");
    if (!off || !work) throw new Error("Fixture pair missing");
    if (restriction === "locked-work") work.locked = true;
    if (restriction === "locked-off") off.locked = true;
    if (restriction === "absence") off.kind = "ABSENCE";
    if (restriction === "fixed-day") {
      person.offMode = "MIXED";
      person.fixedOffDays = [1];
    }
    if (restriction === "fixed-mode") {
      person.offMode = "FIXED";
      person.fixedOffDays = [1, 6];
    }
    if (restriction === "closed-day") {
      input.policy.closedDates = [off.date];
      input.assignments = input.assignments.map(a => (a.date === off.date ? { employeeId: a.employeeId, date: a.date, kind: "OFF", locked: true } : a));
    }
    expect(refineRoster(input)).toBe(input);
  });
  it("does not create an empty sector day even when that day's estimate is zero", () => {
    const input = fixture();
    input.employees = input.employees.slice(0, 1);
    input.assignments = input.assignments.filter(a => a.employeeId === "p1");
    input.demands
      .filter(d => d.date === "2026-11-04")
      .forEach(d => {
        d.minimum = 0;
      });
    expect(validateEscala(input).valid).toBe(true);
    expect(refineRoster(input)).toBe(input);
  });
  it("rejects a cheaper pair when it would break the consecutive-work limit across known prior days", () => {
    const input = fixture();
    input.employees[0].history = ["2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"].map(date => ({
      employeeId: "p1",
      date,
      kind: "WORK",
      shiftId: "day",
    }));
    expect(validateEscala(input).valid).toBe(true);
    expect(refineRoster(input)).toBe(input);
  });
  it("never shifts a shortage into another role merely to improve a sector-wide count", () => {
    const input = fixture();
    input.employees[1].role = "Gerente";
    input.demands
      .filter(d => d.date === "2026-11-04")
      .forEach(d => {
        d.role = "Repositor";
      });
    expect(validateEscala(input).valid).toBe(true);
    expect(refineRoster(input)).toBe(input);
  });
  it("does not create a consecutive rest pair merely to recover an unstaffed Sunday", () => {
    const input = fixture();
    input.assignments
      .filter(a => a.employeeId === "p1" && a.date === "2026-11-08")
      .forEach(a => {
        a.locked = false;
      });
    input.demands.push({ id: "sun", date: "2026-11-08", sector: "Loja", start: 480, end: 1044, minimum: 4, estimated: true });
    const refined = refineRoster(input);
    expect(refined.assignments.filter(a => a.date === "2026-11-08")).toEqual(input.assignments.filter(a => a.date === "2026-11-08"));
    expect(validateEscala(refined).valid).toBe(true);
  });
  it("returns unbuilt, invalid and already unhelpful rosters unchanged", () => {
    const empty = fixture();
    empty.assignments = [];
    expect(refineRoster(empty)).toBe(empty);
    const invalid = fixture();
    invalid.employees[0].weeklyHours = 40;
    expect(validateEscala(invalid).valid).toBe(false);
    expect(refineRoster(invalid)).toBe(invalid);
    const noDemand = fixture();
    noDemand.demands = [];
    expect(refineRoster(noDemand)).toBe(noDemand);
  });
  it("repairs independent sectors in one bounded pass, without mutating their references or Sundays", () => {
    const input = fixture(),
      second = fixture();
    second.employees.forEach(person => {
      person.id += "-bakery";
      person.registration += "-bakery";
      person.sector = "Padaria";
    });
    second.assignments.forEach(record => {
      record.employeeId += "-bakery";
    });
    second.demands.forEach(demand => {
      demand.id += "-bakery";
      demand.sector = "Padaria";
    });
    input.employees.push(...second.employees);
    input.assignments.push(...second.assignments);
    input.demands.push(...second.demands);
    const original = structuredClone(input);
    const refined = refineRoster(input);
    expect(validateEscala(refined).valid).toBe(true);
    for (const employeeId of ["p1", "p1-bakery"]) {
      expect(refined.assignments.find(record => record.employeeId === employeeId && record.date === "2026-11-03")).toMatchObject({
        kind: "WORK",
        shiftId: "day",
      });
      expect(refined.assignments.find(record => record.employeeId === employeeId && record.date === "2026-11-04")).toMatchObject({ kind: "OFF" });
    }
    expect(refined.assignments.filter(record => record.date === "2026-11-08")).toEqual(original.assignments.filter(record => record.date === "2026-11-08"));
    expect(input).toEqual(original);
  });
});
