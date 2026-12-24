import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreatePlan } from "./create-plan";
import { createPlanDefaults } from "./create-plan-defaults";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";

const plan = (id: string, branchCode: string, branchName: string, month: string, status: "DRAFT" | "PUBLISHED" = "DRAFT"): WorkspaceSummary => ({
  id,
  revision: 1,
  status,
  updatedAt: "2026-12-01T00:00:00.000Z",
  input: {
    branchCode,
    branchName,
    startDate: `${month}-01`,
    endDate: new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10),
    visibleMonth: month,
  },
});

const plans = [plan("a", "01", "Matriz", "2026-12", "PUBLISHED"), plan("b", "01", "Matriz", "2027-01", "PUBLISHED"), plan("c", "07", "Hiper", "2026-12")];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-22T15:00:00-03:00"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("new plan defaults", () => {
  it("fills the branch name and the month after its latest plan", () => {
    expect(createPlanDefaults(plans, "1", "c")).toEqual({ name: "Matriz", month: "2027-02" });
    expect(createPlanDefaults(plans, "07", "b")).toEqual({ name: "Hiper", month: "2027-01" });
  });

  it("follows the open plan, or the latest one, before a branch is typed", () => {
    expect(createPlanDefaults(plans, "", "c")).toEqual({ name: "", month: "2027-01" });
    expect(createPlanDefaults(plans, "")).toEqual({ name: "", month: "2027-02" });
  });

  it("starts a branch without plans in the current month", () => {
    expect(createPlanDefaults(plans, "99", "b")).toEqual({ name: "", month: "2026-12" });
    expect(createPlanDefaults([], "")).toEqual({ name: "", month: "2026-12" });
  });

  it("opens the form in the civil month after the open plan", () => {
    const html = renderToStaticMarkup(<CreatePlan disabled={false} createMonth={() => undefined} plans={plans} openId="c" />);
    expect(html).toMatch(/value="CALENDAR_MONTH" selected=""/);
    expect(html).toContain("01/01/2027 a 31/01/2027");
  });
});
