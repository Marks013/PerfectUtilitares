import { describe, expect, it } from "vitest";
import type { RestOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { checkTypedClock, clockStartDate, missingClockPeople } from "./missing-clock-model";

describe("typed clock for a person without a compatible clock", () => {
  it("accepts four marks that add up to the required daily length", () => {
    expect(checkTypedClock(["08:00", "12:00", "13:00", "17:24"], [504])).toEqual({ ok: true, markings: ["08:00", "12:00", "13:00", "17:24"] });
  });

  it("accepts a continuous journey with the last two marks blank", () => {
    expect(checkTypedClock(["08:00", "12:00", "", ""], [240])).toEqual({ ok: true, markings: ["08:00", "12:00", "00:00", "00:00"] });
  });

  it.each([
    [["", "12:00", "13:00", "17:24"], /entrada/],
    [["08:00", "12:00", "13:00", ""], /juntos/],
    [["08:00", "25:00", "13:00", "17:24"], /HH:MM/],
    [["08:00", "12:00", "11:00", "17:24"], /ordem crescente/],
    [["08:00", "12:00", "13:00", "17:00"], /08:00 por dia.*08:24/],
  ])("explains why %j is refused", (marks, message) => {
    const result = checkTypedClock(marks, [504]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(message);
  });

  it("refuses a meal break shorter than the rule", () => {
    const result = checkTypedClock(["08:00", "12:00", "12:05", "16:29"], [504]);
    expect(result.ok).toBe(false);
  });

  it("lists the people from the error against the draft that is open, once each", () => {
    const input = newInput("07", "Filial 07", "2026-12", 42);
    const ana = { ...newEmployee(42, input.shifts[0].id), id: "ana", registration: "10", name: "Ana" };
    const bia = { ...newEmployee(42, input.shifts[0].id), id: "bia", registration: "20", name: "Bia" };
    const clock: RestOnlyClockContext = {
      employeeId: "ana",
      registration: "10",
      requiredMinutes: [504],
      availableMinutes: [480],
      fixedWeekend: false,
      others: [
        { registration: "20", requiredMinutes: [504], availableMinutes: [] },
        { employeeId: "ana", registration: "10", requiredMinutes: [504], availableMinutes: [] },
        { registration: "99", requiredMinutes: [504], availableMinutes: [] },
      ],
    };
    expect(missingClockPeople(clock, { employees: [ana, bia] }).map(person => [person.employeeId, person.name, person.availableMinutes])).toEqual([
      ["ana", "Ana", [480]],
      ["bia", "Bia", []],
    ]);
  });

  it("starts on the first working day of the person, skipping a closed holiday", () => {
    const input = newInput("07", "Filial 07", "2026-12", 42);
    const person = { ...newEmployee(42, input.shifts[0].id), id: "ana", activeFrom: "2026-12-01", activeUntil: undefined };
    input.policy.closedDates.push("2026-12-01");
    const first = clockStartDate(input, person);
    expect(first).toBeDefined();
    expect(first).not.toBe("2026-12-01");
  });
});
