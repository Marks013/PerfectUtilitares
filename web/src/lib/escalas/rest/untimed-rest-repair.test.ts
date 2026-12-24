import { describe, expect, it } from "vitest";
import { newEmployee } from "../../../components/escalas/workspace/workspace-model";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { repairUntimedRests } from "./untimed-rest-repair";
import { refineRoster } from "../generation/roster-refinement";
import { regularRestQuality } from "./rest-spacing";
import { validateEscala } from "../validation/validation";

function fixture(mode: "MISSING" | "UNTIMED", boundaryLength: 3 | 4 = 4) {
  const input = newInput("06", "Teste", "2026-11", 42);
  input.startDate = "2026-11-02";
  input.endDate = "2026-11-08";
  delete input.visibleMonth;
  input.restRulesVersion = 1;
  input.simulation = true;
  const person = {
    ...newEmployee(42),
    id: "presence",
    registration: "1",
    name: "Pessoa",
    sector: "Loja",
    role: "Encarregado",
    scheduleMode: mode,
    shiftIds: [],
    activeFrom: "2020-01-01",
  };
  const priorRests = ["2026-10-30", "2026-10-31", "2026-11-01"].slice(4 - boundaryLength);
  person.history = priorRests.map(date => ({ employeeId: person.id, date, kind: "OFF" }));
  input.employees = [person];
  input.assignments = Array.from({ length: 7 }, (_, index) => ({
    employeeId: person.id,
    date: `2026-11-0${index + 2}`,
    kind: [0, 6].includes(index) ? ("OFF" as const) : ("DUTY" as const),
  }));
  return input;
}

describe("presence-only safe rest repair", () => {
  it.each(["MISSING", "UNTIMED"] as const)("repairs %s without shifts, changing neither Sunday nor hourly coverage", mode => {
    const input = fixture(mode),
      original = structuredClone(input);
    const validation = validateEscala(input);
    expect(validation.valid).toBe(false);
    expect(validation.issues).toContainEqual(expect.objectContaining({ code: "CONSECUTIVE_REST_LIMIT", severity: "ERROR" }));
    const result = repairUntimedRests(input, validation, performance.now() + 1000);
    expect(result).not.toBe(input);
    expect(validateEscala(result).valid).toBe(true);
    expect(regularRestQuality(result, result.employees[0]).longWindows).toEqual([]);
    expect(result.assignments.filter(record => record.kind === "DUTY")).toHaveLength(5);
    expect(result.assignments.every(record => record.kind !== "WORK" && !record.shiftId)).toBe(true);
    expect(result.assignments.slice(0, 2).map(record => record.kind)).toEqual(["DUTY", "OFF"]);
    expect(result.assignments.find(record => record.date === "2026-11-08")).toEqual(input.assignments.at(-1));
    expect(result.demands).toBe(input.demands);
    expect(input).toEqual(original);
  });
  it("integrates the presence repair even without hourly demand", () => {
    const input = fixture("UNTIMED");
    expect(validateEscala(input).valid).toBe(false);
    const result = refineRoster(input);
    expect(result).not.toBe(input);
    expect(validateEscala(result).valid).toBe(true);
  });
  it("keeps an exact three-rest warning across the week boundary without a repair", () => {
    const input = fixture("UNTIMED", 3);
    const validation = validateEscala(input);
    expect(validation.valid).toBe(true);
    expect(validation.issues).toContainEqual(
      expect.objectContaining({ code: "CONSECUTIVE_REST_WEEK_BOUNDARY", severity: "WARNING", date: "2026-10-31", periodEnd: "2026-11-02" }),
    );
    expect(repairUntimedRests(input, validation, performance.now() + 1000)).toBe(input);
  });
  it("does not leave a declared peak without its only responsible leader during a local repair", () => {
    const input = fixture("UNTIMED");
    input.movementPriorities = input.assignments
      .filter(record => record.kind === "DUTY")
      .map(record => ({ startDate: record.date, endDate: record.date, sector: "Loja", level: "HIGH" }));
    expect(repairUntimedRests(input, validateEscala(input), performance.now() + 1000)).toBe(input);
    input.movementPriorities = [];
    expect(repairUntimedRests(input, validateEscala(input), performance.now() + 1000)).not.toBe(input);
  });
  it("preserves an imposed boundary and an expired search", () => {
    const input = fixture("UNTIMED");
    input.assignments[0].locked = true;
    expect(repairUntimedRests(input, validateEscala(input), performance.now() + 1000)).toBe(input);
    const editable = fixture("UNTIMED");
    expect(repairUntimedRests(editable, validateEscala(editable), performance.now() - 1)).toBe(editable);
  });
});
