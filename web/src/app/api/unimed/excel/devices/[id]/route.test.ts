import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/test/unimed-route-rate-limit.mock";

const mocks = vi.hoisted(() => ({
  requireUnimedAccess: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/unimed/access.server", () => ({
  requireUnimedAccess: mocks.requireUnimedAccess,
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { DELETE } from "@/app/api/unimed/excel/devices/[id]/route";
import { dbFake } from "@/test/db-fake";

const { AuditLog, UnimedExcelDevice } = dbFake.models;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.requireUnimedAccess.mockResolvedValue({
    ok: true,
    tenantId: "tenant-1",
    moduleSessionId: "session-1",
    accessLevel: "MANAGER",
  });
  UnimedExcelDevice.updateAndCount.mockResolvedValue(1);
});

describe("Unimed Excel device revoke API", () => {
  it("revokes only a device from the current tenant", async () => {
    const response = await DELETE(
      new Request("http://localhost/api/unimed/excel/devices/device-1", {
        method: "DELETE",
        headers: { origin: "http://localhost", "x-forwarded-for": "127.2.0.2" },
      }),
      { params: Promise.resolve({ id: "device-1" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ revoked: true });
    expect(UnimedExcelDevice.updateAndCount).toHaveBeenCalledWith({
      where: { id: "device-1", tenantId: "tenant-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(AuditLog.create).toHaveBeenCalledOnce();
  });
});
