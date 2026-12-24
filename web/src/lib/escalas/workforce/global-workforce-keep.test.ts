import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

vi.mock("@/lib/db", () => import("@/test/db-fake"));
const tx = {
  escalaWorkspace: { findFirst: dbFake.models.EscalaWorkspace.first, updateMany: dbFake.models.EscalaWorkspace.updateAndCount },
  auditLog: { create: dbFake.models.AuditLog.create },
};
vi.mock("../access/access", () => ({
  EscalaError: class extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
  lockEscalaAccess: vi.fn(),
  requireEscalaCapability: vi.fn(),
}));
vi.mock("./global-workforce-draft", () => ({
  parseWorkforceDraftState: vi.fn(),
  readWorkforceForDraft: vi.fn(),
}));
vi.mock("../workspace/service", () => ({ getEscalaForRead: vi.fn() }));

import { keepEscalaWorkforceDraft } from "./global-workforce-keep";
import { parseWorkforceDraftState, readWorkforceForDraft } from "./global-workforce-draft";
import { getEscalaForRead } from "../workspace/service";

const actor = { tenantId: "t", userId: "u" } as never;

describe("manter equipe do rascunho", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEscalaForRead).mockResolvedValue({ revision: 2, status: "DRAFT", input: { branchCode: "02" } } as never);
    tx.escalaWorkspace.findFirst.mockResolvedValue({ workforceState: { baseRevision: 3 } });
    tx.escalaWorkspace.updateMany.mockResolvedValue(1);
    vi.mocked(readWorkforceForDraft).mockResolvedValue({ revision: 9, snapshot: {} } as never);
  });

  it("marca a base atual como vista sem criar revisão nem alterar a escala", async () => {
    vi.mocked(parseWorkforceDraftState).mockReturnValue({ baseRevision: 3, managedAbsenceKeys: [["a", "2026-12-13"]], managedEmploymentEnds: [] });
    await keepEscalaWorkforceDraft(actor, "w1", 2);
    expect(tx.escalaWorkspace.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { workforceState: { baseRevision: 9, managedAbsenceKeys: [["a", "2026-12-13"]], managedEmploymentEnds: [] } },
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "KEEP_WORKFORCE_DRAFT" }) });
  });

  it("recupera um estado inválido recomeçando vazio", async () => {
    vi.mocked(parseWorkforceDraftState).mockImplementation(() => {
      throw new Error("invalid");
    });
    await keepEscalaWorkforceDraft(actor, "w1", 2);
    expect(tx.escalaWorkspace.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { workforceState: { baseRevision: 9, managedAbsenceKeys: [], managedEmploymentEnds: [] } },
      }),
    );
  });
});
