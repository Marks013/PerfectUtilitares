import { createHash } from "node:crypto";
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

import { GET, POST } from "@/app/api/unimed/excel/devices/route";
import { dbFake } from "@/test/db-fake";

const { AuditLog, UnimedExcelDevice } = dbFake.models;

const device = {
  id: "device-1",
  tenantId: "tenant-1",
  tokenHash: "hidden",
  tokenPrefix: "pu_unimed_12345678...",
  label: "Planilha DP",
  snapshotScope: "CALCULATION",
  createdBy: "session-1",
  expiresAt: new Date("2027-01-01T00:00:00.000Z"),
  revokedAt: null,
  lastUsedAt: null,
  createdAt: new Date("2026-08-11T12:00:00.000Z"),
  updatedAt: new Date("2026-08-11T12:00:00.000Z"),
};

function accessOk() {
  return {
    ok: true,
    tenantId: "tenant-1",
    moduleSessionId: "session-1",
    accessLevel: "MANAGER",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.requireUnimedAccess.mockResolvedValue(accessOk());
  UnimedExcelDevice.all.mockResolvedValue([device]);
  UnimedExcelDevice.aggregate.mockResolvedValue({ activeCount: 0 });
  UnimedExcelDevice.create.mockResolvedValue(device);
});

describe("Unimed Excel devices API", () => {
  it("lists devices without returning token hashes", async () => {
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.devices[0]).toMatchObject({
      id: "device-1",
      label: "Planilha DP",
      tokenPrefix: "pu_unimed_12345678...",
    });
    expect(JSON.stringify(body)).not.toContain("hidden");
  });

  it("creates a read-only token and returns it only in the creation response", async () => {
    const response = await POST(
      new Request("http://localhost/api/unimed/excel/devices", {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
          "x-forwarded-for": "127.2.0.1",
        },
        body: JSON.stringify({ label: "Planilha DP", expiresInDays: 90 }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.token).toMatch(/^pu_unimed_[A-Za-z0-9_-]{40,}$/);
    const legacyHash = createHash("sha256").update(body.token, "utf8").digest("hex");
    expect(UnimedExcelDevice.create.mock.calls[0]?.[0].data.tokenHash).not.toBe(legacyHash);
    expect(UnimedExcelDevice.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        label: "Planilha DP",
        createdBy: "session-1",
        snapshotScope: "CALCULATION",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    });
    expect(AuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "CREATE",
        metadata: expect.objectContaining({
          moduleSessionId: "session-1",
          snapshotScope: "CALCULATION",
        }),
      }),
    });
  });

  it("refuses an eleventh active device before issuing a token", async () => {
    UnimedExcelDevice.aggregate.mockResolvedValue({ activeCount: 10 });
    const response = await POST(
      new Request("http://localhost/api/unimed/excel/devices", {
        method: "POST",
        headers: { origin: "http://localhost", "content-type": "application/json", "x-forwarded-for": "127.2.0.9" },
        body: JSON.stringify({ label: "Planilha DP", expiresInDays: 90 }),
      }),
    );

    expect(response.status).toBe(409);
    expect(UnimedExcelDevice.aggregate).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", revokedAt: null, expiresAt: { gt: expect.any(Date) } },
      aggregate: { activeCount: "count" },
    });
    expect(UnimedExcelDevice.create).not.toHaveBeenCalled();
  });

  it("rejects cross-origin creation before accessing the module", async () => {
    const response = await POST(
      new Request("http://localhost/api/unimed/excel/devices", {
        method: "POST",
        headers: {
          origin: "https://attacker.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "Planilha DP", expiresInDays: 90 }),
      }),
    );

    expect(response.status).toBe(403);
    expect(mocks.requireUnimedAccess).not.toHaveBeenCalled();
    expect(UnimedExcelDevice.create).not.toHaveBeenCalled();
  });
});
