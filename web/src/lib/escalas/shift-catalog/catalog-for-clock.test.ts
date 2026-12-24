import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { EscalaError } from "../access/access";
import type { EscalaWorkspace } from "../types";
import { createTurnoCatalogEntryForClock, type TurnoClockCreation } from "./catalog-for-clock";

const state = vi.hoisted(() => ({ get: vi.fn(), capability: vi.fn(), create: vi.fn(), approval: vi.fn() }));
vi.mock("../workspace/service", () => ({ getEscala: state.get }));
vi.mock("../access/access", async original => ({ ...(await original<typeof import("../access/access")>()), requireEscalaCapability: state.capability }));
vi.mock("../policy/approved-policy-service", () => ({ loadEscalaApproval: state.approval }));
vi.mock("./catalog", () => ({ createTurnoCatalogEntry: state.create }));

const actor = { userId: "u1", tenantId: "t1", admin: false };
const markings = ["08:00", "12:00", "13:00", "17:24"] as const;
const request: TurnoClockCreation = { workspaceId: "w1", expectedRevision: 3, employeeId: "ana", effectiveFrom: "2026-12-01", markings };

function workspace(overrides: Partial<EscalaWorkspace> = {}): EscalaWorkspace {
  const input = newInput("07", "Filial 07", "2026-12", 42);
  const ana = { ...newEmployee(42, input.shifts[0].id), id: "ana", registration: "10", name: "Ana", activeFrom: "2026-12-01" };
  return {
    id: "w1",
    revision: 3,
    status: "DRAFT",
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-12-01T10:00:00Z",
    input: { ...input, employees: [ana] },
    ...overrides,
  } as unknown as EscalaWorkspace;
}
// The catalog helper runs the authorization callback inside its own transaction; the stub does the same with an empty one.
beforeEach(() => {
  vi.clearAllMocks();
  state.create.mockImplementation(async (_actor, marks, authorize) => {
    await authorize({});
    return { code: 1589, markings: marks, name: marks.join(" ") };
  });
});

describe("registering the clock typed for one person", () => {
  it("registers it for someone who may change clocks in this branch when it fits the person's rules", async () => {
    state.get.mockResolvedValueOnce(workspace());
    await expect(createTurnoCatalogEntryForClock(actor, request)).resolves.toMatchObject({ code: 1589 });
    expect(state.create).toHaveBeenCalledWith(actor, markings, expect.any(Function));
    expect(state.capability).toHaveBeenCalledWith(actor, "shift.manage", "07", {});
    expect(state.capability).toHaveBeenCalledWith(actor, "workspace.save", "07", {});
  });

  it("refuses when the branch permission is missing, the revision moved or the plan is published", async () => {
    state.get.mockResolvedValueOnce(workspace());
    state.capability.mockRejectedValueOnce(new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "sem permissão"));
    await expect(createTurnoCatalogEntryForClock(actor, request)).rejects.toMatchObject({ code: "ESCALA_ACTION_FORBIDDEN" });
    state.get.mockResolvedValueOnce(workspace({ revision: 4 }));
    await expect(createTurnoCatalogEntryForClock(actor, request)).rejects.toMatchObject({ code: "TURNO_REVISION_CONFLICT" });
    state.get.mockResolvedValueOnce(workspace({ status: "PUBLISHED" }));
    await expect(createTurnoCatalogEntryForClock(actor, request)).rejects.toMatchObject({ code: "TURNO_PUBLISHED_IMMUTABLE" });
  });

  it("refuses a person who is not in this revision", async () => {
    state.get.mockResolvedValueOnce(workspace());
    await expect(createTurnoCatalogEntryForClock(actor, { ...request, employeeId: "other" })).rejects.toMatchObject({ code: "TURNO_EMPLOYEE_NOT_FOUND" });
  });

  it("refuses a clock that ends after the store closes", async () => {
    const plan = workspace();
    plan.input.storeClosingMinutes = 17 * 60;
    state.get.mockResolvedValueOnce(plan);
    await expect(createTurnoCatalogEntryForClock(actor, request)).rejects.toMatchObject({ code: "TURNO_CLOCK_OUTSIDE_RULES" });
  });
});
