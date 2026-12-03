import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  updateMany: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    unimedExcelDevice: {
      findFirst: mocks.findFirst,
      updateMany: mocks.updateMany,
    },
  },
}));

import {
  authenticateUnimedExcelDevice,
  createUnimedExcelToken,
} from "@/lib/unimed/excel-device";

beforeEach(() => {
  vi.clearAllMocks();
});

function legacyHash(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

describe("Unimed Excel device authentication", () => {
  it.each(["CALCULATION", "FULL"] as const)(
    "preserves token format and rollback access for %s",
    (scope) => {
      const generated = createUnimedExcelToken(scope);

      expect(generated.token).toMatch(/^pu_unimed_[A-Za-z0-9_-]{40,}$/);
      expect(generated.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(generated.tokenHash).not.toContain(generated.token);
      expect(generated.tokenPrefix).toMatch(/^pu_unimed_.+\.\.\.$/);
      expect(generated.tokenHash === legacyHash(generated.token)).toBe(scope === "FULL");
    },
  );

  it("rejects malformed bearer credentials without querying the database", async () => {
    const result = await authenticateUnimedExcelDevice(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: { authorization: "Bearer invalid" },
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it.each(["CALCULATION", "FULL"] as const)("authenticates an active %s device with its stored scope", async (snapshotScope) => {
    const generated = createUnimedExcelToken(snapshotScope);
    const row = {
      id: "device-1",
      tenantId: "tenant-1",
      label: "Planilha DP",
      snapshotScope,
      lastUsedAt: null,
    };
    mocks.findFirst.mockImplementationOnce(async ({ where }) => {
      const expectedHash = snapshotScope === "FULL"
        ? legacyHash(generated.token)
        : generated.tokenHash;
      return where.OR.some((condition: { snapshotScope: string; tokenHash: string }) =>
        condition.snapshotScope === row.snapshotScope && condition.tokenHash === expectedHash,
      ) ? row : null;
    });
    mocks.updateMany.mockResolvedValue({ count: 1 });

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
    expect(mocks.findFirst).toHaveBeenCalledWith({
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
    expect(mocks.updateMany).toHaveBeenCalledOnce();
  });

  it("rejects an expired or revoked token", async () => {
    mocks.findFirst.mockResolvedValue(null);
    const result = await authenticateUnimedExcelDevice(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: { authorization: "Bearer pu_unimed_expired-token" },
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
