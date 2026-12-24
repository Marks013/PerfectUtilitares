import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import type { EscalaPermissionContext } from "../access/permissions";
import type { EscalaClockOrigin } from "../access/access-contracts";
import { operationalDates } from "../dates";
import { prepareGeneration } from "../generation/generation";
import { manualShiftAt, withManualShiftOverride } from "../shift-catalog/manual-override";
import { escalaInputSchema } from "../schema";
import type { EscalaInput, EscalaShift } from "../types";
import { inheritMonthlyDraft } from "./monthly-creation.server";

const catalog = vi.hoisted(() => vi.fn());
vi.mock("../shift-catalog/catalog", () => ({ getActiveTurnoCatalogEntry: catalog, lockGlobalTurnoCatalog: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const actor = { tenantId: "company-one", userId: "u1", admin: true };
const context: EscalaPermissionContext = {
  tenantId: "company-one",
  mode: "SCOPED",
  principal: { kind: "account", id: "u1", tenantId: "company-one", status: "ACTIVE", role: "ADMIN", branchGrants: [] },
};

const clock = (id: string, start: number, lunch: number, back: number, end: number): EscalaShift => ({
  id,
  name: id,
  segments: [
    { start, end: lunch, kind: "WORK" },
    { start: lunch, end: back, kind: "BREAK" },
    { start: back, end, kind: "WORK" },
  ],
});
// 07:36-11:30/13:30-18:00 and 07:36-11:30/13:30-17:36: 8h24 and 8h.
const long = clock("base", 456, 690, 810, 1080),
  short = clock("base", 456, 690, 810, 1056);
const later = clock("later", 516, 750, 870, 1140);

function month(value: string, base: EscalaShift, people = ["0010"]): EscalaInput {
  const input = newInput("07", "Sintética", value, 42);
  input.policy.compensationAuthorized = true;
  input.shifts = [base];
  input.employees = people.map((registration, index) => ({
    ...newEmployee(42, base.id),
    id: `e${index}`,
    registration,
    name: `Pessoa ${index}`,
    role: "Operador",
    sector: "Caixa",
    scheduleMode: "TIMED" as const,
    activeFrom: "2020-01-01",
    originalShiftIds: [base.id],
    fixedImportedShiftId: base.id,
  }));
  input.assignments = [];
  return input;
}

function december(worked: EscalaShift, base = long) {
  const input = month("2026-12", base);
  input.shifts.push(worked);
  input.assignments = operationalDates(input)
    .slice(0, 10)
    .map(date => ({ employeeId: "e0", date, kind: "WORK" as const, shiftId: worked.id, locked: false }));
  return input;
}

async function inherit(target: EscalaInput, source: EscalaInput, clockOrigin: EscalaClockOrigin) {
  const published = { input: source, approvedPolicyVersionId: null, workspaceId: "previous", revision: 1 };
  return db.transaction(tx =>
    inheritMonthlyDraft(
      tx,
      actor,
      target,
      { configuration: published, clockSource: published, clockSourcePublished: true, patternSource: { ...published, status: "PUBLISHED" } },
      undefined,
      context,
      true,
      clockOrigin,
    ),
  );
}

const chosen = (input: EscalaInput, id = "e0") => {
  const person = input.employees.find(item => item.id === id);
  return person && input.shifts.find(shift => shift.id === manualShiftAt(person, "2027-01-04"))?.segments;
};

describe("clock origin of a new planning", () => {
  it("keeps the Base clock by default, even with a continuing manual swap", async () => {
    const source = december(later);
    source.employees[0] = withManualShiftOverride(source.employees[0], {
      catalogCode: 1600,
      shiftId: later.id,
      markings: ["08:36", "12:30", "14:30", "19:00"],
      effectiveFrom: "2026-12-01",
      effectiveUntil: "2026-12-31",
      continues: true,
    });
    catalog.mockResolvedValue({ code: 1600, markings: ["08:36", "12:30", "14:30", "19:00"] });
    const result = await inherit(month("2027-01", long), source, "BASE");
    expect(result.input.employees[0].manualShiftOverrides ?? []).toEqual([]);
    expect(result.monthlyInheritance?.clocks ?? 0).toBe(0);
  });

  it("keeps the previous swap by default when the Base clock does not complete the week", async () => {
    const source = december(later, short);
    source.employees[0] = withManualShiftOverride(source.employees[0], {
      catalogCode: 1600,
      shiftId: later.id,
      markings: ["08:36", "12:30", "14:30", "19:00"],
      effectiveFrom: "2026-12-01",
      effectiveUntil: "2026-12-31",
      continues: true,
    });
    catalog.mockResolvedValue({ code: 1600, markings: ["08:36", "12:30", "14:30", "19:00"] });
    const result = await inherit(month("2027-01", short), source, "BASE");
    expect(chosen(result.input)).toEqual(later.segments);
  });

  it("repeats the previous clock when asked and keeps the Base for people who were not there", async () => {
    const source = december(later);
    const target = month("2027-01", long, ["0010", "0020"]);
    const result = await inherit(target, source, "PREVIOUS");
    expect(chosen(result.input)).toEqual(later.segments);
    expect(result.input.employees[1]).toEqual(target.employees[1]);
    expect(result.monthlyInheritance?.clocks).toBe(1);
    expect(escalaInputSchema.safeParse(result.input).success).toBe(true);
    const prepared = prepareGeneration({ ...result.input, generationMode: "REST_ONLY" });
    expect(chosen(prepared.input)).toEqual(later.segments);
  });

  it("repeats a manual swap limited to the previous month", async () => {
    const source = december(long);
    source.shifts.push(later);
    source.employees[0] = withManualShiftOverride(source.employees[0], {
      catalogCode: 1600,
      shiftId: later.id,
      markings: ["08:36", "12:30", "14:30", "19:00"],
      effectiveFrom: "2026-12-28",
      effectiveUntil: "2026-12-31",
    });
    catalog.mockResolvedValue({ code: 1600, markings: ["08:36", "12:30", "14:30", "19:00"] });
    const result = await inherit(month("2027-01", long), source, "PREVIOUS");
    expect(chosen(result.input)).toEqual(later.segments);
  });

  it("lists for review a previous clock that no longer completes the week", async () => {
    const result = await inherit(month("2027-01", long), december({ ...short, id: "old" }), "PREVIOUS");
    expect(result.input.employees[0].manualShiftOverrides ?? []).toEqual([]);
    expect(result.monthlyInheritance?.notInherited).toEqual([{ registration: "0010", name: "Pessoa 0", reason: "RULES" }]);
  });
});
