import { describe, expect, it } from "vitest";
import { newEmployee } from "../workspace/workspace-model";
import { validateEmployeeForm } from "./employee-form";
const person = () => ({
  ...newEmployee(42, "day"),
  id: "person",
  registration: "001",
  name: "Pessoa sintética",
  sector: "Loja",
  role: "Função",
  activeFrom: "2020-01-01",
  sex: "F" as const,
});

describe("employee form uses the canonical schema before applying", () => {
  it("preserves missing admission and sex in an existing record while normalizing editable labels", () => {
    const draft = {
      ...person(),
      name: "  Pessoa sintética  ",
      sex: undefined,
      activeFrom: "",
      fixedRestSlots: [
        { enabled: false, weekday: 1 },
        { enabled: false, weekday: 6 },
      ] as [{ enabled: boolean; weekday: number }, { enabled: boolean; weekday: number }],
    };
    const original = structuredClone(draft),
      result = validateEmployeeForm(draft, [draft]);
    expect(result.errors).toEqual({});
    expect(result.employee).toMatchObject({ registration: "001", name: "Pessoa sintética", activeFrom: "", fixedRestSlots: draft.fixedRestSlots });
    expect(result.employee?.sex).toBeUndefined();
    expect(draft).toEqual(original);
  });
  it("requires the registered sex and actual admission date for a new employee", () => {
    const draft = { ...person(), sex: undefined, activeFrom: "" };
    expect(validateEmployeeForm(draft, [])).toMatchObject({
      employee: null,
      errors: { activeFrom: "Informe a data real de admissão.", sex: "Informe o sexo cadastral." },
    });
    expect(validateEmployeeForm(person(), []).employee).toMatchObject({ sex: "F", activeFrom: "2020-01-01" });
  });
  it.each(["1899-12-31", "2100-01-01", "2026-02-30", "not-a-date"])("keeps invalid admission %s in the form", activeFrom => {
    const result = validateEmployeeForm({ ...person(), activeFrom }, []);
    expect(result.employee).toBeNull();
    expect(result.errors.activeFrom).toBeTruthy();
  });
  it("rejects a reversed employment period with a field-specific error", () => {
    const result = validateEmployeeForm({ ...person(), activeUntil: "2019-12-31" }, []);
    expect(result.employee).toBeNull();
    expect(result.errors.activeUntil).toBe("Desligamento anterior à admissão");
  });
  it.each(["registration", "name", "sector", "role"] as const)("rejects whitespace in %s", field => {
    const result = validateEmployeeForm({ ...person(), [field]: "   " }, []);
    expect(result.employee).toBeNull();
    expect(result.errors[field]).toMatch(/^Informe/);
  });
  it("rejects another person's trimmed registration without turning 001 into 1", () => {
    expect(validateEmployeeForm(person(), [{ ...person(), id: "other", registration: " 001 " }]).errors.registration).toBeTruthy();
    expect(validateEmployeeForm(person(), [{ ...person(), id: "other", registration: "1" }]).employee).not.toBeNull();
  });
  it("requires an actual timed reference but permits excluded and untimed people without fictitious shifts", () => {
    expect(validateEmployeeForm({ ...person(), shiftIds: [] }, []).errors.shiftIds).toBeTruthy();
    expect(validateEmployeeForm({ ...person(), shiftIds: [], planningEnabled: false }, []).employee).not.toBeNull();
    expect(validateEmployeeForm({ ...person(), shiftIds: [], scheduleMode: "UNTIMED" }, []).employee).not.toBeNull();
  });
  it("drops dated clock choices instead of blocking the change to no clock control", () => {
    const choice = {
      catalogCode: 1500,
      shiftId: "day",
      markings: ["07:00", "11:00", "12:00", "16:00"] as ["07:00", "11:00", "12:00", "16:00"],
      effectiveFrom: "2026-11-01",
      effectiveUntil: "2026-11-30",
    };
    const draft = { ...person(), shiftIds: [], scheduleMode: "UNTIMED" as const, manualShiftOverrides: [choice], manualShiftBaseIds: ["day"] };
    const result = validateEmployeeForm(draft, [draft]);
    expect(result.errors).toEqual({});
    expect(result.employee?.manualShiftOverrides).toBeUndefined();
    expect(result.employee?.manualShiftBaseIds).toBeUndefined();
  });
  it("keeps malformed fixed rest and history errors visible rather than applying them", () => {
    expect(validateEmployeeForm({ ...person(), offMode: "FIXED", fixedOffDays: [] }, []).errors.fixedOffDays).toBeTruthy();
    const result = validateEmployeeForm({ ...person(), history: [{ employeeId: "person", date: "2026-11-01", kind: "WORK" }] }, []);
    expect(result.employee).toBeNull();
    expect(result.errors.history).toBeTruthy();
  });
});
