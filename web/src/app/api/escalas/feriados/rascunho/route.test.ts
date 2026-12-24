import { beforeEach, describe, expect, it, vi } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { applyLocalHolidayCalendar } from "@/lib/escalas/calendar/calendar";
import { EscalaError } from "@/lib/escalas/errors";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings";
import { dbFake } from "@/test/db-fake";
import { savedWorkspaceView } from "@/lib/escalas/workspace/saved-workspace-view";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  actor: { tenantId: "tenant", userId: null, moduleSessionId: "operator", admin: false },
  get: vi.fn(),
  capability: vi.fn(),
  lock: vi.fn(),
  ready: vi.fn(),
  context: vi.fn(),
}));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: async () => ({ ok: true, actor: mocks.actor }) }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/escalas/access/access")>()),
  requireEscalaCapability: mocks.capability,
  lockEscalaAccess: mocks.lock,
}));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: async () => null,
}));
vi.mock("@/lib/escalas/workspace/service", () => ({ getEscala: mocks.get }));
vi.mock("@/lib/escalas/workspace/planning-context.server", () => ({
  planningContext: mocks.context,
}));
vi.mock("@/lib/escalas/workforce/global-workforce-binding", () => ({ checkWorkforceWrite: mocks.ready }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
const spies = {
  registry: dbFake.models.EscalaMunicipalHolidaySettings.first,
  find: dbFake.models.EscalaWorkspace.first,
  update: dbFake.models.EscalaWorkspace.updateAndCount,
  store: dbFake.models.EscalaRevision.create,
  audit: dbFake.models.AuditLog.create,
};

const origin = "https://example.test";
const date = "2027-07-20";
const target = { workspaceId: "draft", expectedRevision: 4 };
const post = (action: string, fields: Record<string, unknown> = {}) =>
  POST(
    new Request(new URL("/api/escalas/feriados/rascunho", origin), {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...target, ...fields }),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  const settings = emptyMunicipalHolidaySettings();
  settings.ICARAIMA.holidayDates = [date];
  spies.registry.mockResolvedValue({ revision: 3, snapshot: settings });
  spies.find.mockResolvedValue({ branchCode: "02", revision: 4 });
  mocks.context.mockImplementation(async (_actor: unknown, _id: string, input: unknown) => input);
  spies.update.mockResolvedValue(1);
  const input = applyLocalHolidayCalendar(newInput("02", "Icaraíma", "2027-07", 42));
  mocks.get.mockResolvedValue({
    ...savedWorkspaceView({ id: "draft", revision: 4, status: "DRAFT", updatedAt: new Date() }, input, { canEdit: true, canPublish: false }),
    approvedPolicyVersionId: null,
  });
});

describe("draft-only holiday preview and apply", () => {
  it("returns a real calendar delta and persists only a new authorized draft revision after confirmation", async () => {
    const response = await post("PREVIEW");
    expect(response.status).toBe(200);
    const info = await response.json();
    expect(info).toMatchObject({ municipality: "ICARAIMA", dates: [{ date, before: "NONE", after: "OPEN" }], conflicts: [], changedAssignments: 0 });
    expect(spies.store).not.toHaveBeenCalled();
    const applied = await post("APPLY", { impactToken: info.impactToken });
    expect(applied.status).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace).toMatchObject({ revision: 5, status: "DRAFT", input: { branchCode: "02", assignments: [] } });
    expect(workspace.input.policy.holidayDates).toContain(date);
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.context).toHaveBeenCalledTimes(2);
    expect(mocks.capability.mock.calls.map(([, capability, branch]) => [capability, branch])).toEqual([
      ["workspace.save", "02"],
      ["schedule.apply", "02"],
    ]);
    expect(spies.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "draft", revision: 4, status: "DRAFT", tenantId: "tenant" },
        data: expect.objectContaining({ revision: 5 }),
      }),
    );
    expect(spies.store).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ revision: 5, status: "DRAFT", approvedPolicyVersionId: null }) }),
    );
    expect(dbFake.calls.filter(call => call.model === "EscalaRevision").every(call => call.inTransaction)).toBe(true);
    expect(spies.audit).toHaveBeenCalledOnce();
  });

  it("does not load the grade context when a registry change repeats an official holiday", async () => {
    const earlier = await (await post("PREVIEW")).json();
    mocks.context.mockClear();
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates = ["2027-07-25"];
    spies.registry.mockResolvedValue({ revision: 4, snapshot: settings });
    const response = await post("PREVIEW");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      dates: [],
      conflicts: [],
      changedAssignments: 0,
      calendar: [{ date: "2027-07-25", name: "Fundação de Icaraíma", state: "OPEN" }],
    });
    expect(body).not.toHaveProperty("impactToken");
    expect(mocks.context).not.toHaveBeenCalled();
    expect((await post("APPLY", { impactToken: earlier.impactToken })).status).toBe(409);
    expect(mocks.context).not.toHaveBeenCalled();
    expect(spies.store).not.toHaveBeenCalled();
  });

  it("loads the full context for a real closure and detects work carried into it from the day before", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA = { holidayDates: [date], closedDates: [date] };
    spies.registry.mockResolvedValue({ revision: 4, snapshot: settings });
    const { input } = await mocks.get();
    mocks.context.mockResolvedValue({
      ...input,
      shifts: [{ id: "overnight", segments: [{ kind: "WORK", start: 1380, end: 1500 }] }],
      assignments: [{ employeeId: "person", date: "2027-07-19", kind: "WORK", shiftId: "overnight" }],
    });
    const response = await post("PREVIEW");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ dates: [{ date, before: "NONE", after: "CLOSED" }], conflicts: [{ date, reason: expect.stringContaining("virada de dia") }] });
    expect(body).not.toHaveProperty("impactToken");
    expect(mocks.context).toHaveBeenCalledOnce();
    expect(spies.store).not.toHaveBeenCalled();
  });

  it("refuses a new date in the same calendar after preview and a changed workspace revision", async () => {
    const info = await (await post("PREVIEW")).json();
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates = ["2027-07-22"];
    spies.registry.mockResolvedValue({ revision: 4, snapshot: settings });
    expect((await post("APPLY", { impactToken: info.impactToken })).status).toBe(409);
    spies.find.mockResolvedValue(null);
    expect((await post("APPLY", { impactToken: info.impactToken })).status).toBe(409);
    expect(spies.store).not.toHaveBeenCalled();
  });

  it("lets a read-only operator see the dates without getting an apply token", async () => {
    const editorPreview = await (await post("PREVIEW")).json();
    const current = await mocks.get();
    mocks.get.mockResolvedValue({ ...current, canEdit: false });
    const response = await post("PREVIEW");
    expect(response.status).toBe(200);
    const info = await response.json();
    expect(info).toMatchObject({ dates: [{ date, before: "NONE", after: "OPEN" }] });
    expect(info).not.toHaveProperty("impactToken");
    expect((await post("APPLY", { impactToken: editorPreview.impactToken })).status).toBe(403);
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(spies.store).not.toHaveBeenCalled();
  });

  it("rejects operational permission loss or a submitted input, and leaves publications frozen", async () => {
    const info = await (await post("PREVIEW")).json();
    mocks.capability.mockRejectedValueOnce(new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Acesso revogado."));
    expect((await post("APPLY", { impactToken: info.impactToken })).status).toBe(403);
    expect((await post("APPLY", { impactToken: info.impactToken, input: { assignments: [] } })).status).toBe(400);
    const current = await mocks.get();
    mocks.get.mockResolvedValue({ ...current, status: "PUBLISHED" });
    expect((await post("PREVIEW")).status).toBe(409);
    expect(spies.update).not.toHaveBeenCalled();
  });
});
