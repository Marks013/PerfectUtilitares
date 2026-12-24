import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { authenticateUnimedExcelDevice, createUnimedExcelToken } from "@/lib/unimed/excel-device";
import { dbFake } from "@/test/db-fake";

const { UnimedExcelDevice } = dbFake.models;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
});

function legacyHash(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

describe("Unimed Excel device authentication", () => {
  it.each(["CALCULATION", "FULL"] as const)("preserves token format and rollback access for %s", scope => {
    const generated = createUnimedExcelToken(scope);

    expect(generated.token).toMatch(/^pu_unimed_[A-Za-z0-9_-]{40,}$/);
    expect(generated.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(generated.tokenHash).not.toContain(generated.token);
    expect(generated.tokenPrefix).toMatch(/^pu_unimed_.+\.\.\.$/);
    expect(generated.tokenHash === legacyHash(generated.token)).toBe(scope === "FULL");
    // Os tokens já gravados no banco dependem exatamente desta forma.
    expect(generated.tokenHash).toBe(legacyHash(scope === "CALCULATION" ? `unimed-excel:calculation:v1\0${generated.token}` : generated.token));
  });

  it("rejects malformed bearer credentials without querying the database", async () => {
    const result = await authenticateUnimedExcelDevice(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: { authorization: "Bearer invalid" },
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
    expect(UnimedExcelDevice.first).not.toHaveBeenCalled();
  });

  it.each(["CALCULATION", "FULL"] as const)("authenticates an active %s device with its stored scope", async snapshotScope => {
    const generated = createUnimedExcelToken(snapshotScope);
    const row = {
      id: "device-1",
      tenantId: "tenant-1",
      label: "Planilha DP",
      snapshotScope,
      lastUsedAt: null,
    };
    UnimedExcelDevice.first.mockImplementationOnce(async ({ where }) => {
      const expectedHash = snapshotScope === "FULL" ? legacyHash(generated.token) : generated.tokenHash;
      return where.OR.some(
        (condition: { snapshotScope: string; tokenHash: string }) => condition.snapshotScope === row.snapshotScope && condition.tokenHash === expectedHash,
      )
        ? row
        : null;
    });
    UnimedExcelDevice.updateAndCount.mockResolvedValue(1);

    const result = await authenticateUnimedExcelDevice(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: { authorization: `Bearer ${generated.token}` },
      }),
    );

    expect(result).toEqual({
      ok: true,
      deviceId: "device-1",
      tenantId: "tenant-1",
      label: "Planilha DP",
      snapshotScope,
    });
    expect(UnimedExcelDevice.first).toHaveBeenCalledWith({
      where: {
        OR: [
          { snapshotScope: "FULL", tokenHash: legacyHash(generated.token) },
          { snapshotScope: "CALCULATION", tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
        ],
        revokedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      select: {
        id: true,
        tenantId: true,
        label: true,
        snapshotScope: true,
        lastUsedAt: true,
      },
    });
    expect(UnimedExcelDevice.updateAndCount).toHaveBeenCalledWith({ where: { id: "device-1", revokedAt: null }, data: { lastUsedAt: expect.any(Date) } });
  });

  it("rejects an expired or revoked token", async () => {
    UnimedExcelDevice.first.mockResolvedValue(null);
    const result = await authenticateUnimedExcelDevice(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: { authorization: "Bearer pu_unimed_expired-token" },
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
    expect(UnimedExcelDevice.updateAndCount).not.toHaveBeenCalled();
  });
});
