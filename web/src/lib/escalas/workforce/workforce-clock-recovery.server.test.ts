import { describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { db as fakeDb } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { prepareGeneration } from "../generation/generation";
import type { EscalaInput, EscalaShift } from "../types";
import { prepareWithWorkforceClockRecovery } from "./workforce-clock-recovery.server";

vi.mock("@/lib/db", () => import("@/test/db-fake"));
const scope = { tenantId: "empresa", workspaceId: "janeiro", revision: 7 };

function fixture() {
  const weekday = "08:00-11:40 / 13:40-17:20";
  const input = newInput("06", "Filial sintética", "2027-01", 42);
  input.generationMode = "REST_ONLY";
  const imported: EscalaShift = {
    id: "fpre-sintetico",
    name: "Referência 6x1",
    segments: [
      { start: 480, end: 700, kind: "WORK" },
      { start: 700, end: 820, kind: "BREAK" },
      { start: 820, end: 1040, kind: "WORK" },
    ],
  };
  const prepared: EscalaShift = {
    id: "prep-sintetico",
    name: "Horário de janeiro",
    segments: [
      { start: 480, end: 744, kind: "WORK" },
      { start: 744, end: 864, kind: "BREAK" },
      { start: 864, end: 1104, kind: "WORK" },
    ],
  };
  input.shifts = [imported];
  input.employees = [
    {
      ...newEmployee(42, imported.id),
      id: "p1",
      registration: "007",
      name: "Pessoa sintética",
      sector: "Caixa",
      activeFrom: "2025-01-01",
      scheduleMode: "TIMED",
      weeklyHoursMode: "BRANCH",
      sourceSchedule: { report: "FPRE136", code: "0044", description: "Referência 44h", weekday, saturday: weekday },
    },
  ];
  input.assignments = [{ employeeId: "p1", date: "2027-01-04", kind: "OFF", locked: true }];
  const before: EscalaInput = {
    ...structuredClone(input),
    shifts: [imported, prepared],
    employees: [{ ...input.employees[0], shiftIds: [prepared.id] }],
    generationMode: "DAYS_AND_HOURS",
  };
  const after: EscalaInput = { ...structuredClone(input), generationMode: "DAYS_AND_HOURS" };
  dbFake.reset();
  const events = dbFake.models.AuditLog.all.mockResolvedValue([{ metadata: { revision: 6, previousRevision: 5 } }]);
  const rows = dbFake.models.EscalaRevision.all.mockResolvedValue([
    { revision: 5, input: before },
    { revision: 6, input: after },
  ]);
  const db = fakeDb;
  return { input, prepared, before, db, events, rows };
}

describe("rest-only recovery after workforce synchronization", () => {
  it("prepares the exact saved 42h clock lost during sync and keeps the current draft intact", async () => {
    const { input, prepared, db, events, rows } = fixture();
    const original = structuredClone(input);
    const prepare = vi.fn((value: EscalaInput) => prepareGeneration(value));
    const result = await prepareWithWorkforceClockRecovery(db, scope, input, ["p1"], prepare);
    expect(result.input.employees[0].shiftIds).toEqual([prepared.id]);
    expect(result.input.shifts).toContainEqual(prepared);
    expect(result.input.assignments).toEqual(original.assignments);
    expect(input).toEqual(original);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          entity: "EscalaWorkspace",
          entityId: "janeiro",
          action: "SYNC_WORKFORCE",
          values: [{ column: "metadata" }, "{tenantId}", '"empresa"'],
        }),
      }),
    );
    expect(rows).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "empresa", workspaceId: "janeiro", status: "DRAFT", revision: { in: [5, 6] } } }),
    );
  });

  it("skips recovery after a real FPRE136 change and for an unverified employee", async () => {
    const { input, before, db, events } = fixture();
    const expected = expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" });
    await expect(prepareWithWorkforceClockRecovery(db, scope, input, [], prepareGeneration)).rejects.toThrow(expected);
    expect(events).not.toHaveBeenCalled();
    if (before.employees[0].sourceSchedule) before.employees[0].sourceSchedule.code = "0010";
    await expect(prepareWithWorkforceClockRecovery(db, scope, input, ["p1"], prepareGeneration)).rejects.toThrow(expected);
  });

  it("skips recovery when the after-sync clock was edited or the new period cannot use the old clock", async () => {
    const { input, db } = fixture();
    const expected = expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" });
    const edited = structuredClone(input);
    edited.shifts[0].segments[0].start += 5;
    await expect(prepareWithWorkforceClockRecovery(db, scope, edited, ["p1"], prepareGeneration)).rejects.toThrow(expected);
    const newClosing = { ...input, storeClosingMinutes: 1080 };
    await expect(prepareWithWorkforceClockRecovery(db, scope, newClosing, ["p1"], prepareGeneration)).rejects.toThrow(expected);
  });
});
