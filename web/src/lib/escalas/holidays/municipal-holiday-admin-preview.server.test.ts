import { beforeEach, describe, expect, it, vi } from "vitest";
import { newInput } from "../../../components/escalas/workspace/workspace-model";
import type { BranchProfile } from "../branch-profile";
import { emptyMunicipalHolidaySettings } from "./municipal-holiday-settings";

const prismaMock = vi.hoisted(() => ({
  escalaWorkspace: { groupBy: vi.fn(), findMany: vi.fn() },
  escalaBranchProfile: { findMany: vi.fn() },
  escalaRevision: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("./municipal-holiday-settings.server", () => ({
  readMunicipalHolidaySettings: vi.fn(async () => ({ revision: 1, settings: emptyMunicipalHolidaySettings() })),
}));

const icaraima: BranchProfile = { municipality: "ICARAIMA", closesOnSunday: true };
const umuarama: BranchProfile = { municipality: "UMUARAMA", closesOnSunday: false };
const settings = () => ({ ...emptyMunicipalHolidaySettings(), ICARAIMA: { holidayDates: ["2026-12-10"], closedDates: [] } });

function draft(id: string, branchCode: string, branchProfile: BranchProfile) {
  const input = { ...newInput(branchCode, "Filial", "2026-12", 42), branchProfile };
  return {
    plan: { id, revision: 1, branchCode, branchName: "Filial", startDate: input.startDate, endDate: input.endDate, status: "DRAFT" },
    revision: { workspaceId: id, input },
  };
}

describe("municipal holiday preview with stamped branch profiles", () => {
  beforeEach(() => vi.clearAllMocks());

  it("follows the profile stamped in each draft, not the branch's current parameter", async () => {
    // Branch 08 is Umuarama now but its draft was created as Icaraíma; branch 02 is Icaraíma now, its draft as Umuarama.
    const stampedIcaraima = draft("a", "08", icaraima),
      stampedUmuarama = draft("b", "02", umuarama);
    prismaMock.escalaWorkspace.groupBy.mockResolvedValue([{ branchCode: "08" }, { branchCode: "02" }]);
    prismaMock.escalaBranchProfile.findMany.mockResolvedValue([
      { branchCode: "08", municipality: "UMUARAMA" },
      { branchCode: "02", municipality: "ICARAIMA" },
    ]);
    prismaMock.escalaWorkspace.findMany.mockResolvedValue([stampedIcaraima.plan, stampedUmuarama.plan]);
    prismaMock.escalaRevision.findMany.mockResolvedValue([stampedIcaraima.revision, stampedUmuarama.revision]);

    const { previewMunicipalHolidaySettings } = await import("./municipal-holiday-admin-preview.server");
    const preview = await previewMunicipalHolidaySettings("tenant", 1, settings());

    expect(preview.drafts).toEqual([expect.objectContaining({ branchCode: "08", dates: ["2026-12-10"] })]);
    expect(preview.publications).toEqual([]);
    // Every draft in range is read whatever its branch's current parameter says; the snapshots decide.
    expect(prismaMock.escalaWorkspace.findMany.mock.calls[0]?.[0].where.OR).toContainEqual(
      expect.objectContaining({ status: "DRAFT", branchCode: { in: ["08", "02"] } }),
    );
  });
});
