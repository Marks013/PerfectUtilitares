import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { db } from "@/lib/db";
import { dbFake, sqlError } from "@/test/db-fake";
import { assertManualCatalogSelections } from "../draft-save-policy";
import { assertValidatorShiftIntent, verifyValidatorShiftIntent } from "./validator-swap";

const state = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("./validator-registered-clocks", () => ({ getValidatorTurnoClock: state.get }));

const marks = ["08:00", "11:00", "11:15", "14:15"] as const;
const intent = { employeeId: "person", code: 1200, markings: marks };
beforeEach(() => {
  state.get.mockReset();
  dbFake.reset();
});
afterEach(() => vi.unstubAllEnvs());

describe("Validator swap write boundary", () => {
  it("rejects draft-payload forgery and preserves unmodified or shortened existing validity", () => {
    const input = newInput("01", "Filial", "2026-12", 42);
    const choice = { catalogCode: 1200, shiftId: "validator-1200", markings: marks, effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-19" };
    input.employees = [{ ...newEmployee(42), id: "person", manualShiftOverrides: [choice] }];
    expect(() => assertValidatorShiftIntent(undefined, input)).toThrow(expect.objectContaining({ code: "TURNO_VALIDATOR_INTENT_REQUIRED" }));
    expect(() => assertValidatorShiftIntent(undefined, input, { ...intent, employeeId: "other" })).toThrow();
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    expect(() => assertValidatorShiftIntent(undefined, input, intent)).toThrow(expect.objectContaining({ code: "TURNO_VALIDATOR_SWAP_DISABLED" }));
    const forgedContinuation = structuredClone(input);
    forgedContinuation.employees[0].manualShiftOverrides = [{ ...choice, continues: true }];
    expect(() => assertValidatorShiftIntent(undefined, forgedContinuation)).toThrow(expect.objectContaining({ code: "TURNO_VALIDATOR_INTENT_REQUIRED" }));
    expect(() => assertValidatorShiftIntent(input, forgedContinuation)).toThrow(expect.objectContaining({ code: "TURNO_VALIDATOR_INTENT_REQUIRED" }));
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "0");
    expect(() => assertValidatorShiftIntent(undefined, input, intent)).not.toThrow();
    const next = structuredClone(input);
    const override = next.employees[0].manualShiftOverrides?.[0];
    if (!override) throw new Error("Missing fixture");
    override.effectiveUntil = "2026-12-17";
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    expect(() => assertValidatorShiftIntent(input, next)).not.toThrow();
    override.effectiveUntil = "2026-12-20";
    expect(() => assertValidatorShiftIntent(input, next)).toThrow();
  });

  it("checks a new reduced choice in the transactional Validator registry, not the global catalog", async () => {
    const input = newInput("01", "Filial", "2026-12", 42);
    const choice = { catalogCode: 1200, shiftId: "validator-1200", markings: marks, effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-19" };
    input.employees = [{ ...newEmployee(42), id: "person", manualShiftOverrides: [choice] }];
    // draft-save-policy ainda declara o tipo de transação antigo.
    const tx = db as never;
    const actor = { admin: true, tenantId: "synthetic" } as Parameters<typeof assertManualCatalogSelections>[0];
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    await expect(assertManualCatalogSelections(actor, input, undefined, tx)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_SWAP_DISABLED" });
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "0");
    state.get.mockResolvedValue({ code: 1200, markings: marks });
    await expect(assertManualCatalogSelections(actor, input, undefined, tx)).resolves.toBeUndefined();
    expect(state.get).toHaveBeenCalledWith(1200, tx);
    state.get.mockResolvedValueOnce(null);
    await expect(assertManualCatalogSelections(actor, input, undefined, tx)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_CHANGED" });
  });

  it("locks before checking code and exact marks, failing closed for concurrent edits", async () => {
    const lock = dbFake.execute;
    const tx = db as unknown as Parameters<typeof verifyValidatorShiftIntent>[0];
    state.get.mockResolvedValue({ code: 1200, markings: marks });
    await expect(verifyValidatorShiftIntent(tx, intent)).resolves.toBeUndefined();
    expect(lock.mock.calls[0][0].sql).toContain('LOCK TABLE "EscalaPayrollShiftReference" IN SHARE MODE NOWAIT');
    expect(state.get).toHaveBeenCalledWith(1200, tx);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(state.get.mock.invocationCallOrder[0]);
    state.get.mockResolvedValueOnce({ code: 1200, markings: ["08:15", "11:15", "11:30", "14:30"] });
    await expect(verifyValidatorShiftIntent(tx, intent)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_CHANGED" });
    state.get.mockClear();
    lock.mockRejectedValueOnce(sqlError("55P03"));
    await expect(verifyValidatorShiftIntent(tx, intent)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_BUSY" });
    expect(state.get).not.toHaveBeenCalled();
  });
});
