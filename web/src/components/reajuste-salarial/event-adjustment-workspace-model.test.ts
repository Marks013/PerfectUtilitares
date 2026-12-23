import { describe, expect, it } from "vitest";
import type { EventAdjustmentReport } from "@/lib/reajuste-salarial/event-adjustment-types";
import { displayedEventDifference, filterEventEmployees, initialEventSettings, validateEventInputs } from "./event-adjustment-workspace-model";

const file = new File(["spreadsheet"], "06-2026.xlsx");

describe("event adjustment model", () => {
  it("sums only the displayed competency while retaining the complete report total", () => {
    const employee = {
      totalDifferenceCents: "4500",
      months: [
        { competency: { key: "06-2026" }, bonus565: { differenceCents: "1000" }, indemnity901: { differenceCents: "500" } },
        { competency: { key: "07-2026" }, bonus565: { differenceCents: "1000" }, indemnity901: { differenceCents: "2000" } },
      ],
    } as unknown as EventAdjustmentReport["employees"][number];
    expect(displayedEventDifference(employee, "06-2026")).toBe("1500");
    expect(displayedEventDifference(employee, "07-2026")).toBe("3000");
    expect(displayedEventDifference(employee, "")).toBe("4500");
    expect(displayedEventDifference(employee, "08-2026")).toBe("0");
    expect(employee.totalDifferenceCents).toBe("4500");
  });
  it("permits analysis with blank new values and validates historical values", () => {
    expect(validateEventInputs([file], initialEventSettings, [])).toEqual([]);
    expect(validateEventInputs([file], { ...initialEventSettings, sundayOldValue: "0" }, [])).toHaveLength(1);
    expect(validateEventInputs([file], initialEventSettings, [{ competencyKey: "06-2026", bonusOldValue: "", sundayOldValue: "85.50" }])).toHaveLength(1);
  });
  it("does not treat missing payroll membership as a missing event", () => {
    const result = { received: false, issue: null };
    const base = {
      registration: "1",
      employeeName: "Ana",
      branchAlias: "Filial A",
      months: [{ competency: { key: "06-2026" }, inPayroll: false, bonus565: result, indemnity901: result }],
    };
    const filteredReport = {
      employees: [base, { ...base, registration: "2", months: [{ ...base.months[0], inPayroll: true }] }],
    } as unknown as EventAdjustmentReport;
    expect(filterEventEmployees(filteredReport, { search: "filial a", competency: "06-2026", event: "bonus-missing" }).map(item => item.registration)).toEqual([
      "2",
    ]);
  });
});
