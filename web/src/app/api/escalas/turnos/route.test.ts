import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSession } from "@/auth";
import { EscalaError } from "@/lib/escalas/access";
import { CATALOG_MAINTENANCE_OPERATIONS } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({
  session: null as AppSession | null,
  guard: vi.fn(),
  branches: vi.fn(),
  rate: vi.fn(),
  list: vi.fn(),
  sync: vi.fn(),
  create: vi.fn(),
  archive: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
  previewMaintenance: vi.fn(),
  applyMaintenance: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/escalas/access", async original => ({ ...await original<typeof import("@/lib/escalas/access")>(), allowedBranches: mocks.branches }));
vi.mock("@/lib/api/security", async original => ({ ...await original<typeof import("@/lib/api/security")>(), enforcePersistentRateLimit: mocks.rate }));
vi.mock("@/lib/escalas/shift-catalog/catalog", () => ({
  listTurnoCatalog: mocks.list, syncTurnoCatalog: mocks.sync,
  createTurnoCatalogEntry: mocks.create, setTurnoCatalogArchived: mocks.archive,
}));
vi.mock("@/lib/escalas/shift-catalog/swap", () => ({ previewTurnoSwap: mocks.preview, applyTurnoSwap: mocks.apply }));
vi.mock("@/lib/escalas/shift-catalog/catalog-maintenance", () => ({
  previewCatalogMaintenance: mocks.previewMaintenance, applyCatalogMaintenance: mocks.applyMaintenance,
}));

const actor = { userId: "u1", tenantId: "t1", admin: true };
const post = (body: unknown, origin = "http://localhost") => new Request("http://localhost/api/escalas/turnos", {
  method: "POST",
  headers: { origin, "content-type": "application/json" },
  body: JSON.stringify(body),
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
  mocks.guard.mockResolvedValue({ ok: true, actor });
  mocks.branches.mockResolvedValue(null);
  mocks.rate.mockResolvedValue(null);
  mocks.list.mockResolvedValue({ entries: [{ code: 1500, markings: ["08:00", "12:00", "14:00", "18:24"], name: "08:00 12:00 14:00 18:24" }], nextCursor: null, pageSize: 30 });
  mocks.sync.mockResolvedValue({ entries: [], createdCount: 1, unchangedCount: 0 });
  mocks.preview.mockResolvedValue({ previewId: "a".repeat(64), workspaceId: "w1", expectedRevision: 3, employeeId: "e1", registration: "0001", target: { code: 1500, markings: ["08:00", "12:00", "14:00", "18:24"], name: "08:00 12:00 14:00 18:24" }, affected: [], preserved: [], validationIssues: [], validationLevel: "FULL_SCHEDULE", canApply: true });
  mocks.apply.mockResolvedValue({ id: "w1", revision: 4, status: "DRAFT" });
});

describe("/api/escalas/turnos", () => {
  it("lists searchable company-catalog entries", async () => {
    const response = await GET(new Request("http://localhost/api/escalas/turnos?search=08%3A00&cursor=1499&limit=10"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [{ code: 1500 }], nextCursor: null });
    expect(mocks.list).toHaveBeenCalledWith(actor, "08:00", 1499, 10);
  });

  it("does not send the company catalog to an operator of a single branch", async () => {
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: { tenantId: "t1", userId: null, admin: false, moduleSessionId: "op16" } });
    mocks.branches.mockResolvedValueOnce(["16"]);
    const response = await GET(new Request("http://localhost/api/escalas/turnos?search=08%3A00"));
    expect(response.status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("registers selected December references through the explicit transaction action", async () => {
    const response = await POST(post({ action: "SYNC", confirm: true, sources: [{ workspaceId: "w1", expectedRevision: 3, localShiftIds: ["s1"] }] }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ createdCount: 1 });
    expect(mocks.sync).toHaveBeenCalledWith(actor, expect.objectContaining({ action: "SYNC", confirm: true }));
  });

  it("creates a manual catalog entry with a server-owned code and archives it by confirmation", async () => {
    const markings = ["08:00", "12:00", "14:00", "18:24"];
    const entry = { code: 1500, markings, name: markings.join(" ") };
    mocks.create.mockResolvedValueOnce(entry);
    const created = await POST(post({ action: "CREATE_CATALOG", markings }));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(entry);
    expect(mocks.create).toHaveBeenCalledWith(actor, markings);
    expect((await POST(post({ action: "CREATE_CATALOG", markings, code: 1999 }))).status).toBe(400);

    expect((await POST(post({ action: "SET_CATALOG_ARCHIVED", code: 1500, archived: true }))).status).toBe(400);
    expect(mocks.archive).not.toHaveBeenCalled();
    mocks.archive.mockResolvedValueOnce({ ...entry, archived: true });
    const archived = await POST(post({ action: "SET_CATALOG_ARCHIVED", code: 1500, archived: true, confirm: true }));
    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({ ...entry, archived: true });
    expect(mocks.archive).toHaveBeenCalledWith(actor, 1500, true);
  });

  it("previews and applies a collaborator swap only after explicit confirmation", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" };
    const preview = await POST(post({ action: "PREVIEW_SWAP", ...base }));
    expect(preview.status).toBe(200);
    expect((await preview.json()).previewId).toBe("a".repeat(64));
    const applied = await POST(post({ action: "APPLY_SWAP", ...base, previewId: "a".repeat(64), confirm: true }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ revision: 4 });
    expect(mocks.apply).toHaveBeenCalledWith(actor, expect.objectContaining({ previewId: "a".repeat(64), confirm: true }));
  });

  it.each(CATALOG_MAINTENANCE_OPERATIONS)("previews and applies tenant catalog maintenance: %s", async operation => {
    const previewId = "b".repeat(64);
    const plan = { previewId, operation, changes: [{ code: 1502, nextCode: operation === "DELETE_UNUSED" ? null : 1501,
      markings: ["08:00", "12:00", "14:00", "18:24"] }], protectedCount: 1, blockedReason: null };
    mocks.previewMaintenance.mockResolvedValueOnce(plan);
    const preview = await POST(post({ action: "PREVIEW_CATALOG_MAINTENANCE", operation }));
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    expect(await preview.json()).toEqual(plan);
    expect(mocks.previewMaintenance).toHaveBeenCalledWith(actor, operation);
    expect(mocks.applyMaintenance).not.toHaveBeenCalled();
    mocks.applyMaintenance.mockResolvedValueOnce({ changedCount: 1 });
    const applied = await POST(post({ action: "APPLY_CATALOG_MAINTENANCE", operation, previewId, confirm: true }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ changedCount: 1 });
    expect(mocks.applyMaintenance).toHaveBeenCalledWith(actor, operation, previewId);
    expect(mocks.branches).not.toHaveBeenCalled();
  });

  it("refuses both maintenance operations even for a branch operator with local management grants", async () => {
    const operator = { ...actor, admin: false, userId: null, moduleSessionId: "operator-session" };
    mocks.guard.mockResolvedValue({ ok: true, actor: operator });
    mocks.branches.mockResolvedValue(["07"]);
    const operation = "KEEP_ORDER";
    for (const body of [{ action: "PREVIEW_CATALOG_MAINTENANCE", operation },
      { action: "APPLY_CATALOG_MAINTENANCE", operation, previewId: "b".repeat(64), confirm: true }]) {
      const response = await POST(post(body));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACTION_FORBIDDEN" } });
    }
    expect(mocks.previewMaintenance).not.toHaveBeenCalled();
    expect(mocks.applyMaintenance).not.toHaveBeenCalled();
  });

  it("validates maintenance command, origin and rate before invocation", async () => {
    const preview = { action: "PREVIEW_CATALOG_MAINTENANCE", operation: "KEEP_ORDER" };
    const apply = { action: "APPLY_CATALOG_MAINTENANCE", operation: "BY_TIME", previewId: "b".repeat(64) };
    for (const body of [{ ...preview, operation: "OTHER" }, { ...preview, branchCode: "07" }, { ...preview, tenantId: "other" },
      apply, { ...apply, confirm: false }, { ...apply, confirm: true, previewId: "invalid" }]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect((await POST(post(preview, "https://foreign.test"))).status).toBe(403);
    mocks.rate.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(post(preview))).status).toBe(429);
    expect(mocks.previewMaintenance).not.toHaveBeenCalled();
    expect(mocks.applyMaintenance).not.toHaveBeenCalled();
  });

  it("returns the maintenance stale-preview conflict without retrying the request", async () => {
    const previewId = "b".repeat(64);
    mocks.applyMaintenance.mockRejectedValueOnce(new EscalaError(409, "TURNO_MAINTENANCE_STALE", "A prévia mudou."));
    const response = await POST(post({ action: "APPLY_CATALOG_MAINTENANCE", operation: "BY_TIME", previewId, confirm: true }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "TURNO_MAINTENANCE_STALE" } });
    expect(mocks.applyMaintenance).toHaveBeenCalledExactlyOnceWith(actor, "BY_TIME", previewId);
    expect(mocks.previewMaintenance).not.toHaveBeenCalled();
  });

  it("reports why a maintenance preview is blocked but accepts no empty confirmation token", async () => {
    const operation = "DELETE_UNUSED";
    const plan = { previewId: "", operation, changes: [], protectedCount: 2, blockedReason: "Referência precisa de revisão." };
    mocks.previewMaintenance.mockResolvedValueOnce(plan);
    const response = await POST(post({ action: "PREVIEW_CATALOG_MAINTENANCE", operation }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(plan);
    expect((await POST(post({ action: "APPLY_CATALOG_MAINTENANCE", operation, previewId: "", confirm: true }))).status).toBe(400);
    expect(mocks.applyMaintenance).not.toHaveBeenCalled();
  });

  it("accepts only a start date when previewing a continuing shift", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-01" };
    const response = await POST(post({ action: "PREVIEW_SWAP", ...base }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workspaceId: "w1", canApply: true });
    expect(mocks.preview).toHaveBeenCalledWith(actor, { action: "PREVIEW_SWAP", ...base });
  });
  it("accepts a local branch clock without a company code and rejects ambiguous selectors", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", branchShiftId: "branch:workforce-clock", effectiveFrom: "2026-12-01" };
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base }))).status).toBe(200);
    expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(actor, { action: "PREVIEW_SWAP", ...base });
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base, catalogCode: 1500 }))).status).toBe(400);
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base, branchShiftId: undefined }))).status).toBe(400);
    expect((await POST(post({ action: "APPLY_SWAP", ...base, confirm: true, previewId: "a".repeat(64) }))).status).toBe(200);
    expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(actor, { action: "APPLY_SWAP", ...base, confirm: true, previewId: "a".repeat(64) });
  });

  it("rejects unauthenticated, foreign-origin and malformed requests", async () => {
    mocks.guard.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET(new Request("http://localhost/api/escalas/turnos"))).status).toBe(401);
    expect((await POST(post({ action: "SYNC" }, "https://foreign.test"))).status).toBe(403);
    expect((await POST(post({ action: "UNKNOWN" }))).status).toBe(400);
  });

  it.each([{ name: "PATCH", handle: PATCH }, { name: "DELETE", handle: DELETE }])("rejects unsupported $name without invoking catalog operations", ({ handle }) => {
    const response = handle();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")?.split(",").map(method => method.trim())).toEqual(["GET","POST"]);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});
