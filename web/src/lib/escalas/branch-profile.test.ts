import { beforeEach, describe, expect, it, vi } from "vitest";
import { branchProfileOf, keepBranchProfile, legacyBranchProfile } from "./branch-profile";
import { applyLocalHolidayCalendar, holidayCalendarFor } from "./calendar";
import { branchClosesOnSunday } from "./rest/rest-configuration";

const prismaMock = vi.hoisted(() => ({ escalaBranchProfile: { findUnique: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

const period = { startDate: "2026-01-01", endDate: "2026-12-31" };
const icaraima = { municipality: "ICARAIMA", closesOnSunday: true } as const;
const umuarama = { municipality: "UMUARAMA", closesOnSunday: false } as const;

describe("branch profile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps saved scenarios without a profile on the legacy code 02 rule", () => {
    expect(legacyBranchProfile("2")).toEqual(icaraima);
    expect(legacyBranchProfile("08")).toEqual(umuarama);
    expect(branchClosesOnSunday({ branchCode: "02" })).toBe(true);
    expect(holidayCalendarFor({ branchCode: "02", ...period }).municipality).toBe("ICARAIMA");
  });

  it("lets the stamped profile decide city and Sunday closing, whatever the code", () => {
    expect(branchProfileOf({ branchCode: "02", branchProfile: umuarama })).toEqual(umuarama);
    expect(branchClosesOnSunday({ branchCode: "02", branchProfile: umuarama })).toBe(false);
    expect(holidayCalendarFor({ branchCode: "02", branchProfile: umuarama, ...period }).municipality).toBe("UMUARAMA");
    expect(branchClosesOnSunday({ branchCode: "08", branchProfile: icaraima })).toBe(true);
    const calendar = holidayCalendarFor({ branchCode: "08", branchProfile: icaraima, ...period });
    expect(calendar.holidays.some(day => day.name === "Fundação de Icaraíma")).toBe(true);
  });

  it("does not let a client change the stored profile on save", () => {
    const saved = { branchProfile: icaraima };
    expect(keepBranchProfile(saved, { branchCode: "02", branchProfile: umuarama }).branchProfile).toEqual(icaraima);
    expect("branchProfile" in keepBranchProfile({}, { branchCode: "02", branchProfile: umuarama })).toBe(false);
  });

  it("stamps the tenant parameter on new scenarios and falls back to the legacy rule without a row", async () => {
    const { withBranchProfile } = await import("./branch-profile.server");
    prismaMock.escalaBranchProfile.findUnique.mockResolvedValueOnce({ municipality: "UMUARAMA", closesOnSunday: false });
    const stamped = await withBranchProfile("tenant-a", { branchCode: "2", policy: {} } as never);
    expect(stamped.branchProfile).toEqual(umuarama);
    expect(prismaMock.escalaBranchProfile.findUnique).toHaveBeenCalledWith({ where: { tenantId_branchCode: { tenantId: "tenant-a", branchCode: "02" } } });
    prismaMock.escalaBranchProfile.findUnique.mockResolvedValueOnce(null);
    expect((await withBranchProfile("tenant-b", { branchCode: "02", policy: {} } as never)).branchProfile).toEqual(icaraima);
  });

  it("reads the parameter through the transaction client when one is given", async () => {
    const { withBranchProfile } = await import("./branch-profile.server");
    const tx = { escalaBranchProfile: { findUnique: vi.fn().mockResolvedValue({ municipality: "UMUARAMA", closesOnSunday: false }) } };
    prismaMock.escalaBranchProfile.findUnique.mockClear();
    expect((await withBranchProfile("tenant-a", { branchCode: "02", policy: {} } as never, tx as never)).branchProfile).toEqual(umuarama);
    expect(tx.escalaBranchProfile.findUnique).toHaveBeenCalledTimes(1);
    expect(prismaMock.escalaBranchProfile.findUnique).not.toHaveBeenCalled();
  });

  it("recomputes a calendar carried with the legacy city when the stamped profile names another city", async () => {
    const { withBranchProfile } = await import("./branch-profile.server");
    const carried = applyLocalHolidayCalendar({
      branchCode: "08",
      startDate: "2026-06-01",
      endDate: "2026-07-31",
      demands: [],
      policy: { calendarMode: "LOCAL", holidayDates: [], closedDates: [], authorizedHolidayDates: [] },
    } as never);
    expect(carried.policy.holidayDates).toContain("2026-06-26");
    prismaMock.escalaBranchProfile.findUnique.mockResolvedValueOnce({ municipality: "ICARAIMA", closesOnSunday: true });
    const stamped = await withBranchProfile("tenant-a", carried);
    expect(stamped.branchProfile).toEqual(icaraima);
    expect(stamped.policy.holidayDates).toContain("2026-07-25");
    expect(stamped.policy.holidayDates).not.toContain("2026-06-26");
    expect(stamped.policy.calendarProvenance?.municipality).toBe("ICARAIMA");
    prismaMock.escalaBranchProfile.findUnique.mockResolvedValueOnce({ municipality: "UMUARAMA", closesOnSunday: false });
    const same = await withBranchProfile("tenant-a", carried);
    expect(same.policy).toBe(carried.policy);
  });
});
