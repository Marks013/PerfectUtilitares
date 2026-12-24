import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { inheritMonthlyCatalogClocks } from "./monthly-creation.server";
import { escalaInputSchema } from "../schema";
import { EscalaError } from "../errors";
import { buildEscalaApprovedPolicy } from "../policy/approved-policy";
import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaInput, EscalaManualShiftOverride } from "../types";

const [catalog, lock] = vi.hoisted(() => [vi.fn(), vi.fn()]);
vi.mock("../shift-catalog/catalog", () => ({ getActiveTurnoCatalogEntry: catalog, lockGlobalTurnoCatalog: lock }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const audit = dbFake.models.AuditLog.all;
/** The transaction handed to the catalog shares the fake's models. */
const transaction = expect.objectContaining({ orm: dbFake.db.orm });
const inherit = (...[actor, input, previous, approved, published]: Tail<Parameters<typeof inheritMonthlyCatalogClocks>>) =>
  db.transaction(tx => inheritMonthlyCatalogClocks(tx, actor, input, previous, approved, published));
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
const admin = { tenantId: "company-one", userId: "u1", admin: true };
const selection: EscalaManualShiftOverride = {
  catalogCode: 1600,
  shiftId: "catalog-1600",
  markings: ["07:00", "11:00", "12:00", "16:24"],
  effectiveFrom: "2026-12-10",
  effectiveUntil: "2026-12-31",
  continues: true,
};
function fixture(month: string): EscalaInput {
  const input = newInput("07", "Synthetic", month, 42);
  input.startDate = `${month}-01`;
  input.endDate = `${month}-31`;
  input.visibleMonth = month;
  input.policy.validFrom = input.startDate;
  input.policy.validUntil = input.endDate;
  input.policy.compensationAuthorized = true;
  input.shifts = [
    {
      id: "base",
      name: "Base",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    {
      ...newEmployee(42, "base"),
      id: "e1",
      registration: "0010",
      name: "Synthetic",
      role: "Operador",
      sector: "Caixa",
      scheduleMode: "TIMED",
      activeFrom: "2020-01-01",
    },
  ];
  input.assignments = [];
  return input;
}

describe("monthly catalog clock continuity", () => {
  it("does not replace the continuing home clock with an exception on the last day of training", async () => {
    const december = fixture("2026-12"),
      january = fixture("2027-01");
    const end = {
      ...selection,
      catalogCode: 1601,
      shiftId: "catalog-1601",
      markings: ["08:00", "12:00", "13:00", "17:24"] as const,
      effectiveFrom: "2026-12-31",
      continues: undefined,
    };
    const person = december.employees[0];
    person.manualShiftOverrides = [{ ...selection, effectiveUntil: "2026-12-30" }, end];
    december.trainingTransfers = [
      {
        id: "training",
        direction: "OUTBOUND",
        employeeId: person.id,
        employeeName: person.name,
        registration: person.registration,
        peerBranchCode: "11",
        peerWorkspaceId: "dest",
        startDate: "2026-12-31",
        endDate: "2026-12-31",
        days: [{ date: "2026-12-31", kind: "WORK", clockLabel: "08:00–17:24", paidMinutes: 504 }],
      },
    ];
    catalog.mockResolvedValue({ code: selection.catalogCode, markings: selection.markings });
    const result = await inherit(admin, january, materializeManualShiftOverrides(december), undefined, true);
    expect(result.employees[0].manualShiftOverrides?.[0]).toMatchObject({ catalogCode: selection.catalogCode, effectiveFrom: "2027-01-01" });
  });

  it("carries a single ongoing choice for the same binding without copying attendance", async () => {
    const december = fixture("2026-12"),
      january = fixture("2027-01");
    december.employees[0] = withManualShiftOverride(december.employees[0], selection);
    december.assignments.push({ employeeId: "e1", date: "2026-12-20", kind: "OFF", locked: true });
    january.employees[0].id = "new-local-id";
    january.assignments.push({ employeeId: "new-local-id", date: "2027-01-04", kind: "ABSENCE", locked: true });
    const before = structuredClone(january);
    catalog.mockResolvedValue({ code: selection.catalogCode, markings: selection.markings });
    const result = await inherit(admin, january, materializeManualShiftOverrides(december));
    expect(result.employees[0].manualShiftOverrides).toEqual([{ ...selection, effectiveFrom: "2027-01-01", effectiveUntil: "2027-01-31" }]);
    expect(result.employees[0].manualShiftByDate?.["2027-01-05"]).toBe(selection.shiftId);
    expect(result.assignments).toEqual(before.assignments);
    expect(january).toEqual(before);
    expect(catalog).toHaveBeenLastCalledWith(admin, selection.catalogCode, transaction);
    expect(lock).toHaveBeenCalledWith(transaction);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
  });

  it("follows a code renumbered by the administrator when the clock did not change", async () => {
    const december = fixture("2026-12"),
      january = fixture("2027-01");
    december.employees[0] = withManualShiftOverride(december.employees[0], selection);
    audit.mockResolvedValueOnce([{ metadata: { previousCode: 1600, code: 1700, previousMarkings: selection.markings, markings: selection.markings } }]);
    catalog.mockResolvedValue({ code: 1700, markings: selection.markings });
    const result = await inherit(admin, january, materializeManualShiftOverrides(december));
    expect(result.employees[0].manualShiftOverrides).toMatchObject([{ catalogCode: 1700, shiftId: "catalog-1700", markings: selection.markings }]);
    expect(catalog).toHaveBeenLastCalledWith(admin, 1700, transaction);
  });

  it("does not inherit a fixed interval, an archived code, a new admission or an unapproved operator choice", async () => {
    const december = fixture("2026-12"),
      january = fixture("2027-01");
    december.employees[0] = withManualShiftOverride(december.employees[0], { ...selection, continues: undefined });
    expect(await inherit(admin, january, december)).toEqual(january);
    december.employees[0] = withManualShiftOverride(december.employees[0], selection);
    catalog.mockRejectedValueOnce(new EscalaError(409, "TURNO_ARCHIVED", "Arquivado."));
    expect(await inherit(admin, january, december)).toEqual(january);
    expect(await inherit({ ...admin, admin: false }, january, december)).toEqual(january);
    january.employees[0].activeFrom = "2027-01-02";
    expect(await inherit(admin, january, december)).toEqual(january);
  });

  it("uses a published clock by default only with consistent observed work at the end of the month", async () => {
    const prior = fixture("2026-12"),
      january = fixture("2027-01");
    prior.employees[0] = withManualShiftOverride(prior.employees[0], { ...selection, continues: undefined });
    prior.scheduleWorkbookDates = ["2026-12-23", "2026-12-30", "2026-12-31"];
    prior.assignments = [
      { date: "2026-12-23", employeeId: "e1", kind: "WORK", shiftId: selection.shiftId },
      { date: "2026-12-30", employeeId: "e1", kind: "WORK", shiftId: selection.shiftId },
      { date: "2026-12-31", employeeId: "e1", kind: "OFF" },
    ];
    const published = materializeManualShiftOverrides(prior),
      before = structuredClone(published);
    catalog.mockResolvedValue({ code: selection.catalogCode, markings: selection.markings });
    const inherited = await inherit(admin, january, published, undefined, true);
    expect(inherited.employees[0].manualShiftOverrides).toEqual([{ ...selection, effectiveFrom: "2027-01-01", effectiveUntil: "2027-01-31" }]);
    expect(inherited.assignments).toEqual(january.assignments);
    expect(published).toEqual(before);
    const mixed = structuredClone(published);
    mixed.assignments[1].shiftId = "base";
    expect(await inherit(admin, january, mixed, undefined, true)).toBe(january);
    expect(await inherit(admin, january, published)).toBe(january);
  });

  it("carries a valid global code for an authorized next month even if the code was not in the policy seed", async () => {
    const december = fixture("2026-12"),
      calendar = newInput("07", "Synthetic", "2027-01", 42);
    const january = fixture("2027-01");
    const { startDate, endDate } = calendar;
    Object.assign(january, { startDate, endDate });
    Object.assign(january.policy, { validFrom: startDate, validUntil: endDate });
    december.employees[0] = withManualShiftOverride(december.employees[0], selection);
    const approval = buildEscalaApprovedPolicy({
      input: january,
      version: 1,
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", employeeId: "e1", label: "Referência de jornada" }],
      provenance: { tenantId: admin.tenantId, approvedById: "u1", approvedAt: "2027-01-01T12:00:00.000Z", origin: null },
    });
    if (!approval.ok) throw new Error("Fixture de aprovação inválida");
    expect(approval.value.snapshot.seed.shifts.map(shift => shift.id)).not.toContain(selection.shiftId);
    catalog.mockResolvedValue({ code: selection.catalogCode, markings: selection.markings });
    const nominal = { tenantId: admin.tenantId, userId: null, admin: false, moduleSessionId: "synthetic-operator" };
    const next = await inherit(nominal, january, december, approval.value.snapshot);
    expect(next.employees[0].manualShiftOverrides).toMatchObject([{ catalogCode: selection.catalogCode, markings: selection.markings }]);
    expect(next.assignments).toEqual(january.assignments);
  });
});
