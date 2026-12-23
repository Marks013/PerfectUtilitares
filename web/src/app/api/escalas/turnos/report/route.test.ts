import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, HEAD, PATCH, POST, PUT } from "./route";

const state = vi.hoisted(() => ({ guard: vi.fn(), rate: vi.fn(), getEscala: vi.fn(), capability: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: state.guard }));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  requireEscalaCapability: state.capability,
}));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: state.rate }));
vi.mock("@/lib/system/resource-capacity", async original => ({
  ...(await original<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: vi.fn(),
}));
vi.mock("@/lib/escalas/service", () => ({ getEscala: state.getEscala }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    globalShiftCatalogEntry: { findMany: async () => [] },
    escalaPayrollShiftReference: { findMany: async () => [] },
    auditLog: { findFirst: async () => null, findMany: async () => [] },
    escalaWorkforce: { findUnique: async () => null },
  },
}));

const actor = { userId: "u1", tenantId: "t1", admin: true };
const url = (query: string) => new Request(`http://localhost/api/escalas/turnos/report?${query}`);
const valid = "kind=changes&month=2026-12&plan=w1:3";

beforeEach(() => {
  vi.clearAllMocks();
  state.guard.mockResolvedValue({ ok: true, actor });
  state.rate.mockResolvedValue(null);
  state.capability.mockResolvedValue(undefined);
  state.getEscala.mockResolvedValue({
    id: "w1",
    revision: 3,
    status: "DRAFT",
    input: { branchCode: "01", branchName: "Matriz", startDate: "2026-12-13", endDate: "2026-12-31", employees: [], shifts: [], assignments: [] },
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/escalas/turnos/report", () => {
  it.each([
    ["changes", "alteracoes-de-horario"],
    ["new-shifts", "novas-jornadas"],
  ])("returns the private %s PDF", async (kind, name) => {
    const response = await GET(url(`kind=${kind}&month=2026-12&plan=w1:3`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${name}-2026-12.pdf"`);
    expect(
      Buffer.from(await response.arrayBuffer())
        .subarray(0, 4)
        .toString(),
    ).toBe("%PDF");
    expect(state.getEscala).toHaveBeenCalledWith(actor, "w1");
  });

  it("rejects missing sessions, malformed queries, other origins and a changed revision", async () => {
    state.guard.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET(url(valid))).status).toBe(401);
    for (const query of [
      "kind=txt&month=2026-12&plan=w1:3",
      "kind=changes&month=2026-13&plan=w1:3",
      "kind=changes&month=2026-12",
      "kind=changes&month=2026-12&plan=w1",
    ]) {
      expect((await GET(url(query))).status).toBe(400);
    }
    const foreign = url(valid);
    foreign.headers.set("sec-fetch-site", "cross-site");
    expect((await GET(foreign)).status).toBe(403);
    expect((await GET(url("kind=changes&month=2026-12&plan=w1:2"))).status).toBe(409);
  });

  it("does not report while the payroll references are being reviewed", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
    expect((await GET(url(valid))).status).toBe(409);
    expect(state.getEscala).not.toHaveBeenCalled();
  });

  it.each([POST, HEAD, PUT, PATCH, DELETE])("rejects other methods", handle => {
    expect(handle().status).toBe(405);
  });
});
