import { describe, expect, it } from "vitest";
import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { newLegacyInput as newInput } from "./legacy-calendar-test-fixture";
import { fixedBoundaryReservations } from "./boundary";
import { validateEscala } from "../validation/validation";
import { escalaInputSchema } from "../schema";
import { preservePublishedDays, publishedPlanningContext } from "./continuity";
import { preserveManualAbsences } from "../roster/manual-absence";
import { assertEscalaProtectedAssignments } from "../policy/operational-input-policy";
import { manualCatalogShift, materializeManualShiftOverrides } from "../shift-catalog/manual-override";

function fixture() {
  const input = newInput("08", "Filial sintética", "2026-11", 40);
  input.employees = [{ ...newEmployee(40, input.shifts[0].id), id: "e", registration: "001", name: "Pessoa sintética", sector: "Loja", role: "Operador" }];
  return input;
}
describe("published overlap preservation", () => {
  it("keeps a clock referenced only by a dated manual choice before the first monthly calculation", () => {
    const input = fixture();
    const person = input.employees[0];
    person.activeFrom = "2026-01-01";
    person.scheduleMode = "TIMED";
    const selection = {
      catalogCode: 1500,
      shiftId: "plan-inherited",
      markings: ["07:00", "11:00", "12:00", "16:00"] as const,
      effectiveFrom: "2026-11-15",
      effectiveUntil: "2026-11-30",
    };
    person.manualShiftOverrides = [selection];
    input.shifts.push({ ...manualCatalogShift(selection), id: "plan-unreferenced" });
    const prepared = materializeManualShiftOverrides(input);
    const checked = publishedPlanningContext(prepared, []);
    expect(checked.shifts.map(s => s.id)).toContain(selection.shiftId);
    expect(checked.shifts.map(s => s.id)).not.toContain("plan-unreferenced");
    expect(checked.employees[0].manualShiftByDate?.["2026-11-15"]).toBe(selection.shiftId);
    expect(escalaInputSchema.safeParse(checked).success).toBe(true);
  });

  it("does not blame the current proposal for an inconsistent sequence entirely in the future", () => {
    const input = fixture();
    input.employees[0].scheduleMode = "MISSING";
    input.employees[0].shiftIds = [];
    input.shifts = [];
    input.employees[0].planningFuture = [7, 8, 9, 10, 11, 12, 13].map(day => ({
      employeeId: "e",
      date: `2026-12-${String(day).padStart(2, "0")}`,
      kind: "DUTY",
    }));
    expect(validateEscala(input).issues.some(issue => issue.code === "WORK_STREAK")).toBe(false);
  });
  it("detects a current overnight shift occupying a published future rest day", () => {
    const input = fixture();
    input.shifts[0].segments = [
      { start: 1020, end: 1260, kind: "WORK" },
      { start: 1260, end: 1320, kind: "BREAK" },
      { start: 1320, end: 1620, kind: "WORK" },
    ];
    input.assignments = [{ employeeId: "e", date: "2026-12-06", kind: "WORK", shiftId: input.shifts[0].id }];
    input.employees[0].planningFuture = [{ employeeId: "e", date: "2026-12-07", kind: "OFF" }];
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "OFF_OCCUPIED", date: "2026-12-07" }));
  });
  it("does not invent a Monday rest reservation contradicted by a published future workday", () => {
    const input = fixture();
    const person = input.employees[0];
    person.scheduleMode = "MISSING";
    person.shiftIds = [];
    input.shifts = [];
    person.offPattern = "CONSECUTIVE";
    person.offMode = "MIXED";
    person.fixedOffDays = [0];
    input.assignments = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"].map((date, index) => ({
      employeeId: "e",
      date,
      kind: index === 0 || index === 6 ? "OFF" : "DUTY",
    }));
    person.planningFuture = [{ employeeId: "e", date: "2026-12-07", kind: "DUTY" }];
    expect(fixedBoundaryReservations(input)).toEqual([]);
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "CONSECUTIVE_OFF", date: "2026-12-06" }));
  });
  it("protects the first published future rest day when its pair depends on the current Sunday", () => {
    const input = fixture();
    const person = input.employees[0];
    person.scheduleMode = "MISSING";
    person.shiftIds = [];
    input.shifts = [];
    person.offPattern = "CONSECUTIVE";
    input.assignments = [{ employeeId: "e", date: "2026-12-06", kind: "DUTY" }];
    person.planningFuture = [
      { employeeId: "e", date: "2026-12-07", kind: "OFF" },
      { employeeId: "e", date: "2026-12-08", kind: "DUTY" },
    ];
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "CONSECUTIVE_OFF", date: "2026-12-07" }));
  });
  it("does not require the consecutive pair at the next-period edge under the fixed weekend profile", () => {
    const input = fixture();
    const person = input.employees[0];
    person.scheduleMode = "MISSING";
    person.shiftIds = [];
    input.shifts = [];
    person.offPattern = "CONSECUTIVE";
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    input.assignments = [{ employeeId: "e", date: "2026-12-06", kind: "ABSENCE" }];
    person.planningFuture = [
      { employeeId: "e", date: "2026-12-07", kind: "OFF" },
      { employeeId: "e", date: "2026-12-08", kind: "DUTY" },
    ];
    expect(validateEscala(input).issues.filter(issue => issue.code.startsWith("CONSECUTIVE_"))).toEqual([]);
  });
  it("accepts equivalent shared shifts copied by more than one published peer", () => {
    const input = fixture();
    input.shifts = [];
    input.employees[0].shiftIds = [];
    const peer = fixture();
    peer.assignments = [{ employeeId: "e", date: "2026-11-01", kind: "WORK", shiftId: peer.shifts[0].id }];
    const result = preservePublishedDays(input, [peer, structuredClone(peer)]);
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toMatchObject({ kind: "WORK", locked: true });
    expect(result.shifts).toHaveLength(1);
  });
  it("uses following published days as context without moving them into the current month", () => {
    const input = fixture();
    input.employees[0].scheduleMode = "MISSING";
    input.employees[0].shiftIds = [];
    input.shifts = [];
    input.assignments = [1, 2, 3, 4, 5, 6].map(day => ({ employeeId: "e", date: `2026-12-0${day}`, kind: "DUTY" }));
    const peer = fixture();
    peer.assignments = [{ employeeId: "e", date: "2026-12-07", kind: "DUTY" }];
    const result = publishedPlanningContext(input, [peer]);
    expect(result.employees[0].planningFuture).toEqual(peer.assignments);
    expect(result.assignments).toHaveLength(6);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
    expect(validateEscala(result).issues).toContainEqual(expect.objectContaining({ code: "WORK_STREAK", date: "2026-12-07" }));
    expect(validateEscala(result).summaries[0].workDays).toBe(0);
  });
  it("drops client-supplied future context and rejects dates beyond its trusted horizon", () => {
    const input = fixture();
    input.employees[0].planningFuture = [{ employeeId: "e", date: "2027-01-10", kind: "OFF" }];
    expect(escalaInputSchema.safeParse(input).success).toBe(false);
    expect(publishedPlanningContext(input, []).employees[0].planningFuture).toBeUndefined();
  });
  it("locks shared days from earlier and later published plans without mutating either source", () => {
    const input = fixture();
    const previous = fixture();
    previous.employees[0].id = "old";
    previous.assignments = [{ employeeId: "old", date: "2026-11-01", kind: "OFF" }];
    const next = fixture();
    next.employees[0].id = "next";
    next.assignments = [{ employeeId: "next", date: "2026-11-30", kind: "WORK", shiftId: next.shifts[0].id }];
    const result = preservePublishedDays(input, [previous, next]);
    expect(result.assignments).toEqual(
      expect.arrayContaining([
        { employeeId: "e", date: "2026-11-01", kind: "OFF", locked: true },
        { employeeId: "e", date: "2026-11-30", kind: "WORK", shiftId: input.shifts[0].id, locked: true },
      ]),
    );
    expect(input.assignments).toEqual([]);
    expect(previous.assignments[0].locked).toBeUndefined();
  });
  it("keeps a published workday as presence for someone who lost clock control", () => {
    const peer = fixture();
    const input = fixture();
    peer.assignments = [{ employeeId: "e", date: "2026-11-30", kind: "WORK", shiftId: peer.shifts[0].id }];
    input.employees[0].scheduleMode = "UNTIMED";
    input.employees[0].shiftIds = [];
    const result = preservePublishedDays(input, [peer]);
    expect(result.assignments).toEqual([{ employeeId: "e", date: "2026-11-30", kind: "DUTY", locked: true }]);
    expect(result.employees[0].shiftIds).toEqual([]);
    input.employees[0].scheduleMode = "MISSING";
    expect(() => preservePublishedDays(input, [peer])).toThrow("sem jornada definida");
  });

  it("preserves the stored manual absence when a published day already has that absence", () => {
    const input = fixture(),
      peer = fixture();
    const date = "2026-11-05";
    peer.employees[0].id = "peer";
    peer.assignments = [{ employeeId: "peer", date, kind: "ABSENCE", locked: true }];
    input.assignments = [{ employeeId: "e", date, kind: "ABSENCE", absenceSource: "MANUAL" }];
    const contextual = preservePublishedDays(input, [peer]);
    expect(contextual.assignments).toEqual(input.assignments);
    expect(() => preserveManualAbsences(input, contextual)).not.toThrow();
    expect(() => assertEscalaProtectedAssignments(input, contextual, true)).not.toThrow();
    peer.assignments[0] = { employeeId: "peer", date, kind: "OFF", locked: true };
    expect(() => preservePublishedDays(input, [peer])).toThrow(/diverge/);
  });
  it("matches only the active employment record for each published registration and date", () => {
    const input = fixture();
    const peer = fixture();
    const person = peer.employees[0];
    peer.employees = [
      { ...person, id: "old", activeUntil: "2026-11-15" },
      { ...person, id: "new", activeFrom: "2026-11-16" },
      { ...person, id: "unrelated", registration: "002" },
    ];
    peer.assignments = [
      { employeeId: "old", date: "2026-11-15", kind: "OFF" },
      { employeeId: "old", date: "2026-11-16", kind: "ABSENCE" },
      { employeeId: "new", date: "2026-11-16", kind: "WORK", shiftId: peer.shifts[0].id },
      { employeeId: "unrelated", date: "2026-11-16", kind: "OFF" },
    ];
    expect(preservePublishedDays(input, [peer]).assignments).toEqual([
      { employeeId: "e", date: "2026-11-15", kind: "OFF", locked: true },
      { employeeId: "e", date: "2026-11-16", kind: "WORK", shiftId: input.shifts[0].id, locked: true },
    ]);
  });
  it("indexes a published Sunday reservation as context or a shared Monday commitment", () => {
    const input = fixture();
    const peer = fixture();
    peer.employees[0].offPattern = "CONSECUTIVE";
    peer.employees[0].offMode = "MIXED";
    peer.employees[0].fixedOffDays = [0];
    peer.assignments = [{ employeeId: "e", date: peer.endDate, kind: "OFF" }];
    const monday = { employeeId: "e", date: "2026-12-07", kind: "OFF" };
    expect(publishedPlanningContext(input, [peer]).employees[0].planningFuture).toEqual([monday]);
    input.startDate = "2026-12-07";
    input.endDate = "2026-12-13";
    expect(preservePublishedDays(input, [peer]).assignments).toEqual([{ ...monday, locked: true }]);
  });
  it("refuses conflicting manual choices and conflicting published references instead of overwriting", () => {
    const input = fixture();
    const peer = fixture();
    input.assignments = [{ employeeId: "e", date: "2026-11-01", kind: "WORK", shiftId: input.shifts[0].id }];
    peer.assignments = [{ employeeId: "e", date: "2026-11-01", kind: "OFF" }];
    expect(() => preservePublishedDays(input, [peer])).toThrow(/diverge/);
    const other = fixture();
    other.assignments = input.assignments;
    input.assignments = [];
    expect(() => preservePublishedDays(input, [peer, other])).toThrow(/divergem/);
  });
});
