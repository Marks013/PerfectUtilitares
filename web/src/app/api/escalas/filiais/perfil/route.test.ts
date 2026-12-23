import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PUT } from "./route";

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  policy: vi.fn(),
  user: vi.fn(),
  limit: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
  findProfile: vi.fn(),
  upsert: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: mocks.limit,
}));
vi.mock("@/lib/prisma", () => {
  const database = {
    escalaBranchProfile: { findUnique: mocks.findProfile, upsert: mocks.upsert },
    escalaModuleAccessPolicy: { findUnique: mocks.policy },
    user: { findFirst: mocks.user },
    $executeRaw: mocks.execute,
    $queryRaw: mocks.query,
    auditLog: { create: mocks.audit },
  };
  return { prisma: { ...database, $transaction: (run: (tx: typeof database) => unknown) => run(database) } };
});

const tenantId = "tenant-a";
const address = "http://localhost/api/escalas/filiais/perfil";
const put = (body: unknown, origin = "http://localhost") =>
  new Request(address, {
    method: "PUT",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.guard.mockImplementation(async () => ({ ok: true, actor: { tenantId, userId: "admin", admin: true } }));
  mocks.policy.mockResolvedValue({ tenantId, mode: "SCOPED", version: 1 });
  mocks.user.mockImplementation(async ({ where }) => ({ ...where, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
  mocks.limit.mockResolvedValue(null);
  mocks.execute.mockResolvedValue(1);
  mocks.query.mockResolvedValue([]);
});

describe("perfil administrativo da filial", () => {
  it("reads the stored profile and falls back to the legacy code 02 rule when there is no row", async () => {
    mocks.findProfile.mockResolvedValueOnce({ municipality: "UMUARAMA", closesOnSunday: false });
    const stored = await GET(new Request(`${address}?branchCode=2`));
    expect(stored.status).toBe(200);
    expect(await stored.json()).toEqual({ branchCode: "2", profile: { municipality: "UMUARAMA", closesOnSunday: false } });
    expect(mocks.findProfile).toHaveBeenCalledWith({ where: { tenantId_branchCode: { tenantId, branchCode: "02" } } });
    mocks.findProfile.mockResolvedValueOnce(null);
    const legacy = await GET(new Request(`${address}?branchCode=02`));
    expect(await legacy.json()).toEqual({ branchCode: "02", profile: { municipality: "ICARAIMA", closesOnSunday: true } });
  });

  it("lets the administrator save the profile of one branch of their own tenant and records an audit entry", async () => {
    mocks.upsert.mockResolvedValue({});
    mocks.audit.mockResolvedValue({});
    const response = await PUT(put({ branchCode: "2", profile: { municipality: "ICARAIMA", closesOnSunday: true } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ branchCode: "2", profile: { municipality: "ICARAIMA", closesOnSunday: true } });
    expect(mocks.upsert).toHaveBeenCalledWith({
      where: { tenantId_branchCode: { tenantId, branchCode: "02" } },
      create: { tenantId, branchCode: "02", municipality: "ICARAIMA", closesOnSunday: true },
      update: { municipality: "ICARAIMA", closesOnSunday: true },
    });
    expect(mocks.audit).toHaveBeenCalledWith({ data: expect.objectContaining({ entity: "EscalaBranchProfile", entityId: `${tenantId}:02` }) });
  });

  it("refuses non administrators, foreign origins and invalid bodies without writing", async () => {
    mocks.guard.mockImplementationOnce(async () => ({ ok: true, actor: { tenantId, userId: "operator", admin: false } }));
    expect((await PUT(put({ branchCode: "02", profile: { municipality: "ICARAIMA", closesOnSunday: true } }))).status).toBe(403);
    expect(
      (await PUT(put({ branchCode: "02", profile: { municipality: "ICARAIMA", closesOnSunday: true } }, "http://evil.example"))).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await PUT(put({ branchCode: "02", profile: { municipality: "OUTRA", closesOnSunday: true } }))).status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
