import { describe, expect, it } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { compareMunicipalHolidayDraft, planMunicipalHolidayDraft as plan } from "./municipal-holiday-draft";
import { emptyMunicipalHolidaySettings } from "./municipal-holiday-settings";
import type { EscalaInput } from "../types";

const planMunicipalHolidayDraft = (saved: EscalaInput, projected: EscalaInput) => plan(saved, compareMunicipalHolidayDraft(saved, projected));

const date = "2027-07-20";
const draft = (branch = "02") => applyLocalHolidayCalendar(newInput(branch, "Loja", "2027-07", 42));
const registry = (closed = false) => {
  const settings = emptyMunicipalHolidaySettings();
  settings.ICARAIMA = { holidayDates: [date], closedDates: closed ? [date] : [] };
  return settings;
};

describe("targeted municipal holiday updates", () => {
  it("isolates city and period and never changes an unrelated assignment", () => {
    const saved = draft();
    saved.assignments = [{ employeeId: "p", date: "2027-07-19", kind: "OFF", locked: true, monthlyCarry: true }];
    const result = planMunicipalHolidayDraft(saved, applyLocalHolidayCalendar(saved, registry()));
    expect(result).toMatchObject({ changed: true, dates: [{ date, before: "NONE", after: "OPEN" }], changedAssignments: 0, conflicts: [] });
    expect(result.input.assignments).toEqual(saved.assignments);
    for (const other of [draft("06"), newInput("02", "Loja", "2027-08", 42)]) {
      const noImpact = planMunicipalHolidayDraft(other, applyLocalHolidayCalendar(other, registry()));
      expect(noImpact).toMatchObject({ dates: [], changed: false, changedAssignments: 0, conflicts: [] });
      expect(noImpact.input).toBe(other);
    }
  });

  it("distinguishes a custom closure from a paid mark and protects work, absences and mandatory staffing", () => {
    const saved = draft();
    saved.assignments = [
      { employeeId: "work", date, kind: "DUTY", locked: true },
      { employeeId: "rest", date, kind: "OFF", carriedHolidayRest: true },
      { employeeId: "leave", date, kind: "ABSENCE", absenceSource: "MANUAL" },
    ];
    saved.demands = [{ id: "needed", date, start: 480, end: 540, sector: "Caixa", role: "Caixa", minimum: 2 }];
    const result = planMunicipalHolidayDraft(saved, applyLocalHolidayCalendar(saved, registry(true)));
    expect(result.conflicts).toEqual(
      expect.arrayContaining([
        { date, reason: expect.stringContaining("cobertura obrigatória") },
        { date, reason: expect.stringContaining("trabalho protegido") },
      ]),
    );
    expect(result.input.assignments).toEqual(saved.assignments);
    expect(result.input.demands).toEqual(saved.demands);
    expect(result.input.policy.paidHolidayDates).not.toContain(date);
  });

  it("removes a supplemental closure only, without inventing work or spending a saved rest", () => {
    const saved = applyLocalHolidayCalendar(draft(), registry(true));
    saved.assignments = [{ employeeId: "leave", date, kind: "ABSENCE", locked: true }];
    const result = planMunicipalHolidayDraft(saved, applyLocalHolidayCalendar(saved, emptyMunicipalHolidaySettings()));
    expect(result).toMatchObject({ dates: [{ date, before: "CLOSED", after: "NONE" }], changedAssignments: 0, conflicts: [] });
    expect(result.input.assignments).toEqual(saved.assignments);
  });

  it("reports a previous-night journey rather than changing either day", () => {
    const saved = draft();
    saved.shifts = [{ id: "night", name: "Noturno", segments: [{ start: 1260, end: 1530, kind: "WORK" }] }];
    saved.assignments = [{ employeeId: "night", date: "2027-07-19", kind: "WORK", shiftId: "night", locked: true }];
    const result = planMunicipalHolidayDraft(saved, applyLocalHolidayCalendar(saved, registry(true)));
    expect(result.conflicts).toContainEqual({ date, reason: expect.stringContaining("virada de dia") });
    expect(result.input.assignments).toEqual(saved.assignments);
  });
});
